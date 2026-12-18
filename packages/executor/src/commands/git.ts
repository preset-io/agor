import { resolveExecutorBranch } from './branch-filesystem.js';
import { validateExistingRestore } from './branch-restore-validation.js';
/**
 * Git Command Handlers for Executor
 *
 * These handlers execute git operations directly in the executor process.
 * This enables consistent substrate, credential, and environment handling for
 * filesystem operations on RBAC-protected branches.
 *
 * The executor handles the complete transaction:
 * 1. Filesystem operations (git clone, git worktree add/remove)
 * 2. Database record creation via Feathers services
 *
 * Feathers hooks handle WebSocket broadcasts automatically when records are created/updated.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { getReposDir } from '@agor/core/config';
import { parseAgorYml, writeAgorYml } from '@agor/core/config/node';
import { shortId } from '@agor/core/db';
import {
  getTeammateConfig,
  isCanonicalTeammateFrameworkRepo,
  TEAMMATE_FRAMEWORK_REPO_URL,
} from '@agor/core/types';
import {
  assertBranchWorkspaceMarker,
  diagnoseGit,
  resolveManagedBranchWorkspacePath,
} from '@agor/git';
import type { UserGitEnvironment } from '@agor/git/pure';
import { cloneDiagnostic } from '../git/clone-diagnostic.js';
import { appendGitConfigParameterPairs } from '../git/config-parameters.js';
import {
  categorizeGitError,
  cleanBranch,
  cloneRepo,
  createBranch,
  createBranchAsClone,
  createGit,
  deleteBranch,
  deleteBranchDirectory,
  deleteRepoDirectory,
  ensureGitRemoteUrl,
  getDefaultBranch,
  getRemoteUrl,
  gitEnvironmentForRemote,
  isRemoteRefVisibleForClone,
  isValidGitRepo,
  redactGitUrlCredentials,
  removeBranchWorkspace,
  resolveContainedRepoPath,
  resolveGitRef,
  restoreBranchFilesystem,
  scanGitConfigRemoteCredentials,
  scrubGitConfigRemoteCredentials,
  stripGitUrlCredentials,
} from '../git/index.js';
import type {
  BranchAgorYmlExportPayload,
  BranchAgorYmlImportPayload,
  BranchFilesListPayload,
  ExecutorResult,
  GitBranchAddPayload,
  GitBranchCleanPayload,
  GitBranchRemovePayload,
  GitClonePayload,
  GitManagedCredentialsReconcilePayload,
  GitRepoDeletePayload,
  GitRepoInspectPayload,
  GitRepoRealignOriginPayload,
} from '../payload-types.js';
import type { AgorClient } from '../services/feathers-client.js';
import { createExecutorClient } from '../services/feathers-client.js';
import type { CommandOptions } from './index.js';

/**
 * Self-hosted compatibility operation. The daemon authorizes the request and
 * launches this narrow inspection under the caller's resolved executor Unix
 * identity; the command deliberately has no daemon capability token.
 */
export async function handleGitRepoInspect(
  payload: GitRepoInspectPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  try {
    let inputPath = payload.params.path.trim();
    if (inputPath.startsWith('~')) {
      inputPath = join(userInfo().homedir, inputPath.slice(1).replace(/^[/\\]?/, ''));
    }
    if (!isAbsolute(inputPath)) throw new Error(`Path must be absolute: ${inputPath}`);
    const repoPath = resolve(inputPath);
    if (!(await isValidGitRepo(repoPath))) {
      throw new Error(`Not a valid git repository: ${repoPath}`);
    }
    const remoteUrl = stripGitUrlCredentials((await getRemoteUrl(repoPath)) ?? '') || undefined;
    let environment: unknown;
    let environmentWarning: string | undefined;
    try {
      environment = parseAgorYml(join(repoPath, '.agor.yml')) ?? undefined;
    } catch {
      environmentWarning = 'Failed to parse .agor.yml; repository registration will continue.';
    }
    const scan = await scanGitConfigRemoteCredentials(repoPath);
    return {
      success: true,
      data: {
        path: repoPath,
        defaultBranch: await getDefaultBranch(repoPath),
        remoteUrl,
        environment,
        credentialFindingCount: scan.findings.length,
        ...(environmentWarning ? { environmentWarning } : {}),
        ...(options.dryRun ? { dryRun: true } : {}),
      },
    };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'GIT_REPO_INSPECT_FAILED',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function handleGitManagedCredentialsReconcile(
  payload: GitManagedCredentialsReconcilePayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  if ('branchId' in payload.params && options.dryRun) {
    return { success: true, data: { findings: 0, dryRun: true } };
  }
  let client: AgorClient | null = null;
  let credentialClaimed = false;
  try {
    client = await createExecutorClient(
      payload.daemonUrl || 'http://localhost:3030',
      payload.sessionToken
    );
    if ('branchId' in payload.params) {
      const { branchId, repoId, branchesRoot } = payload.params;
      // The command bearer binds the exact branch and reservation. The daemon
      // consumes that reservation when resolving this checkout, before any write.
      const branch = await resolveExecutorBranch(client, branchId);
      credentialClaimed = true;
      if (
        branch.branch_id !== branchId ||
        branch.repo_id !== repoId ||
        branch.storage_mode !== 'clone'
      ) {
        throw new Error('Clone credential repair checkout identity changed');
      }
      const target = await resolveManagedBranchWorkspacePath(branch.path, branchesRoot);
      await assertBranchWorkspaceMarker(target, branchId);
      const findings = (await scrubGitConfigRemoteCredentials(target)).findings.length;
      return { success: true, data: { findings, credentialClaimed } };
    }
    const fetchAllRepos = async () => {
      const rows: Array<{
        repo_id?: string;
        repo_type?: string;
        local_path?: string;
      }> = [];
      while (true) {
        const result = await client!.service('repos').find({
          query: { $limit: 1000, $skip: rows.length },
        });
        const page = Array.isArray(result) ? result : result.data;
        rows.push(...page);
        if (Array.isArray(result) || page.length === 0 || rows.length >= result.total) return rows;
      }
    };
    const repos = await fetchAllRepos();
    let findings = 0;
    for (const repo of repos.filter((item) => item.repo_type === 'remote')) {
      if (!options.dryRun && repo.local_path)
        findings += (await scrubGitConfigRemoteCredentials(repo.local_path)).findings.length;
    }
    return { success: true, data: { findings, dryRun: options.dryRun === true } };
  } catch (error) {
    return {
      success: false,
      error: {
        code: 'GIT_MANAGED_CREDENTIALS_RECONCILE_FAILED',
        message: error instanceof Error ? error.message : String(error),
        details: { credentialClaimed },
      },
    };
  } finally {
    client?.io.disconnect();
  }
}

/**
 * Fetch the requesting executor token owner's bounded Git environment.
 *
 * The daemon derives the principal from the exact git.clone/git.branch.add
 * command token. No caller-supplied user ID participates in credential
 * selection, and ordinary user/admin transports cannot call the capability.
 *
 * RPC failures are intentionally NOT swallowed: this is the channel through
 * which per-user credentials reach git operations. If we returned `{}`
 * on failure, git would silently fall back to the daemon user's ambient
 * credentials (e.g. `gh auth login`), which is exactly the cross-user leak
 * this whole flow is designed to prevent.
 */
async function fetchUserGitEnvironment(client: AgorClient): Promise<UserGitEnvironment> {
  return client.service('executor-git-environment').create({});
}

/**
 * Compute repo slug from URL
 *
 * Examples:
 * - https://github.com/preset-io/agor.git -> preset-io/agor
 * - git@github.com:preset-io/agor.git -> preset-io/agor
 * - /local/path/to/repo -> local-path-to-repo
 */
function computeRepoSlug(url: string): string {
  // Handle SSH URLs: git@github.com:org/repo.git
  const sshMatch = url.match(/git@[^:]+:(.+?)(?:\.git)?$/);
  if (sshMatch) {
    return sshMatch[1];
  }

  // Handle HTTPS URLs: https://github.com/org/repo.git
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.replace(/^\//, '').replace(/\.git$/, '');
    return pathname;
  } catch {
    // Not a valid URL, use the path as-is (sanitized)
    return url.replace(/[^a-zA-Z0-9\-_]/g, '-').replace(/^-+|-+$/g, '');
  }
}

/**
 * Extract repo name from slug
 */
function extractRepoName(slug: string): string {
  const parts = slug.split('/');
  return parts[parts.length - 1] || slug;
}

interface FileResult {
  path: string;
  type: 'file' | 'folder';
}

function buildFileResults(rawLsFiles: string, search: string, limit: number): FileResult[] {
  if (!search || search.trim() === '') return [];

  const allFiles = rawLsFiles.split('\0').filter((filePath) => filePath.length > 0);
  const foldersSet = new Set<string>();

  for (const filePath of allFiles) {
    const parts = filePath.split('/');
    for (let i = 1; i < parts.length; i++) {
      foldersSet.add(parts.slice(0, i).join('/'));
    }
  }

  const searchLower = search.toLowerCase();

  const matchingFiles = allFiles
    .filter((filePath) => filePath.toLowerCase().includes(searchLower))
    .map((path) => ({ path, type: 'file' as const }));

  const matchingFolders = Array.from(foldersSet)
    .map((path) => `${path}/`)
    .filter((folderPath) => folderPath.toLowerCase().includes(searchLower))
    .map((path) => ({ path, type: 'folder' as const }));

  return [...matchingFolders, ...matchingFiles].slice(0, limit);
}

/**
 * Handle branch.files.list command.
 * Lists tracked files/folders from the branch checkout for prompt autocomplete.
 */
export async function handleBranchFilesList(
  payload: BranchFilesListPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const branchId = payload.params.branchId;
  const search = payload.params.search;
  const limit = payload.params.limit ?? 10;

  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'branch.files.list',
        branchId,
        search,
        limit,
      },
    };
  }

  let client: AgorClient | null = null;

  try {
    const daemonUrl = payload.daemonUrl || 'http://localhost:3030';
    client = await createExecutorClient(daemonUrl, payload.sessionToken);

    const branch = await resolveExecutorBranch(client, branchId);
    if (!branch?.path) {
      return { success: true, data: { results: [] } };
    }

    const { git } = createGit(branch.path);
    const raw = await git.raw(['ls-files', '-z']);
    const results = buildFileResults(raw, search, limit);

    return {
      success: true,
      data: {
        branchId,
        results,
      },
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[branch.files.list] Failed:', errorMessage);
    return {
      success: false,
      error: {
        code: 'BRANCH_FILES_LIST_FAILED',
        message: errorMessage,
        details: { branchId },
      },
    };
  } finally {
    if (client) {
      try {
        client.io.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }
}

async function fetchBranchForRepo(client: AgorClient, repoId: string, branchId: string) {
  const branch = await client.service('branches').get(branchId);
  if (!branch?.path) {
    throw new Error(`Branch ${branchId} has no path`);
  }
  if (branch.repo_id !== repoId) {
    throw new Error(`Branch ${branchId} does not belong to repo ${repoId}`);
  }
  return branch;
}

/**
 * Handle branch.agor-yml.import command.
 * Reads branch-scoped .agor.yml from a managed checkout.
 */
export async function handleBranchAgorYmlImport(
  payload: BranchAgorYmlImportPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const { repoId, branchId } = payload.params;

  if (options.dryRun) {
    return {
      success: true,
      data: { dryRun: true, command: 'branch.agor-yml.import', repoId, branchId },
    };
  }

  let client: AgorClient | null = null;
  try {
    const daemonUrl = payload.daemonUrl || 'http://localhost:3030';
    client = await createExecutorClient(daemonUrl, payload.sessionToken);
    const branch = await fetchBranchForRepo(client, repoId, branchId);
    const agorYmlPath = join(branch.path, '.agor.yml');
    const environment = parseAgorYml(agorYmlPath);

    return { success: true, data: { repoId, branchId, environment } };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[branch.agor-yml.import] Failed:', errorMessage);
    return {
      success: false,
      error: {
        code: 'BRANCH_AGOR_YML_IMPORT_FAILED',
        message: errorMessage,
        details: { repoId, branchId },
      },
    };
  } finally {
    if (client) {
      try {
        client.io.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }
}

/**
 * Handle branch.agor-yml.export command.
 * Writes environment config to branch-scoped .agor.yml in a managed checkout.
 */
export async function handleBranchAgorYmlExport(
  payload: BranchAgorYmlExportPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const { repoId, branchId, environment } = payload.params;

  if (options.dryRun) {
    return {
      success: true,
      data: { dryRun: true, command: 'branch.agor-yml.export', repoId, branchId },
    };
  }

  let client: AgorClient | null = null;
  try {
    const daemonUrl = payload.daemonUrl || 'http://localhost:3030';
    client = await createExecutorClient(daemonUrl, payload.sessionToken);
    const branch = await fetchBranchForRepo(client, repoId, branchId);
    const agorYmlPath = join(branch.path, '.agor.yml');
    writeAgorYml(agorYmlPath, environment as Parameters<typeof writeAgorYml>[1]);

    return { success: true, data: { repoId, branchId, path: agorYmlPath } };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[branch.agor-yml.export] Failed:', errorMessage);
    return {
      success: false,
      error: {
        code: 'BRANCH_AGOR_YML_EXPORT_FAILED',
        message: errorMessage,
        details: { repoId, branchId },
      },
    };
  } finally {
    if (client) {
      try {
        client.io.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }
}

/**
 * Handle git.repo.realign-origin command.
 * Ensures the on-disk remote.origin.url matches the DB's canonical remote_url.
 */
export async function handleGitRepoRealignOrigin(
  payload: GitRepoRealignOriginPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const { repoId, repoPath, remoteUrl, repoSlug, reposRoot } = payload.params;

  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'git.repo.realign-origin',
        repoId,
      },
    };
  }

  try {
    const managedRepoPath = await resolveContainedRepoPath(repoPath, reposRoot);
    const result = await ensureGitRemoteUrl(managedRepoPath, 'origin', remoteUrl);
    if (result.changed) {
      const { redactUrlUserinfo } = await import('@agor/core/config');
      console.warn(
        `[SECURITY] Realigned remote.origin.url for repo ${repoId} (slug=${repoSlug}); ` +
          `canonical URL now: ${redactUrlUserinfo(remoteUrl)}`
      );
    }

    return {
      success: true,
      data: {
        repoId,
        changed: result.changed,
      },
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[git.repo.realign-origin] Failed:', errorMessage);
    return {
      success: false,
      error: {
        code: 'GIT_REPO_REALIGN_ORIGIN_FAILED',
        message: errorMessage,
        details: { repoId },
      },
    };
  }
}

/**
 * Handle git.repo.delete command.
 * Removes managed branch directories first, then the managed repo directory.
 */
export async function handleGitRepoDelete(
  payload: GitRepoDeletePayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const { repoId } = payload.params;

  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'git.repo.delete',
        repoId,
      },
    };
  }

  const deletedPaths: string[] = [];
  const { repoPath, branchPaths } = payload.params;

  try {
    for (const branchPath of branchPaths) {
      await deleteBranchDirectory(branchPath, payload.params.branchesRoot);
      deletedPaths.push(branchPath);
      console.log(`🗑️  [git.repo.delete] Deleted branch directory: ${branchPath}`);
    }

    await deleteRepoDirectory(repoPath, payload.params.reposRoot);
    deletedPaths.push(repoPath);
    console.log(`🗑️  [git.repo.delete] Deleted repository directory: ${repoPath}`);

    return {
      success: true,
      data: {
        repoId,
        deletedPaths,
      },
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[git.repo.delete] Failed:', errorMessage);
    return {
      success: false,
      error: {
        code: 'GIT_REPO_DELETE_FAILED',
        message: errorMessage,
        details: {
          repoId,
          repoPath,
          deletedPaths,
        },
      },
    };
  }
}

/**
 * Handle git.clone command
 *
 * Clones a repository to the local filesystem and creates the database record.
 * This is a complete transaction - filesystem + DB in one atomic operation.
 */
export async function handleGitClone(
  payload: GitClonePayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const createDbRecord = payload.params.createDbRecord ?? true;
  const safeCloneUrl = stripGitUrlCredentials(payload.params.url);

  // Dry run mode - just validate and return
  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'git.clone',
        url: safeCloneUrl,
        outputPath: payload.params.outputPath,
        branch: payload.params.branch,
        bare: payload.params.bare,
        // Surface user-pinned default_branch in the dry-run trace so callers
        // (and tests) can verify the field threaded through from the schema.
        default_branch: payload.params.default_branch,
        createDbRecord,
      },
    };
  }

  const cloneOutputPath =
    payload.params.outputPath ??
    (payload.params.slug ? join(getReposDir(), payload.params.slug) : undefined);

  let client: AgorClient | null = null;
  let env: UserGitEnvironment = {};

  try {
    // Connect to daemon
    const daemonUrl = payload.daemonUrl || 'http://localhost:3030';
    client = await createExecutorClient(daemonUrl, payload.sessionToken);
    console.log('[git.clone] Connected to daemon');

    // This check must run inside the executor, after launcher setup, because that is the process whose PATH and identity own the
    // actual clone. A CLI/daemon preflight can pass while this runtime cannot
    // resolve Git (for example, with a filtered PATH or remote executor).
    const git = await diagnoseGit();
    if (git.status !== 'ready') {
      throw new Error(git.detail ?? 'Git executable is unavailable.');
    }
    console.log(`[git.clone] Git ${git.version} is executable (${git.binary})`);

    // Fetch per-user git credentials via Feathers RPC
    env = await fetchUserGitEnvironment(client);
    if (Object.keys(env).length > 0) {
      console.log('[git.clone] Resolved credentials:', Object.keys(env));
    }

    // Determine output path. Prefer the daemon-supplied path; otherwise use
    // the Agor slug when present so same-basename remotes do not collide.
    const outputPath = cloneOutputPath;
    // Managed clone requests carry the canonical tenant-scoped destination
    // selected by the daemon. Do not consult the executor's ambient config in
    // that path: an auth-resolved tenant belongs to the verified service
    // capability, not to process-global state. Direct/ad-hoc invocations that
    // omit outputPath retain the configured fallback and therefore still fail
    // closed when filesystem isolation requires tenant context.
    const reposDir = outputPath ? dirname(outputPath) : getReposDir();

    // The daemon selects this canonical, tenant-scoped destination. Trust only
    // that exact path for this one-purpose executor process so an existing
    // managed clone can be inspected/reused by the selected substrate.
    if (outputPath) {
      appendGitConfigParameterPairs([`safe.directory=${outputPath}`]);
    }

    // Clone the repository. If the caller pinned a default_branch, forward
    // it as `branch` so the working tree lands on that branch — otherwise
    // `.agor.yml` on a non-default branch wouldn't be visible at parse time
    // below.
    const pinnedBranch = payload.params.default_branch?.trim() || undefined;
    console.log(
      `[git.clone] Cloning ${redactGitUrlCredentials(safeCloneUrl)} to ${outputPath || reposDir}` +
        (pinnedBranch ? ` (branch: ${pinnedBranch})` : '') +
        '...'
    );
    const cloneResult = await cloneRepo({
      url: safeCloneUrl,
      targetDir: outputPath ?? join(reposDir, extractRepoName(safeCloneUrl)),
      bare: payload.params.bare,
      branch: pinnedBranch,
      env,
    });

    console.log(`[git.clone] Clone successful: ${cloneResult.path}`);

    // Compute slug for the repo
    const slug = payload.params.slug || computeRepoSlug(safeCloneUrl);
    const repoName = extractRepoName(slug);

    // Create DB record if requested (default: true)
    let repoId: string | undefined;

    if (createDbRecord) {
      // Parse .agor.yml for environment config (if present). Returns v2
      // RepoEnvironment; legacy v1 files are wrapped as variants.default.
      const agorYmlPath = join(cloneResult.path, '.agor.yml');
      let environment: import('@agor/core/types').RepoEnvironment | null = null;

      if (payload.params.importEnvironmentConfig) {
        try {
          const parsed = parseAgorYml(agorYmlPath);
          if (parsed) {
            environment = parsed;
            console.log(`[git.clone] Loaded environment config from .agor.yml`);
          }
        } catch (error) {
          console.warn(
            `[git.clone] Failed to parse .agor.yml:`,
            error instanceof Error ? error.message : String(error)
          );
        }
      }

      // User-supplied default_branch wins over the auto-detected origin/HEAD.
      // Only fall back to the auto-detected value when the caller didn't
      // pin one. This is what makes "Add Repository → Default Branch =
      // some-feature-branch" actually persist into the DB record instead
      // of being silently overwritten by whatever GitHub's HEAD points at.
      const defaultBranch = payload.params.default_branch?.trim() || cloneResult.defaultBranch;

      if (payload.params.repoId) {
        // Daemon pre-created the row in `cloneRepository` so failures stay
        // queryable. Fill post-clone fields and mark it `ready` in ONE patch:
        // two patches publish independently and can reach clients out of
        // order, leaving them stuck on `cloning` (#2941).
        repoId = payload.params.repoId;
        console.log(
          `[git.clone] Patching pre-created repo ${shortId(repoId)} to ready: ` +
            `slug=${slug} default_branch=${defaultBranch}` +
            (payload.params.default_branch ? ' (user-supplied)' : ' (auto-detected)')
        );
        await client.service('repos').patch(repoId, {
          // The daemon owns the display name, including names customized
          // between attempts. Clone finalization only supplies filesystem facts.
          local_path: cloneResult.path,
          default_branch: defaultBranch,
          clone_status: 'ready',
          ...(payload.params.cloneGeneration
            ? { clone_generation: payload.params.cloneGeneration }
            : {}),
          // Explicit null clears any prior `clone_error` (e.g. from a retry
          // through the daemon's in-place retry path). `deepMerge` in
          // `RepoRepository.update` propagates the null; `repoToInsert`
          // coerces it back to `undefined` so the stored shape stays
          // aligned with the `clone_error?: RepoCloneError` invariant.
          // Cast: Feathers' patch typing is `Partial<Repo>`, which forbids
          // null on optional fields even when the merger explicitly handles it.
          clone_error: null as unknown as undefined,
          ...(environment ? { environment } : {}),
        });
      } else {
        // Legacy fallback (no pre-created row): create the record now. Used
        // when a caller invokes the executor directly without going through
        // `reposService.cloneRepository` (e.g. ad-hoc tooling).
        console.log(
          `[git.clone] Creating repo record: slug=${slug} default_branch=${defaultBranch}` +
            (payload.params.default_branch ? ' (user-supplied)' : ' (auto-detected)')
        );
        const repoRecord = await client.service('repos').create({
          repo_type: 'remote',
          slug,
          name: repoName,
          remote_url: safeCloneUrl,
          local_path: cloneResult.path,
          default_branch: defaultBranch,
          clone_status: 'cloning',
          ...(environment ? { environment } : {}),
        });
        repoId = repoRecord.repo_id;
        console.log(`[git.clone] Repo record created: ${repoId}`);
        await client.service('repos').patch(repoId, { clone_status: 'ready' });
      }
    }

    return {
      success: true,
      data: {
        path: cloneResult.path,
        repoName: cloneResult.repoName,
        defaultBranch: cloneResult.defaultBranch,
        slug,
        repoId,
        dbRecordCreated: createDbRecord,
      },
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const errorMessage = cloneDiagnostic(rawMessage, env);
    console.error('[git.clone] Failed:', errorMessage);

    // Persist failure on the pre-created repo row so MCP / REST callers can
    // discover the outcome via `agor_repos_get(repoId)` instead of polling
    // `agor_repos_list` forever for a row that will never appear. The daemon
    // also broadcasts WebSocket `repo:cloneError` independently — this row
    // is the durable record for clients that connect later.
    if (payload.params.repoId && client) {
      try {
        const category = categorizeGitError(rawMessage);
        await client.service('repos').patch(payload.params.repoId, {
          clone_status: 'failed',
          ...(payload.params.cloneGeneration
            ? { clone_generation: payload.params.cloneGeneration }
            : {}),
          clone_error: {
            // simple-git wraps git's exit code in the message rather than
            // surfacing it as a numeric field; default to 1 since the
            // underlying call already failed.
            exit_code: 1,
            category,
            message: errorMessage,
          },
        });
        console.log(
          `[git.clone] Marked repo ${shortId(payload.params.repoId)} as failed (${category})`
        );
      } catch (patchError) {
        // Best-effort: if the daemon-side patch fails, the daemon's `onExit`
        // handler in `cloneRepository` is the safety net (it patches based on
        // exit code alone) — log and move on.
        console.error(
          '[git.clone] Failed to mark repo as failed:',
          patchError instanceof Error ? patchError.message : String(patchError)
        );
      }
    }

    return {
      success: false,
      error: {
        code: 'GIT_CLONE_FAILED',
        message: errorMessage,
        details: {
          url: safeCloneUrl,
          outputPath: cloneOutputPath,
        },
      },
    };
  } finally {
    // Disconnect from daemon
    if (client) {
      try {
        client.io.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }
}

/**
 * Handle git.branch.add command
 *
 * Creates a git branch at the specified path.
 * The DB record is created by the daemon BEFORE this runs (with filesystem_status: 'creating').
 * On success this handler patches the branch to 'ready'; on a caught error it
 * patches 'failed' with a sanitized message — but ONLY when it still holds a
 * daemon connection (`client`). If this process is killed or crashes before its
 * catch runs, or it never connected, it cannot patch anything. The daemon's
 * onExit safety net (`ReposService.dispatchBranchProvisioning`) reconciles those
 * cases by marking the branch 'failed' for an explicit retry.
 */

/**
 * Idempotency preflight: is a working directory for exactly this ref already
 * materialized at `branchPath`? Executor-local filesystem probe (the daemon
 * deliberately does not do this — it can't reliably distinguish a complete
 * checkout from a stale/partial/wrong-ref one, and may not even share the
 * filesystem). Lets a retry after "executor materialized then crashed before
 * acking" adopt the existing checkout instead of re-running `git worktree add`
 * (which would fail on the already-attached ref). Only claims a match when the
 * checkout's HEAD is the expected branch, so a stale or wrong-ref directory is
 * NOT silently promoted — it falls through to normal materialization/guarding.
 */
async function isBranchAlreadyMaterialized(
  branchPath: string,
  expectedRef: string,
  expectedBranchId: string
): Promise<boolean> {
  if (!existsSync(join(branchPath, '.git'))) return false;
  try {
    const { git } = createGit(branchPath);
    const headCommit = (await git.revparse(['HEAD^{commit}'])).trim();
    const expectedCommit = (await git.revparse([`${expectedRef}^{commit}`])).trim();
    if (headCommit !== expectedCommit) return false;
    const markerPath = (await git.revparse(['--git-path', 'agor-branch-id'])).trim();
    return (await readFile(resolve(branchPath, markerPath), 'utf8')).trim() === expectedBranchId;
  } catch {
    return false;
  }
}

export async function handleGitBranchAdd(
  payload: GitBranchAddPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  const branchId = payload.params.branchId;
  // Echoed on every terminal patch below so the daemon can drop this
  // acknowledgement if a retry superseded the attempt while we were running.
  const attemptFence = payload.params.provisioningAttemptId
    ? { provisioning_attempt_id: payload.params.provisioningAttemptId }
    : {};
  let resolvedRepoPath: string | undefined;
  let resolvedBranchPath: string | undefined;
  let resolvedBranchName: string | undefined;

  // Dry run mode
  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'git.branch.add',
        branchId,
        repoId: payload.params.repoId,
        restoreMode: payload.params.restoreMode,
        useReference: payload.params.useReference,
      },
    };
  }

  let client: AgorClient | null = null;
  let materializationWritesSettled = false;
  let localHome = false;
  let filesystemRecovery = false;
  let gitEnv: UserGitEnvironment = {};

  try {
    // Connect to daemon
    const daemonUrl = payload.daemonUrl || 'http://localhost:3030';
    client = await createExecutorClient(daemonUrl, payload.sessionToken);
    console.log('[git.branch.add] Connected to daemon');

    // Resolve filesystem-bearing repository metadata through the initiating
    // user's delegated Feathers authority in this same executor.
    const repo = await client.service('repos').get(payload.params.repoId);
    const branchRecord = await resolveExecutorBranch(client, branchId);
    if (
      !payload.params.provisioningAttemptId ||
      branchRecord.filesystem_status !== 'creating' ||
      branchRecord.provisioning_attempt_id !== payload.params.provisioningAttemptId
    )
      throw new Error('Branch materialization is not admitted');
    if (branchRecord.repo_id !== payload.params.repoId) {
      throw new Error(`Branch ${branchId} does not belong to repository ${payload.params.repoId}`);
    }

    // Recovery policy comes from the tenant-scoped, authorized row, not the
    // caller's restoreMode hint. The admission check above binds this intent to
    // the current provisioning attempt; ordinary remote restore stays unchanged.
    filesystemRecovery = branchRecord.provisioning_operation === 'restore';
    if (
      filesystemRecovery &&
      (!payload.params.restoreMode || !payload.params.provisioningAttemptId)
    ) {
      throw new Error('Filesystem recovery requires its admitted restore attempt');
    }

    // Fetch per-user git credentials via Feathers RPC
    const env = await fetchUserGitEnvironment(client);
    gitEnv = env;

    // This committed claim excludes maintenance and replacement attempts until
    // the executor writes its exact terminal acknowledgement.
    await client.service('branches').patch(branchId, {
      provisioning_attempt_id: payload.params.provisioningAttemptId,
      provisioning_claim: true,
      repo_id: payload.params.repoId,
    });

    // Get parameters
    const repoId = payload.params.repoId;
    resolvedBranchPath = branchRecord.path;
    // The stored path is revalidated here, where the filesystem is: no
    // component below the tenant root may be a symlink planted by a writer
    // of a neighboring workspace. The root itself is server-derived.
    await mkdir(payload.params.branchesRoot, { recursive: true });
    const branchPath = await resolveManagedBranchWorkspacePath(
      branchRecord.path,
      payload.params.branchesRoot
    ).catch((error: unknown) => {
      throw new Error(
        `Branch workspace path failed containment: ${error instanceof Error ? error.message : String(error)}`
      );
    });
    const repoPath = repo.local_path;
    const branchName = branchRecord.name;
    resolvedRepoPath = repoPath;
    resolvedBranchPath = branchPath;
    resolvedBranchName = branchName;
    const branch = branchRecord.ref || branchName;
    const shouldCreateBranch = branchRecord.new_branch ?? false;
    const sourceBranch = branchRecord.base_ref || repo.default_branch || 'main';
    const refType = branchRecord.ref_type;
    const restoreMode = payload.params.restoreMode ?? false;
    const storageMode = branchRecord.storage_mode ?? 'worktree';
    const cloneDepth = branchRecord.clone_depth;
    const remoteUrl = repo.remote_url ? stripGitUrlCredentials(repo.remote_url) : undefined;
    const baseRemoteUrl = branchRecord.base_remote_url
      ? stripGitUrlCredentials(branchRecord.base_remote_url)
      : undefined;
    if (baseRemoteUrl && baseRemoteUrl !== TEAMMATE_FRAMEWORK_REPO_URL) {
      throw new Error(
        'Refusing untrusted base_remote_url: only the canonical Agor teammate template repository is allowed.'
      );
    }
    localHome = getTeammateConfig(branchRecord)?.localHome === true;
    const existingRestore = filesystemRecovery
      ? await validateExistingRestore(branchRecord, repo)
      : false;
    if (
      localHome &&
      !existingRestore &&
      (restoreMode ||
        storageMode !== 'clone' ||
        cloneDepth != null ||
        !isCanonicalTeammateFrameworkRepo(repo))
    ) {
      throw new Error(
        'Local teammate home cannot be reconstructed from the public template. Restore its files from your own backup.'
      );
    }
    const referencePath = !localHome && payload.params.useReference ? repo.local_path : undefined;

    if (!repoPath && storageMode === 'worktree') {
      throw new Error(`Repository ${repoId} has no local_path for worktree materialization`);
    }

    console.log(`[git.branch.add] Creating branch at ${branchPath}...`);
    console.log(
      `[git.branch.add] Repo: ${repoPath}, Branch: ${branch}, CreateBranch: ${shouldCreateBranch}, RestoreMode: ${restoreMode}, RefType: ${refType || 'branch'}, StorageMode: ${storageMode}`
    );

    // Create the git branch on filesystem.
    //
    // Idempotency: a prior attempt may have materialized the worktree/clone
    // and then died before acking (its branch was subsequently marked 'failed'
    // by the daemon safety net). If a checkout for exactly this ref is already
    // present, adopt it instead of re-running materialization — `git worktree
    // add` / `git clone` would otherwise fail on the already-attached ref.
    const alreadyMaterialized =
      existingRestore ||
      (payload.params.allowExistingCheckout
        ? await isBranchAlreadyMaterialized(branchPath, branch, branchId)
        : false);

    // Resolve the user-controlled starting point once, before storage-mode
    // dispatch. Worktree and clone materializers consume this concrete result
    // and must not independently guess or qualify the ref.
    const requestedStartingRef = shouldCreateBranch ? sourceBranch : branch;
    // A local home is sourced from the canonical template, never cached refs
    // or remotes belonging to an existing repository workspace.
    const sourceRemoteUrl = localHome ? TEAMMATE_FRAMEWORK_REPO_URL : baseRemoteUrl;
    const resolutionPath =
      storageMode === 'clone' && (!repoPath || !existsSync(repoPath)) ? undefined : repoPath;
    const resolveStartingRef = async () => {
      // Persisted source identity is a locator, not credential authority. Resolve
      // it without the mutable cache, and bound credentials independently just as
      // we do for the eventual clone transport. A teammate retry, or a new-branch
      // retry whose persisted ref is the bare source name, retains the selected
      // source instead of reinterpreting that bare ref; qualified refs re-resolve
      // as spelled. Older rows without provenance retain the legacy path.
      if (
        (restoreMode ||
          getTeammateConfig(branchRecord) ||
          (shouldCreateBranch && branchRecord.base_ref === branchRecord.base_source?.name)) &&
        branchRecord.base_source
      ) {
        const source = branchRecord.base_source;
        return resolveGitRef(undefined, source.name, {
          refType: refType || 'branch',
          remote: { url: source.remote_url },
          remoteOnly: true,
          env: gitEnvironmentForRemote(source.remote_url, [remoteUrl, sourceRemoteUrl], env),
        });
      }
      // Omission, not the spelling "main", identifies the implicit default.
      // Registered metadata is the source authority; mutable cache remotes and
      // local branches are not. Resolve its live tip, then let the materializer
      // fetch from this exact URL and consume the pinned SHA. No local reset or
      // stale-cache fallback, and no assumption that its remote is named origin.
      if (shouldCreateBranch && !branchRecord.base_ref && !sourceRemoteUrl && remoteUrl) {
        return resolveGitRef(undefined, sourceBranch, {
          refType: refType || 'branch',
          remote: { url: remoteUrl },
          remoteOnly: true,
          env,
        });
      }
      try {
        return await resolveGitRef(resolutionPath, requestedStartingRef, {
          refType: refType || 'branch',
          ...(sourceRemoteUrl
            ? { remote: { url: sourceRemoteUrl }, remoteOnly: true }
            : remoteUrl
              ? { remote: { url: remoteUrl, name: 'origin' } }
              : {}),
          env,
        });
      } catch (error) {
        // Clone storage treats the registered checkout as a cache, so the live remote settles a new branch's source the cache disagrees with.
        if (
          !shouldCreateBranch ||
          storageMode !== 'clone' ||
          !remoteUrl ||
          !(error instanceof Error && error.message.includes('is ambiguous'))
        )
          throw error;
        return resolveGitRef(undefined, requestedStartingRef, {
          refType: 'branch',
          remote: { url: remoteUrl, name: 'origin' },
          remoteOnly: true,
          env,
        });
      }
    };
    let resolvedStartingRef =
      restoreMode || alreadyMaterialized ? undefined : await resolveStartingRef();

    if (resolvedStartingRef) {
      await client.service('branches').patch(branchId, {
        ...attemptFence,
        base_ref: resolvedStartingRef.ref,
        base_sha: resolvedStartingRef.sha,
        ...(resolvedStartingRef.remoteUrl
          ? {
              base_source: {
                name: resolvedStartingRef.name,
                remote_url: stripGitUrlCredentials(resolvedStartingRef.remoteUrl),
              },
            }
          : {}),
      });
      console.log(
        `[git.branch.add] Resolved '${requestedStartingRef}' to ${resolvedStartingRef.ref} @ ${resolvedStartingRef.sha}`
      );
    }

    if (alreadyMaterialized) {
      console.log(
        `[git.branch.add] Existing checkout for '${branch}' already present at ${branchPath} — adopting it (idempotent retry)`
      );
    } else if (storageMode === 'clone') {
      // Self-standing clone path. The remote URL is daemon-resolved from the
      // repo record; refuse to silently fall through to worktree mode if it
      // didn't come along — that would defeat the leak-defense reason for
      // picking clone mode in the first place. (Belt + braces: the executor
      // payload schema also enforces this via superRefine.)
      if (!remoteUrl) {
        throw new Error(
          `Cannot materialize clone-mode branch: tenant-scoped repository ${repoId} has no remote_url.`
        );
      }

      // When creating a new branch, clone the source branch and have the
      // helper fork off the cloned tip. When checking out an existing
      // branch, just clone the ref directly. The helper owns both flows so
      // the executor handler doesn't have to orchestrate post-clone git ops.
      let cloneRef = resolvedStartingRef?.name ?? branch;
      let cloneRemoteUrl = localHome ? TEAMMATE_FRAMEWORK_REPO_URL : remoteUrl;
      let newBranchName: string | undefined;

      if (shouldCreateBranch) {
        const restoreFromDestination = restoreMode
          ? await isRemoteRefVisibleForClone({
              remoteUrl,
              ref: branch,
              refType: 'branch',
              env,
            })
          : false;

        if (!restoreFromDestination) {
          resolvedStartingRef ??= await resolveStartingRef();
          cloneRef = resolvedStartingRef?.name ?? sourceBranch ?? branch;
          cloneRemoteUrl = localHome
            ? TEAMMATE_FRAMEWORK_REPO_URL
            : (resolvedStartingRef?.remoteUrl ??
              (resolvedStartingRef?.kind === 'local_branch' ||
              resolvedStartingRef?.kind === 'commit' ||
              (resolvedStartingRef?.kind === 'tag' && !resolvedStartingRef.remoteUrl)
                ? repoPath
                : baseRemoteUrl || remoteUrl));
          newBranchName = branch !== cloneRef ? branch : undefined;
        }
      } else if (resolvedStartingRef) {
        cloneRemoteUrl = localHome
          ? TEAMMATE_FRAMEWORK_REPO_URL
          : (resolvedStartingRef.remoteUrl ??
            (resolvedStartingRef.kind === 'local_branch' ||
            resolvedStartingRef.kind === 'commit' ||
            resolvedStartingRef.kind === 'tag'
              ? repoPath
              : remoteUrl));
      }
      if (!cloneRemoteUrl) {
        throw new Error(`Cannot materialize resolved ref '${requestedStartingRef}': no source URL`);
      }
      console.log(
        `[git.branch.add] Using createBranchAsClone (sourceRemote=${redactGitUrlCredentials(cloneRemoteUrl)}, ` +
          `origin=${redactGitUrlCredentials(remoteUrl)}, ` +
          `ref=${cloneRef}${newBranchName ? `, newBranch=${newBranchName}` : ''}, ` +
          `depth=${cloneDepth ?? 'full'}, referenceHint=${referencePath ?? 'none'})`
      );
      await createBranchAsClone({
        remoteUrl: cloneRemoteUrl,
        localHome,
        ...(!localHome && cloneRemoteUrl !== remoteUrl ? { originRemoteUrl: remoteUrl } : {}),
        targetPath: branchPath,
        ref: cloneRef,
        ...(newBranchName ? { newBranchName } : {}),
        ...(resolvedStartingRef?.kind === 'commit' ? { detached: true } : {}),
        ...(resolvedStartingRef ? { expectedSha: resolvedStartingRef.sha } : {}),
        depth: cloneDepth,
        // Pass the daemon's hint through unconditionally. The helper does
        // the existsSync check on the executor's filesystem and falls back
        // gracefully if the path isn't actually mounted here.
        ...(referencePath ? { referencePath } : {}),
        env: gitEnvironmentForRemote(cloneRemoteUrl, [remoteUrl, sourceRemoteUrl], env),
      });
    } else if (restoreMode && sourceBranch) {
      // Restore mode: smart branch detection — checks if branch exists on remote,
      // falls back to creating from base ref if not. Safe because it only creates
      // a new branch when ls-remote confirms the branch doesn't exist anywhere.
      console.log(
        `[git.branch.add] Using restoreBranchFilesystem (branch: ${branch}, base: ${sourceBranch})`
      );
      const result = await restoreBranchFilesystem(
        repoPath,
        branchPath,
        branch,
        sourceBranch,
        env,
        baseRemoteUrl,
        refType || 'branch',
        remoteUrl,
        filesystemRecovery
      );
      if (!result.success) {
        throw new Error(`restoreBranchFilesystem failed: ${result.error}`);
      }
      console.log(`[git.branch.add] Restored branch via ${result.strategy} strategy`);
    } else {
      await createBranch(
        repoPath,
        branchPath,
        shouldCreateBranch
          ? branch
          : resolvedStartingRef?.kind === 'remote_branch' ||
              resolvedStartingRef?.kind === 'local_branch'
            ? resolvedStartingRef.name
            : (resolvedStartingRef?.ref ?? branch),
        shouldCreateBranch,
        true, // pullLatest
        resolvedStartingRef?.remoteUrl
          ? resolvedStartingRef.name
          : shouldCreateBranch
            ? resolvedStartingRef?.ref
            : undefined,
        env,
        refType,
        resolvedStartingRef?.remoteUrl ?? baseRemoteUrl,
        remoteUrl,
        resolvedStartingRef?.sha,
        gitEnvironmentForRemote(
          resolvedStartingRef?.remoteUrl ?? baseRemoteUrl ?? '',
          [remoteUrl, sourceRemoteUrl],
          env
        ) ?? {},
        resolvedStartingRef
      );
    }

    console.log(`[git.branch.add] Branch created at ${branchPath}`);

    // Durable workspace ownership prevents a retry/restore from adopting an
    // archived or unrelated checkout which merely happens to use the same ref.
    if (!existingRestore) {
      const { git: materializedGit } = createGit(branchPath);
      const markerPath = (await materializedGit.revparse(['--git-path', 'agor-branch-id'])).trim();
      await writeFile(resolve(branchPath, markerPath), `${branchId}\n`, { mode: 0o600 });
    }

    // Persist only filesystem outcome directly. Executable environment
    // rendering belongs to the daemon's existing authorization/validation
    // boundary and is derived there from trusted repo configuration.
    if (branchId) {
      if (repo.environment) {
        try {
          const renderer = client.service(`branches/${branchId}/render-environment`) as unknown as {
            create(data: Record<string, never>): Promise<unknown>;
          };
          await renderer.create({});
          console.log(`[git.branch.add] Environment templates rendered by daemon`);
        } catch (error) {
          console.error(
            `[git.branch.add] Failed to render templates:`,
            error instanceof Error ? error.message : String(error)
          );
          // Filesystem materialization succeeded; keep the branch usable even
          // if environment rendering is independently unavailable.
        }
      }
    }

    // No filesystem work (including fallback recovery) may follow publication
    // of readiness: deletion may acquire the Branch fence immediately afterward.
    materializationWritesSettled = true;
    await client
      .service('branches')
      .patch(branchId, { filesystem_status: 'ready', ...attemptFence });

    return {
      success: true,
      data: {
        branchPath,
        branchName,
        branch,
        repoPath,
        repoId,
        branchId,
      },
    };
  } catch (error) {
    const errorMessage = cloneDiagnostic(
      error instanceof Error ? error.message : String(error),
      gitEnv
    );
    console.error('[git.branch.add] Failed:', errorMessage);

    // Provide user-friendly error messages for common failures. Match on the
    // specific "ref already attached to another worktree" signal — NOT merely
    // the word "branch", which also appears in the non-empty-directory message
    // and would otherwise be misreported as a ref collision.
    let userMessage = errorMessage;
    if (
      payload.params.restoreMode &&
      /is in use by another|already registered|already checked out/.test(errorMessage)
    ) {
      userMessage =
        'Recovery cannot attach this checkout: Git registration is stale or the ref is occupied. Keep files and refs intact. An operator must verify the target storage and backups in the executor storage context before target-scoped repair; do not run global worktree repair or prune.';
    } else if (errorMessage.includes('is in use by another')) {
      userMessage = `A branch named '${resolvedBranchName || 'unknown'}' already exists and is in use by another branch. Please choose a different name.`;
    } else if (errorMessage.includes('already exists') && errorMessage.includes('not empty')) {
      userMessage = `Directory '${resolvedBranchPath || resolvedBranchName || 'unknown'}' already exists and is not empty. An archived or partially-cleaned branch may still occupy this path.`;
    }

    // Try to mark branch as failed with error details (if we have a branchId and client)
    if (branchId && client && !materializationWritesSettled && resolvedBranchPath) {
      try {
        await client.service('branches').patch(branchId, {
          filesystem_status: 'failed',
          error_message: userMessage,
          ...attemptFence,
        });
        console.log(`[git.branch.add] Marked branch as failed`);
      } catch (patchError) {
        console.error(
          '[git.branch.add] Failed to mark branch as failed:',
          patchError instanceof Error ? patchError.message : String(patchError)
        );
      }
    }

    return {
      success: false,
      error: {
        code: 'GIT_BRANCH_ADD_FAILED',
        message: userMessage,
        details: {
          branchId,
          repoId: payload.params.repoId,
          repoPath: resolvedRepoPath,
          branchName: resolvedBranchName,
          branchPath: resolvedBranchPath,
        },
      },
    };
  } finally {
    if (client) {
      try {
        client.io.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }
}

/**
 * Handle git.branch.remove command
 *
 * Removes filesystem state only. Database finalization belongs to the deletion
 * workflow; no filesystem operation is atomic with a database transaction.
 */
export async function handleGitBranchRemove(
  payload: GitBranchRemovePayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  // Dry run mode
  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'git.branch.remove',
        branchId: payload.params.branchId,
        branchPath: payload.params.branchPath,
        force: payload.params.force,
        storageMode: payload.params.storageMode,
      },
    };
  }

  try {
    const branchId = payload.params.branchId;
    const branchPath = payload.params.branchPath;
    const branchesRoot = payload.params.branchesRoot;
    const storageMode = payload.params.storageMode ?? 'worktree';

    console.log(
      `[git.branch.remove] Removing branch at ${branchPath} (storageMode=${storageMode})...`
    );

    await removeBranchWorkspace({
      branchPath,
      branchesRoot,
      repoPath: payload.params.repoPath,
      storageMode,
      branchId,
    });
    // Preserve the legacy caller's explicit ref policy outside workspace removal.
    // Permanent deletion retains shared Git refs and does not request this step.
    if (storageMode === 'worktree' && payload.params.deleteBranch && payload.params.branch) {
      try {
        await deleteBranch(payload.params.repoPath, payload.params.branch);
      } catch {
        console.warn('[git.branch.remove] event=ref_removal_failed');
      }
    }

    return {
      success: true,
      data: {
        branchId,
        branchPath,
        filesystemRemoved: true,
      },
    };
  } catch {
    const errorMessage = 'Workspace removal could not be verified';
    console.error('[git.branch.remove] event=workspace_removal_failed');

    return {
      success: false,
      error: {
        code: 'GIT_BRANCH_REMOVE_FAILED',
        message: errorMessage,
        details: {
          branchId: payload.params.branchId,
          branchPath: payload.params.branchPath,
        },
      },
    };
  }
}

/**
 * Handle git.branch.clean command
 *
 * Removes untracked files and build artifacts from the branch.
 * Uses `git clean -fdx` which removes untracked files, directories,
 * and ignored files (node_modules, build artifacts, etc.)
 */
export async function handleGitBranchClean(
  payload: GitBranchCleanPayload,
  options: CommandOptions
): Promise<ExecutorResult> {
  // Dry run mode
  if (options.dryRun) {
    return {
      success: true,
      data: {
        dryRun: true,
        command: 'git.branch.clean',
        branchPath: payload.params.branchPath,
      },
    };
  }

  try {
    const branchPath = payload.params.branchPath;

    console.log(`[git.branch.clean] Cleaning branch at ${branchPath}...`);

    // Clean the branch
    const result = await cleanBranch(branchPath);

    console.log(`[git.branch.clean] Cleaned ${result.filesRemoved} files from ${branchPath}`);

    return {
      success: true,
      data: {
        branchPath,
        filesRemoved: result.filesRemoved,
      },
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[git.branch.clean] Failed:', errorMessage);

    return {
      success: false,
      error: {
        code: 'GIT_BRANCH_CLEAN_FAILED',
        message: errorMessage,
        details: {
          branchPath: payload.params.branchPath,
        },
      },
    };
  }
}
