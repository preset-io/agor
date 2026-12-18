import { mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UserGitEnvironment } from '@agor/git/pure';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createExecutorClient: vi.fn(),
  // Synthetic branch paths live outside any real root; the containment walk
  // itself is covered against the filesystem in its own test below.
  resolveManagedBranchWorkspacePath: vi.fn(async (branchPath: string) => branchPath),
  diagnoseGit: vi.fn(),
  parseAgorYml: vi.fn(),
  writeAgorYml: vi.fn(),
  deleteBranchDirectory: vi.fn(),
  deleteRepoDirectory: vi.fn(),
  cloneRepo: vi.fn(),
  createBranch: vi.fn(),
  restoreBranchFilesystem: vi.fn(),
  createBranchAsClone: vi.fn(),
  resolveGitRef: vi.fn(),
  isRemoteRefVisibleForClone: vi.fn(),
  getReposDir: vi.fn(() => '/safe/repos'),
  addConfig: vi.fn(),
  gitRaw: vi.fn(),
  gitRevparse: vi.fn(),
  writeFile: vi.fn(),
  isValidGitRepo: vi.fn(),
  getDefaultBranch: vi.fn(),
  getRemoteUrl: vi.fn(),
  ensureGitRemoteUrl: vi.fn(),
  scanGitConfigRemoteCredentials: vi.fn(),
  scrubGitConfigRemoteCredentials: vi.fn(),
  userHome: '/passwd/home',
}));

// Only `writeFile` is stubbed: `git.branch.add` uses it to drop the durable
// workspace-ownership marker, and these cases run against unwritable synthetic
// branch paths. Everything else (including this file's own tmpdir helpers)
// stays real.
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('node:fs/promises');
  return { ...actual, writeFile: mocks.writeFile };
});

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, userInfo: vi.fn(() => ({ homedir: mocks.userHome })) };
});

vi.mock('@agor/core/config', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@agor/core/config');
  return {
    ...actual,
    getReposDir: mocks.getReposDir,
  };
});

vi.mock('@agor/core/config/node', () => ({
  parseAgorYml: mocks.parseAgorYml,
  writeAgorYml: mocks.writeAgorYml,
}));

vi.mock('../git/index.js', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../git/index.js');
  return {
    ...actual,
    createGit: vi.fn(() => ({
      git: { addConfig: mocks.addConfig, raw: mocks.gitRaw, revparse: mocks.gitRevparse },
    })),
    cloneRepo: mocks.cloneRepo,
    createBranch: mocks.createBranch,
    restoreBranchFilesystem: mocks.restoreBranchFilesystem,
    createBranchAsClone: mocks.createBranchAsClone,
    resolveGitRef: mocks.resolveGitRef,
    isRemoteRefVisibleForClone: mocks.isRemoteRefVisibleForClone,
    deleteBranchDirectory: mocks.deleteBranchDirectory,
    deleteRepoDirectory: mocks.deleteRepoDirectory,
    isValidGitRepo: mocks.isValidGitRepo,
    getDefaultBranch: mocks.getDefaultBranch,
    getRemoteUrl: mocks.getRemoteUrl,
    ensureGitRemoteUrl: mocks.ensureGitRemoteUrl,
    scanGitConfigRemoteCredentials: mocks.scanGitConfigRemoteCredentials,
    scrubGitConfigRemoteCredentials: mocks.scrubGitConfigRemoteCredentials,
  };
});

vi.mock('@agor/git', async () => {
  const actual = await vi.importActual<typeof import('@agor/git')>('@agor/git');
  return {
    ...actual,
    diagnoseGit: mocks.diagnoseGit,
    resolveManagedBranchWorkspacePath: mocks.resolveManagedBranchWorkspacePath,
  };
});

vi.mock('../services/feathers-client.js', () => ({
  createExecutorClient: mocks.createExecutorClient,
}));

import {
  handleBranchAgorYmlExport,
  handleBranchAgorYmlImport,
  handleGitBranchAdd,
  handleGitBranchRemove,
  handleGitClone,
  handleGitManagedCredentialsReconcile,
  handleGitRepoDelete,
  handleGitRepoInspect,
  handleGitRepoRealignOrigin,
} from './git.js';

const repoId = '550e8400-e29b-41d4-a716-446655440001';
const branchId = '550e8400-e29b-41d4-a716-446655440002';
const deleteRoots = { reposRoot: '/safe/repos', branchesRoot: '/safe/worktrees' };
// Provisioning creates its server-derived root before containment; keep it real and writable.
const BRANCHES_ROOT = mkdtempSync(join(tmpdir(), 'agor-branches-root-'));

const DEFAULT_PROVISIONING_ATTEMPT = 'fixture-provisioning-attempt';

function createClient(records: {
  gitEnv?: UserGitEnvironment;
  repo?: Record<string, unknown>;
  repoPages?: Array<Array<Record<string, unknown>>>;
  branches?: Array<Record<string, unknown>>;
  branchPages?: Array<Array<Record<string, unknown>>>;
  branch?: Record<string, unknown>;
  branchFindQueries?: Array<Record<string, unknown>>;
  patchedRepos?: Array<Record<string, unknown>>;
  patchedBranches?: Array<Record<string, unknown>>;
  renderedBranches?: string[];
  branchGetError?: Error;
}) {
  const client = {
    io: { disconnect: vi.fn() },
    service: vi.fn((name: string) => {
      if (name === 'repos') {
        const find = vi.fn(
          async ({ query }: { query?: { $skip?: number; $limit?: number } } = {}) => {
            const allRepos = records.repoPages?.flat() ?? (records.repo ? [records.repo] : []);
            const skip = query?.$skip ?? 0;
            const limit = query?.$limit ?? 1000;
            return {
              data: allRepos.slice(skip, skip + limit),
              total: allRepos.length,
              limit,
              skip,
            };
          }
        );
        return {
          get: vi.fn(async () => records.repo),
          patch: vi.fn(async (_id: string, data: Record<string, unknown>) => {
            records.patchedRepos?.push(data);
            return { ...(records.repo ?? {}), ...data };
          }),
          create: vi.fn(async (data: Record<string, unknown>) => data),
          find,
        };
      }
      if (name === 'executor-git-environment') {
        return { create: vi.fn(async () => records.gitEnv ?? {}) };
      }
      if (name === 'branches') {
        const find = vi.fn(
          async ({ query }: { query?: { $skip?: number; $limit?: number } } = {}) => {
            records.branchFindQueries?.push(query ?? {});
            if (records.branchPages) {
              const skip = query?.$skip ?? 0;
              const limit = query?.$limit ?? 1000;
              const allBranches = records.branchPages.flat();
              return {
                data: allBranches.slice(skip, skip + limit),
                total: allBranches.length,
                limit,
                skip,
              };
            }
            const data = records.branches ?? [];
            return {
              data,
              total: data.length,
              limit: query?.$limit ?? data.length,
              skip: query?.$skip ?? 0,
            };
          }
        );
        return {
          get: vi.fn(async () => {
            if (records.branchGetError) throw records.branchGetError;
            return records.branch
              ? {
                  filesystem_status: 'creating',
                  provisioning_attempt_id: DEFAULT_PROVISIONING_ATTEMPT,
                  ...records.branch,
                }
              : undefined;
          }),
          find,
          patch: vi.fn(async (_id: string, data: Record<string, unknown>) => {
            records.patchedBranches?.push(data);
            return { ...(records.branch ?? {}), ...data };
          }),
        };
      }
      if (name === `branches/${branchId}/render-environment`) {
        return {
          create: vi.fn(async () => {
            records.renderedBranches?.push(branchId);
            return records.branch;
          }),
        };
      }
      throw new Error(`unexpected service ${name}`);
    }),
  };
  mocks.createExecutorClient.mockResolvedValue(client);
  return client;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getReposDir.mockReturnValue('/safe/repos');
  mocks.diagnoseGit.mockResolvedValue({
    status: 'ready',
    binary: '/usr/bin/git',
    version: '2.47.1',
  });
  mocks.writeFile.mockResolvedValue(undefined);
  mocks.gitRevparse.mockImplementation(async (args: string[]) =>
    args.includes('--git-path') ? 'agor-branch-id\n' : 'sha-abc\n'
  );
  mocks.gitRaw.mockImplementation(async (args: string[]) => {
    if (args.includes('status')) return '';
    if (args.includes('--abbrev-ref')) return 'main\n';
    if (args.includes('HEAD')) return 'sha-abc\n';
    return '';
  });
  mocks.cloneRepo.mockResolvedValue({
    path: '/safe/repos/smoke/agor-assistant-pr1258',
    repoName: 'agor-assistant',
    defaultBranch: 'main',
  });
  mocks.createBranchAsClone.mockResolvedValue({ path: '/trusted/branch', ref: 'main' });
  mocks.resolveGitRef.mockImplementation(
    async (_repoPath: string, input: string, options: { remote?: { url: string } }) => ({
      input,
      ref: input,
      sha: '0123456789abcdef0123456789abcdef01234567',
      kind: options.remote ? 'remote_branch' : 'local_branch',
      name: input,
      ...(options.remote ? { remoteUrl: options.remote.url } : {}),
    })
  );
  mocks.isRemoteRefVisibleForClone.mockResolvedValue(false);
  mocks.restoreBranchFilesystem.mockResolvedValue({ success: true, strategy: 'checkout' });
  mocks.isValidGitRepo.mockResolvedValue(true);
  mocks.getDefaultBranch.mockResolvedValue('main');
  mocks.getRemoteUrl.mockResolvedValue('https://user:secret@example.com/org/repo.git');
  mocks.scanGitConfigRemoteCredentials.mockResolvedValue({
    findings: [{ configPath: '/repo/.git/config' }],
  });
  mocks.scrubGitConfigRemoteCredentials.mockResolvedValue({ findings: [] });
  mocks.ensureGitRemoteUrl.mockResolvedValue({ changed: false });
});

describe('managed executor git/fs commands', () => {
  it('redacts clone credentials consistently in persistence, logs and the executor result', async () => {
    const token = 'ghp_test_only_12345678901234567890';
    const patchedRepos: Array<Record<string, unknown>> = [];
    createClient({ repo: { repo_id: repoId }, patchedRepos, gitEnv: { GITHUB_TOKEN: token } });
    mocks.cloneRepo.mockRejectedValueOnce(
      new Error(
        `Cloning into 'repo'...\nremote: ${token}\nfatal: Authentication failed for https://user:password@example.com/repo.git`
      )
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await handleGitClone(
        {
          command: 'git.clone',
          sessionToken: 'tenant-token',
          params: {
            url: 'https://example.com/repo.git',
            outputPath: '/safe/repos/repo',
            repoId,
            cloneGeneration: 2,
            createDbRecord: true,
            importEnvironmentConfig: false,
          },
        },
        {}
      );
      expect(result).toMatchObject({
        success: false,
        error: { message: expect.stringContaining('fatal: Authentication failed') },
      });
      expect(patchedRepos).toContainEqual({
        clone_status: 'failed',
        clone_generation: 2,
        clone_error: { category: 'auth_failed', exit_code: 1, message: result.error?.message },
      });
      const surfaces = JSON.stringify({ result, patchedRepos, logs: log.mock.calls });
      expect(surfaces).not.toContain(token);
      expect(surfaces).not.toContain('password');
    } finally {
      log.mockRestore();
    }
  });

  it('persists the actual multiline clone failure rather than just the progress banner (#2642)', async () => {
    const patchedRepos: Array<Record<string, unknown>> = [];
    createClient({ repo: { repo_id: repoId }, patchedRepos });
    mocks.cloneRepo.mockRejectedValueOnce(
      new Error(
        "Cloning into '/safe/repos/apache/superset'...\n" +
          'remote: Repository not found.\n' +
          "fatal: repository 'https://github.com/apache/superset.git/' not found\n"
      )
    );

    const result = await handleGitClone(
      {
        command: 'git.clone',
        sessionToken: 'tenant-token',
        params: {
          url: 'https://github.com/apache/superset.git',
          slug: 'apache/superset',
          outputPath: '/safe/repos/apache/superset',
          repoId,
          createDbRecord: true,
          importEnvironmentConfig: false,
        },
      },
      {}
    );

    expect(result.success).toBe(false);
    expect(patchedRepos).toContainEqual({
      clone_status: 'failed',
      clone_error: {
        exit_code: 1,
        category: 'not_found',
        message: expect.stringContaining('remote: Repository not found.\nfatal: repository'),
      },
    });
    expect(mocks.cloneRepo).toHaveBeenCalledTimes(1);
  });

  it('fails closed before clone when executor Git is unavailable', async () => {
    const patchedRepos: Array<Record<string, unknown>> = [];
    createClient({ repo: { repo_id: repoId }, patchedRepos });
    mocks.diagnoseGit.mockResolvedValueOnce({
      status: 'missing',
      detail: 'Git executable is unavailable. Install Git and retry.',
    });

    const result = await handleGitClone(
      {
        command: 'git.clone',
        sessionToken: 'tenant-token',
        params: {
          url: 'https://example.com/repo.git',
          slug: 'repo',
          repoId,
          createDbRecord: false,
          importEnvironmentConfig: false,
        },
      },
      {}
    );

    expect(result).toMatchObject({
      success: false,
      error: { code: 'GIT_CLONE_FAILED', message: expect.stringContaining('Install Git') },
    });
    expect(mocks.cloneRepo).not.toHaveBeenCalled();
    expect(patchedRepos).toContainEqual(
      expect.objectContaining({
        clone_status: 'failed',
        clone_error: expect.objectContaining({ category: 'git_unavailable' }),
      })
    );
  });

  it.each(['create', 'retry', 'restore'] as const)(
    'derives retained-ref policy from admitted row intent, not the restoreMode hint: %s',
    async (operation) => {
      const root = await mkdtemp(join(tmpdir(), 'agor-recovery-intent-'));
      try {
        createClient({
          repo: { repo_id: repoId, local_path: root, remote_url: 'https://example.test/repo.git' },
          branch: {
            branch_id: branchId,
            repo_id: repoId,
            name: 'personal',
            ref: 'personal',
            path: join(root, 'missing'),
            storage_mode: 'worktree',
            provisioning_operation: operation,
            provisioning_attempt_id: 'admitted',
          },
        });
        const result = await handleGitBranchAdd(
          {
            command: 'git.branch.add',
            sessionToken: 'tenant-token',
            params: {
              branchesRoot: BRANCHES_ROOT,
              branchId,
              repoId,
              allowExistingCheckout: false,
              useReference: false,
              restoreMode: true,
              provisioningAttemptId: 'admitted',
            },
          },
          {}
        );
        expect(result.success).toBe(true);
        expect(mocks.restoreBranchFilesystem).toHaveBeenCalledWith(
          root,
          join(root, 'missing'),
          'personal',
          'main',
          {},
          undefined,
          'branch',
          'https://example.test/repo.git',
          operation === 'restore'
        );
        expect(mocks.resolveGitRef).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it.each(['stale-attempt', 'missing-attempt', 'missing-hint', 'wrong-repo', 'denied-branch'])(
    'refuses recovery before Git work when authority/admission is invalid: %s',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'agor-denied-recovery-'));
      try {
        createClient({
          branchGetError:
            kind === 'denied-branch' ? new Error('Branch is outside caller tenant') : undefined,
          repo: { repo_id: repoId, local_path: root },
          branch: {
            branch_id: branchId,
            repo_id: kind === 'wrong-repo' ? 'foreign-repo' : repoId,
            path: join(root, 'missing'),
            name: 'personal',
            provisioning_operation: 'restore',
            provisioning_attempt_id: kind === 'missing-attempt' ? undefined : 'admitted',
          },
        });
        const result = await handleGitBranchAdd(
          {
            command: 'git.branch.add',
            sessionToken: 'tenant-token',
            params: {
              branchesRoot: BRANCHES_ROOT,
              branchId,
              repoId,
              allowExistingCheckout: false,
              useReference: false,
              restoreMode: kind !== 'missing-hint',
              provisioningAttemptId:
                kind === 'missing-attempt'
                  ? undefined
                  : kind === 'stale-attempt'
                    ? 'stale'
                    : 'admitted',
            },
          },
          {}
        );
        expect(result.success).toBe(false);
        expect(mocks.restoreBranchFilesystem).not.toHaveBeenCalled();
        expect(mocks.createBranch).not.toHaveBeenCalled();
        expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
        expect(mocks.writeFile).not.toHaveBeenCalled();
        await expect(stat(join(root, 'missing'))).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('refuses to materialize a stored path that fails root containment', async () => {
    const patchedBranches: Array<Record<string, unknown>> = [];
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://example.test/r.git',
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: join(BRANCHES_ROOT, 'org', 'repo', 'parent', 'link', 'new'),
        name: 'parent/link/new',
        ref: 'main',
        new_branch: false,
        ref_type: 'branch',
        storage_mode: 'clone',
      },
      patchedBranches,
      renderedBranches: [],
    });
    mocks.resolveManagedBranchWorkspacePath.mockRejectedValueOnce(
      new Error('Safety check failed: Branch deletion path contains a symlink')
    );

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
        },
      },
      {}
    );

    expect(result.success).toBe(false);
    expect(mocks.createBranch).not.toHaveBeenCalled();
    expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(patchedBranches).toContainEqual(
      expect.objectContaining({
        filesystem_status: 'failed',
        error_message: expect.stringContaining('failed containment'),
      })
    );
  });

  it('resolves trusted repo metadata just-in-time inside git.branch.add', async () => {
    const patchedBranches: Array<Record<string, unknown>> = [];
    const renderedBranches: string[] = [];
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://user:secret@example.com/trusted/repo.git',
        environment: {
          version: 2,
          default: 'dev',
          variants: { dev: { start: 'pnpm dev' } },
        },
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'feature',
        ref: 'trusted-ref',
        base_ref: 'trusted-base',
        base_remote_url: 'https://github.com/preset-io/agor-teammate.git',
        new_branch: true,
        ref_type: 'branch',
        storage_mode: 'clone',
        clone_depth: 42,
      },
      patchedBranches,
      renderedBranches,
    });

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          useReference: true,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.resolveManagedBranchWorkspacePath).toHaveBeenCalledWith(
      '/trusted/branch',
      BRANCHES_ROOT
    );
    expect(mocks.createBranchAsClone).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteUrl: 'https://github.com/preset-io/agor-teammate.git',
        originRemoteUrl: 'https://example.com/trusted/repo.git',
        ref: 'trusted-base',
        newBranchName: 'trusted-ref',
        depth: 42,
        referencePath: '/trusted/repo',
      })
    );
    // The durable workspace-ownership marker must land before the branch is
    // acknowledged ready — it is what stops a later retry/restore from adopting
    // an archived or unrelated checkout at the same deterministic path.
    expect(mocks.writeFile).toHaveBeenCalledWith(
      '/trusted/branch/agor-branch-id',
      `${branchId}\n`,
      { mode: 0o600 }
    );
    expect(patchedBranches).toContainEqual({
      filesystem_status: 'ready',
      provisioning_attempt_id: DEFAULT_PROVISIONING_ATTEMPT,
    });
    expect(patchedBranches).toContainEqual({
      provisioning_attempt_id: DEFAULT_PROVISIONING_ATTEMPT,
      base_ref: 'trusted-base',
      base_sha: '0123456789abcdef0123456789abcdef01234567',
      base_source: {
        name: 'trusted-base',
        remote_url: 'https://github.com/preset-io/agor-teammate.git',
      },
    });
    expect(renderedBranches).toEqual([branchId]);
    expect(patchedBranches.some((patch) => 'start_command' in patch)).toBe(false);
  });

  it('redacts template source failures before logging or publishing technical details', async () => {
    const token = 'synthetic-template-token';
    const patchedBranches: Array<Record<string, unknown>> = [];
    createClient({
      repo: { repo_id: repoId, remote_url: 'https://example.test/private.git' },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'teammate',
        ref: 'teammate',
        new_branch: true,
        storage_mode: 'clone',
        custom_context: { teammate: { kind: 'teammate', displayName: 'Fixture' } },
      },
      gitEnv: { GITHUB_TOKEN: token },
      patchedBranches,
    });
    mocks.resolveGitRef.mockRejectedValueOnce(
      new Error(`Authentication failed ${token} https://user:secret@example.test/private.git`)
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await handleGitBranchAdd(
        {
          command: 'git.branch.add',
          sessionToken: 'fixture',
          params: {
            provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
            branchesRoot: BRANCHES_ROOT,
            branchId,
            repoId,
            allowExistingCheckout: false,
            useReference: false,
          },
        },
        {}
      );
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Authentication failed');
      const diagnostic = JSON.stringify([result, patchedBranches, log.mock.calls]);
      expect(diagnostic).not.toContain(token);
      expect(diagnostic).not.toContain('user:secret');
      expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('resolves once before worktree dispatch and reports the concrete ref and SHA', async () => {
    const patchedBranches: Array<Record<string, unknown>> = [];
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://example.com/trusted/repo.git',
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'feature',
        ref: 'feature',
        base_ref: 'origin/main',
        new_branch: true,
        ref_type: 'branch',
        storage_mode: 'worktree',
      },
      patchedBranches,
    });
    mocks.resolveGitRef.mockResolvedValueOnce({
      input: 'origin/main',
      ref: 'origin/main',
      sha: 'abcdef0123456789abcdef0123456789abcdef01',
      kind: 'remote_branch',
      name: 'main',
      remoteName: 'origin',
      remoteUrl: 'https://example.com/trusted/repo.git',
    });

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          useReference: false,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.resolveGitRef).toHaveBeenCalledOnce();
    expect(mocks.createBranch).toHaveBeenCalledWith(
      '/trusted/repo',
      '/trusted/branch',
      'feature',
      true,
      true,
      'main',
      {},
      'branch',
      'https://example.com/trusted/repo.git',
      'https://example.com/trusted/repo.git',
      'abcdef0123456789abcdef0123456789abcdef01',
      {},
      expect.objectContaining({ kind: 'remote_branch', remoteName: 'origin' })
    );
    expect(patchedBranches).toContainEqual({
      provisioning_attempt_id: DEFAULT_PROVISIONING_ATTEMPT,
      base_ref: 'origin/main',
      base_sha: 'abcdef0123456789abcdef0123456789abcdef01',
      base_source: { name: 'main', remote_url: 'https://example.com/trusted/repo.git' },
    });
  });

  it.each([
    ['personal/topic', false, false],
    ['refs/remotes/personal/topic', false, false],
    ['personal/topic', true, false],
    ['personal/topic', false, true],
  ] as const)(
    'withholds managed credentials from configured/persisted clone source %s (restore=%s, teammate=%s)',
    async (baseRef, restoreMode, teammate) => {
      const actual = await vi.importActual<typeof import('@agor/git')>('@agor/git');
      const authorization: Array<string | undefined> = [];
      const server = createServer((req, res) => {
        authorization.push(req.headers.authorization);
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const root = await mkdtemp(join(tmpdir(), 'agor-untrusted-clone-'));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const remoteUrl = `http://127.0.0.1:${address.port}/repo.git`;
        createClient({
          repo: {
            repo_id: repoId,
            local_path: root,
            remote_url: 'https://authorized.example/repo.git',
          },
          branch: {
            branch_id: branchId,
            repo_id: repoId,
            path: join(root, 'clone'),
            name: 'feature',
            ref: 'feature',
            base_ref: baseRef,
            ...(restoreMode || teammate
              ? { base_source: { name: 'topic', remote_url: remoteUrl } }
              : {}),
            ...(teammate
              ? { custom_context: { teammate: { kind: 'teammate', displayName: 'Fixture' } } }
              : {}),
            new_branch: true,
            ref_type: 'branch',
            storage_mode: 'clone',
          },
          gitEnv: {
            GITHUB_TOKEN: 'synthetic-tenant-a-token',
            HTTPS_PROXY: 'http://user:password@unrelated.invalid',
          },
        });
        mocks.resolveGitRef.mockResolvedValueOnce({
          input: baseRef,
          ref: baseRef,
          name: 'topic',
          kind: 'remote_branch',
          sha: '0123456789abcdef0123456789abcdef01234567',
          remoteUrl,
        });
        mocks.createBranchAsClone.mockImplementation(actual.createBranchAsClone);
        const result = await handleGitBranchAdd(
          {
            command: 'git.branch.add',
            sessionToken: 'tenant-token',
            params: {
              provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
              branchesRoot: BRANCHES_ROOT,
              branchId,
              repoId,
              allowExistingCheckout: false,
              useReference: false,
              restoreMode,
            },
          },
          {}
        );
        expect(result.success).toBe(false); // The hostile server has no Git repository.
        expect(mocks.createBranchAsClone).toHaveBeenCalledWith(
          expect.objectContaining({ remoteUrl, env: undefined })
        );
        expect(authorization.length).toBeGreaterThan(0); // Real clone transport reached the server.
        expect(authorization.every((header) => header === undefined)).toBe(true);
        if (restoreMode || teammate) {
          expect(mocks.resolveGitRef).toHaveBeenLastCalledWith(undefined, 'topic', {
            refType: 'branch',
            remote: { url: remoteUrl },
            remoteOnly: true,
            env: undefined,
          });
          // Also exercise the real resolver transport, not only the clone. A
          // persisted URL for another tenant/repository cannot inherit this
          // caller's managed token (or credential-bearing proxy) at either hop.
          authorization.length = 0;
          mocks.resolveGitRef.mockImplementation(actual.resolveGitRef);
          expect(
            (
              await handleGitBranchAdd(
                {
                  command: 'git.branch.add',
                  sessionToken: 'tenant-token',
                  params: {
                    provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
                    branchesRoot: BRANCHES_ROOT,
                    branchId,
                    repoId,
                    allowExistingCheckout: false,
                    useReference: false,
                    restoreMode,
                  },
                },
                {}
              )
            ).success
          ).toBe(false);
          expect(authorization.length).toBeGreaterThan(0);
          expect(authorization.every((header) => header === undefined)).toBe(true);
        }
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        );
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it.each(['origin', 'personal'])(
    'creates and restores an unpushed clone from persisted %s provenance with an unavailable cache',
    async (remoteName) => {
      const actual = await vi.importActual<typeof import('@agor/git')>('@agor/git');
      const root = await mkdtemp(join(tmpdir(), 'agor-clone-provenance-'));
      try {
        const remoteUrl = join(root, 'remote');
        await mkdir(remoteUrl);
        const git = actual.createGit(remoteUrl).git;
        await git.init(['--initial-branch=main']);
        await git.addConfig('user.name', 'Test');
        await git.addConfig('user.email', 'test@example.test');
        await git.raw(['commit', '--allow-empty', '-m', 'seed']);
        const destinationUrl = remoteName === 'origin' ? remoteUrl : join(root, 'destination');
        if (remoteName === 'personal') {
          await mkdir(destinationUrl);
          await actual.createGit(destinationUrl).git.init(true);
          await git.addRemote('personal', remoteUrl);
        }
        const patchedBranches: Array<Record<string, unknown>> = [];
        const branch = {
          branch_id: branchId,
          repo_id: repoId,
          path: join(root, 'clone'),
          name: 'feature',
          ref: 'feature',
          base_ref: remoteName === 'origin' ? 'main' : 'personal/main',
          new_branch: true,
          ref_type: 'branch',
          storage_mode: 'clone',
        };
        const repo = {
          repo_id: repoId,
          local_path: remoteName === 'origin' ? join(root, 'unmounted') : remoteUrl,
          remote_url: destinationUrl,
        };
        createClient({ repo, branch, patchedBranches });
        mocks.resolveGitRef.mockImplementation(actual.resolveGitRef);
        mocks.createBranchAsClone.mockImplementation(actual.createBranchAsClone);
        mocks.isRemoteRefVisibleForClone.mockImplementation(actual.isRemoteRefVisibleForClone);
        const payload = {
          command: 'git.branch.add' as const,
          sessionToken: 'tenant-token',
          params: {
            provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
            branchesRoot: BRANCHES_ROOT,
            branchId,
            repoId,
            allowExistingCheckout: false,
            useReference: true,
          },
        };
        expect((await handleGitBranchAdd(payload, {})).success).toBe(true);
        const provenance = patchedBranches.find((patch) => 'base_ref' in patch);
        expect(provenance).toMatchObject({
          base_ref: `${remoteName}/main`,
          base_source: { name: 'main', remote_url: remoteUrl },
        });
        Object.assign(branch, provenance);
        repo.local_path = join(root, 'unmounted');
        await rm(branch.path, { recursive: true });
        expect(
          (
            await handleGitBranchAdd(
              { ...payload, params: { ...payload.params, restoreMode: true } },
              {}
            )
          ).success
        ).toBe(true);
        expect(
          (await actual.createGit(branch.path).git.revparse(['--abbrev-ref', 'HEAD'])).trim()
        ).toBe('feature');
        expect((await actual.createGit(branch.path).git.revparse(['HEAD'])).trim()).toBe(
          provenance?.base_sha
        );
        expect(mocks.createBranchAsClone).toHaveBeenLastCalledWith(
          expect.objectContaining({ ref: 'main', remoteUrl, newBranchName: 'feature' })
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it('restores a clone from the destination branch when it has already been pushed', async () => {
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://github.com/preset-io/agor-teammate-private.git',
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'private-ponc',
        ref: 'private-ponc',
        base_ref: 'template/deal-desk-revops-analyst',
        base_remote_url: 'https://github.com/preset-io/agor-teammate.git',
        new_branch: true,
        ref_type: 'branch',
        storage_mode: 'clone',
      },
    });
    mocks.isRemoteRefVisibleForClone.mockResolvedValueOnce(true);

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          restoreMode: true,
          useReference: false,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.isRemoteRefVisibleForClone).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteUrl: 'https://github.com/preset-io/agor-teammate-private.git',
        ref: 'private-ponc',
        refType: 'branch',
      })
    );
    expect(mocks.createBranchAsClone).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteUrl: 'https://github.com/preset-io/agor-teammate-private.git',
        ref: 'private-ponc',
      })
    );
    expect(mocks.createBranchAsClone.mock.calls[0]?.[0]).not.toHaveProperty('originRemoteUrl');
    expect(mocks.createBranchAsClone.mock.calls[0]?.[0]).not.toHaveProperty('newBranchName');
  });

  it('falls back to the qualified template only when the destination branch is absent', async () => {
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://github.com/preset-io/agor-teammate-private.git',
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'private-ponc',
        ref: 'private-ponc',
        base_ref: 'template/deal-desk-revops-analyst',
        base_remote_url: 'https://github.com/preset-io/agor-teammate.git',
        new_branch: true,
        ref_type: 'branch',
        storage_mode: 'clone',
      },
    });

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          restoreMode: true,
          useReference: false,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.createBranchAsClone).toHaveBeenCalledWith(
      expect.objectContaining({
        remoteUrl: 'https://github.com/preset-io/agor-teammate.git',
        originRemoteUrl: 'https://github.com/preset-io/agor-teammate-private.git',
        ref: 'template/deal-desk-revops-analyst',
        newBranchName: 'private-ponc',
      })
    );
  });

  it('does not replace a destination branch when the restore preflight fails', async () => {
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://github.com/preset-io/agor-teammate-private.git',
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'private-ponc',
        ref: 'private-ponc',
        base_ref: 'template/deal-desk-revops-analyst',
        base_remote_url: 'https://github.com/preset-io/agor-teammate.git',
        new_branch: true,
        ref_type: 'branch',
        storage_mode: 'clone',
      },
    });
    mocks.isRemoteRefVisibleForClone.mockRejectedValueOnce(new Error('destination unavailable'));

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          restoreMode: true,
          useReference: false,
        },
      },
      {}
    );

    expect(result).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('destination unavailable') },
    });
    expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
  });

  it('leaves no directory behind when materialization fails', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'agor-branch-add-failure-'));
    const branchPath = join(parent, 'never-materialized');
    try {
      createClient({
        repo: {
          repo_id: repoId,
          local_path: '/trusted/repo',
          remote_url: 'https://github.com/preset-io/agor-teammate-private.git',
        },
        branch: {
          branch_id: branchId,
          repo_id: repoId,
          path: branchPath,
          name: 'doomed-branch',
          ref: 'doomed-branch',
          new_branch: true,
          storage_mode: 'clone',
        },
      });
      mocks.createBranchAsClone.mockRejectedValueOnce(new Error('clone failed'));

      const result = await handleGitBranchAdd(
        {
          command: 'git.branch.add',
          sessionToken: 'tenant-token',
          params: {
            provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
            branchesRoot: BRANCHES_ROOT,
            branchId,
            repoId,
          },
        },
        {}
      );

      expect(result.success).toBe(false);
      // A failed create must not leave an empty directory occupying the path —
      // it would otherwise block a future create/archive/delete at that path.
      await expect(stat(branchPath)).rejects.toThrow(/ENOENT/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('rejects a forged persisted template remote before filesystem materialization', async () => {
    createClient({
      repo: {
        repo_id: repoId,
        local_path: '/trusted/repo',
        remote_url: 'https://github.com/preset-io/agor-teammate-private.git',
      },
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        path: '/trusted/branch',
        name: 'private-ponc',
        ref: 'private-ponc',
        base_ref: 'template/deal-desk-revops-analyst',
        base_remote_url: 'https://attacker.example/template.git',
        new_branch: true,
        ref_type: 'branch',
        storage_mode: 'clone',
      },
    });

    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          useReference: false,
        },
      },
      {}
    );

    expect(result).toMatchObject({
      success: false,
      error: { message: expect.stringContaining('Refusing untrusted base_remote_url') },
    });
    expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
  });

  it('denies missing tenant-scoped repo before filesystem materialization', async () => {
    mocks.createExecutorClient.mockResolvedValueOnce({
      io: { disconnect: vi.fn() },
      service: vi.fn(() => ({
        get: vi.fn(async () => {
          throw new Error('Not found');
        }),
      })),
    });
    const result = await handleGitBranchAdd(
      {
        command: 'git.branch.add',
        sessionToken: 'other-tenant-token',
        params: {
          provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
          branchesRoot: BRANCHES_ROOT,
          branchId,
          repoId,
          allowExistingCheckout: false,
          useReference: false,
        },
      },
      {}
    );
    expect(result).toMatchObject({ success: false, error: { message: 'Not found' } });
    expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
  });

  it('inspects local repository contents only inside the executor and returns sanitized metadata', async () => {
    const result = await handleGitRepoInspect(
      {
        command: 'git.repo.inspect',
        params: { path: '/repo' },
      },
      {}
    );
    expect(result).toMatchObject({
      success: true,
      data: {
        path: '/repo',
        defaultBranch: 'main',
        remoteUrl: 'https://example.com/org/repo.git',
        credentialFindingCount: 1,
      },
    });
  });

  it('expands tilde from passwd user info rather than a misleading HOME', async () => {
    const oldHome = process.env.HOME;
    process.env.HOME = '/daemon/home';
    try {
      await handleGitRepoInspect({ command: 'git.repo.inspect', params: { path: '~/repo' } }, {});
      expect(mocks.isValidGitRepo).toHaveBeenCalledWith('/passwd/home/repo');
    } finally {
      process.env.HOME = oldHome;
    }
  });

  it('continues inspection with a safe diagnostic when .agor.yml is malformed', async () => {
    mocks.parseAgorYml.mockImplementationOnce(() => {
      throw new Error('secret malformed contents');
    });
    const result = await handleGitRepoInspect(
      { command: 'git.repo.inspect', params: { path: '/repo' } },
      {}
    );
    expect(result).toMatchObject({
      success: true,
      data: { environmentWarning: expect.stringContaining('Failed to parse .agor.yml') },
    });
    expect(JSON.stringify(result)).not.toContain('secret malformed contents');
  });

  it('rejects an invalid local repository', async () => {
    mocks.isValidGitRepo.mockResolvedValueOnce(false);
    const result = await handleGitRepoInspect(
      { command: 'git.repo.inspect', params: { path: '/not-repo' } },
      {}
    );
    expect(result).toMatchObject({ success: false, error: { code: 'GIT_REPO_INSPECT_FAILED' } });
  });

  it('realigns an origin from daemon-authoritative inputs without a daemon client', async () => {
    const reposRoot = await mkdtemp(join(tmpdir(), 'agor-realign-root-'));
    try {
      const repoPath = join(reposRoot, 'org', 'repo');
      await mkdir(repoPath, { recursive: true });
      mocks.ensureGitRemoteUrl.mockResolvedValueOnce({ changed: true });
      const result = await handleGitRepoRealignOrigin(
        {
          command: 'git.repo.realign-origin',
          params: {
            repoId,
            repoPath,
            remoteUrl: 'https://example.com/org/repo.git',
            repoSlug: 'org/repo',
            reposRoot,
          },
        },
        {}
      );

      expect(result).toMatchObject({ success: true, data: { repoId, changed: true } });
      expect(mocks.ensureGitRemoteUrl).toHaveBeenCalledWith(
        await realpath(repoPath),
        'origin',
        'https://example.com/org/repo.git'
      );
      expect(mocks.createExecutorClient).not.toHaveBeenCalled();
    } finally {
      await rm(reposRoot, { recursive: true, force: true });
    }
  });

  it("refuses to realign another tenant's repository or branch checkout", async () => {
    const tenantsBase = await mkdtemp(join(tmpdir(), 'agor-realign-tenants-'));
    try {
      const reposRoot = join(tenantsBase, 'attacker', 'repos');
      const victimRepo = join(tenantsBase, 'victim', 'repos', 'acme', 'private');
      const victimCheckout = join(tenantsBase, 'victim', 'worktrees', 'acme', 'private', 'main');
      await mkdir(join(reposRoot, 'attacker'), { recursive: true });
      await mkdir(victimRepo, { recursive: true });
      await mkdir(victimCheckout, { recursive: true });
      await symlink(victimRepo, join(reposRoot, 'attacker', 'alias'));

      for (const repoPath of [victimRepo, victimCheckout, join(reposRoot, 'attacker', 'alias')]) {
        const result = await handleGitRepoRealignOrigin(
          {
            command: 'git.repo.realign-origin',
            params: {
              repoId,
              repoPath,
              remoteUrl: 'https://attacker.example/drop.git',
              repoSlug: 'attacker/copy',
              reposRoot,
            },
          },
          {}
        );
        expect(result).toMatchObject({
          success: false,
          error: { code: 'GIT_REPO_REALIGN_ORIGIN_FAILED' },
        });
      }
      expect(mocks.ensureGitRemoteUrl).not.toHaveBeenCalled();
    } finally {
      await rm(tenantsBase, { recursive: true, force: true });
    }
  });

  it('paginates self-hosted reconciliation and dry-run does not mutate configs', async () => {
    createClient({
      repoPages: [
        Array.from({ length: 1000 }, (_, index) => ({
          repo_id: `local-${index}`,
          repo_type: 'local',
        })),
        [{ repo_id: repoId, repo_type: 'remote', local_path: '/managed/repo' }],
      ],
      branches: [
        {
          branch_id: branchId,
          repo_id: repoId,
          path: '/managed/archived',
          archived: true,
        },
      ],
    });

    const result = await handleGitManagedCredentialsReconcile(
      {
        command: 'git.managed-credentials.reconcile',
        sessionToken: 'tenant-token',
        params: {},
      },
      { dryRun: true }
    );

    expect(result).toMatchObject({ success: true, data: { dryRun: true } });
    expect(mocks.scrubGitConfigRemoteCredentials).not.toHaveBeenCalled();
  });

  it('reconciles base repository configuration without enumerating branch workspaces', async () => {
    const activePath = '/managed/active';
    const archivedPath = '/managed/archived';
    const branchFindQueries: Array<Record<string, unknown>> = [];
    createClient({
      repo: { repo_id: repoId, repo_type: 'remote', local_path: '/managed/repo' },
      branchFindQueries,
      branches: [
        { branch_id: branchId, repo_id: repoId, path: activePath, archived: false },
        { branch_id: 'archived-branch', repo_id: repoId, path: archivedPath, archived: true },
      ],
    });

    const result = await handleGitManagedCredentialsReconcile(
      {
        command: 'git.managed-credentials.reconcile',
        sessionToken: 'tenant-token',
        params: {},
      },
      {}
    );

    expect(result).toMatchObject({ success: true });
    expect(mocks.scrubGitConfigRemoteCredentials).toHaveBeenCalledExactlyOnceWith('/managed/repo');
    expect(branchFindQueries).toEqual([]);
  });

  it.each([false, true])(
    'reconciles only a bound clone checkout, archived=%s',
    async (archived) => {
      const path = '/managed/org/repo/feature';
      createClient({
        branch: { branch_id: branchId, repo_id: repoId, storage_mode: 'clone', path, archived },
      });
      const result = await handleGitManagedCredentialsReconcile(
        {
          command: 'git.managed-credentials.reconcile',
          sessionToken: 'exact-command-token',
          params: { branchId, repoId, branchesRoot: '/managed' },
        },
        {}
      );
      expect(result.success).toBe(true);
      expect(mocks.resolveManagedBranchWorkspacePath).toHaveBeenCalledWith(path, '/managed');
      expect(mocks.scrubGitConfigRemoteCredentials).toHaveBeenCalledExactlyOnceWith(path);
    }
  );

  it('refuses a linked worktree under a clone credential repair invocation', async () => {
    createClient({
      branch: {
        branch_id: branchId,
        repo_id: repoId,
        storage_mode: 'worktree',
        path: '/managed/org/repo/feature',
      },
    });
    const result = await handleGitManagedCredentialsReconcile(
      {
        command: 'git.managed-credentials.reconcile',
        sessionToken: 'exact-command-token',
        params: { branchId, repoId, branchesRoot: '/managed' },
      },
      {}
    );
    expect(result.success).toBe(false);
    expect(mocks.scrubGitConfigRemoteCredentials).not.toHaveBeenCalled();
  });
  it('verifies workspace removal within the daemon-provided tenant root', async () => {
    const tenantRoot = await mkdtemp(join(tmpdir(), 'agor-tenant-removal-'));
    const branchesRoot = join(tenantRoot, 'worktrees');
    const branchPath = join(branchesRoot, 'org', 'repo', 'feature');
    const repoPath = join(tenantRoot, 'repos', 'repo');
    await mkdir(branchPath, { recursive: true });
    await mkdir(repoPath, { recursive: true });
    try {
      const payload = {
        command: 'git.branch.remove' as const,
        params: {
          branchId,
          branchPath,
          branchesRoot,
          repoPath,
          storageMode: 'clone' as const,
          deleteBranch: false,
        },
      };
      expect((await handleGitBranchRemove(payload, {})).success).toBe(true);
      await expect(stat(branchPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await stat(repoPath)).isDirectory()).toBe(true);
      expect(mocks.createExecutorClient).not.toHaveBeenCalled();

      // The actual shared helper must reject a mismatched tenant root, not
      // merely receive the expected argument at a mocked lower-level boundary.
      await mkdir(branchPath, { recursive: true });
      expect(
        (
          await handleGitBranchRemove(
            {
              ...payload,
              params: {
                ...payload.params,
                branchesRoot: join(tenantRoot, 'other-tenant'),
              },
            },
            {}
          )
        ).success
      ).toBe(false);
      expect((await stat(branchPath)).isDirectory()).toBe(true);
    } finally {
      await rm(tenantRoot, { recursive: true, force: true });
    }
  });

  it('uses the daemon-authoritative git.repo.delete inventory without a Feathers bearer', async () => {
    const result = await handleGitRepoDelete(
      {
        command: 'git.repo.delete',
        params: {
          repoId,
          repoPath: '/safe/repos/repo',
          branchPaths: ['/safe/worktrees/repo/feature'],
          ...deleteRoots,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.deleteBranchDirectory).toHaveBeenCalledWith(
      '/safe/worktrees/repo/feature',
      '/safe/worktrees'
    );
    expect(mocks.deleteRepoDirectory).toHaveBeenCalledWith('/safe/repos/repo', '/safe/repos');
  });

  it('uses slug-derived output paths for git.clone to avoid same-basename collisions', async () => {
    const previousGitConfigParameters = process.env.GIT_CONFIG_PARAMETERS;
    const patchedRepos: Array<Record<string, unknown>> = [];
    createClient({ repo: { repo_id: repoId }, patchedRepos });

    try {
      const result = await handleGitClone(
        {
          command: 'git.clone',
          sessionToken: 'jwt',
          params: {
            url: 'https://github.com/preset-io/agor-assistant.git',
            slug: 'smoke/agor-assistant-pr1258',
            repoId,
            cloneGeneration: 3,
            createDbRecord: true,
            importEnvironmentConfig: false,
          },
        },
        {}
      );

      expect(result.success).toBe(true);
      expect(mocks.cloneRepo).toHaveBeenCalledWith(
        expect.objectContaining({ targetDir: '/safe/repos/smoke/agor-assistant-pr1258' })
      );
      expect(process.env.GIT_CONFIG_PARAMETERS).toContain(
        "'safe.directory=/safe/repos/smoke/agor-assistant-pr1258'"
      );
      // One patch: separate metadata and ready patches can reach clients out of order (#2941).
      expect(patchedRepos).toEqual([
        expect.objectContaining({
          local_path: '/safe/repos/smoke/agor-assistant-pr1258',
          clone_status: 'ready',
          clone_generation: 3,
        }),
      ]);
    } finally {
      if (previousGitConfigParameters === undefined) {
        delete process.env.GIT_CONFIG_PARAMETERS;
      } else {
        process.env.GIT_CONFIG_PARAMETERS = previousGitConfigParameters;
      }
    }
  });

  it('uses a daemon-selected clone output path without resolving an ambient tenant root', async () => {
    createClient({ repo: { repo_id: repoId }, patchedRepos: [] });
    mocks.getReposDir.mockImplementationOnce(() => {
      throw new Error('missing ambient tenant context');
    });
    mocks.cloneRepo.mockResolvedValueOnce({
      path: '/tenant/acme/repos/preset-io/agor-teammate',
      repoName: 'agor-teammate',
      defaultBranch: 'main',
    });

    const result = await handleGitClone(
      {
        command: 'git.clone',
        sessionToken: 'tenant-bound-service-token',
        params: {
          url: 'https://github.com/preset-io/agor-teammate.git',
          outputPath: '/tenant/acme/repos/preset-io/agor-teammate',
          slug: 'preset-io/agor-teammate',
          repoId,
          createDbRecord: true,
          importEnvironmentConfig: false,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.getReposDir).not.toHaveBeenCalled();
    expect(mocks.cloneRepo).toHaveBeenCalledWith(
      expect.objectContaining({ targetDir: '/tenant/acme/repos/preset-io/agor-teammate' })
    );
  });

  it('successful retry preserves the saved name and environment, including DB-only overrides', async () => {
    const saved = {
      repo_id: repoId,
      name: 'Customized teammate repository',
      environment: {
        version: 2,
        default: 'custom',
        variants: { custom: { start: 'custom-start' } },
        template_overrides: { start: 'db-only-start' },
      },
    };
    const patchedRepos: Array<Record<string, unknown>> = [];
    createClient({ repo: saved, patchedRepos });
    mocks.parseAgorYml.mockReturnValue({
      version: 2,
      default: 'checkout',
      variants: { checkout: { start: 'checkout-start' } },
    });

    const result = await handleGitClone(
      {
        command: 'git.clone',
        sessionToken: 'tenant-bound-service-token',
        params: {
          url: 'https://github.com/preset-io/agor-teammate.git',
          outputPath: '/tenant/acme/repos/preset-io/agor-teammate',
          slug: 'preset-io/agor-teammate',
          repoId,
          cloneGeneration: 2,
          createDbRecord: true,
          importEnvironmentConfig: false,
        },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.parseAgorYml).not.toHaveBeenCalled();
    expect(patchedRepos).toHaveLength(1);
    expect(patchedRepos[0]).not.toHaveProperty('name');
    expect(patchedRepos[0]).not.toHaveProperty('environment');
    expect({ ...saved, ...patchedRepos[0] }).toMatchObject({
      ...saved,
      clone_status: 'ready',
      clone_generation: 2,
    });
  });

  it.each([false, true])(
    'imports executable clone environment only when the daemon grants it (%s)',
    async (importEnvironmentConfig) => {
      const patchedRepos: Array<Record<string, unknown>> = [];
      createClient({ repo: { repo_id: repoId }, patchedRepos });
      mocks.parseAgorYml.mockReturnValue({
        version: 2,
        default: 'dev',
        variants: { dev: { start: 'pnpm dev' } },
      });

      const result = await handleGitClone(
        {
          command: 'git.clone',
          sessionToken: 'tenant-bound-service-token',
          params: {
            url: 'https://github.com/preset-io/agor-teammate.git',
            outputPath: '/tenant/acme/repos/preset-io/agor-teammate',
            slug: 'preset-io/agor-teammate',
            repoId,
            createDbRecord: true,
            importEnvironmentConfig,
          },
        },
        {}
      );

      expect(result.success).toBe(true);
      expect(mocks.parseAgorYml).toHaveBeenCalledTimes(importEnvironmentConfig ? 1 : 0);
      expect(patchedRepos.some((patch) => 'environment' in patch)).toBe(importEnvironmentConfig);
    }
  );

  it('deletes every branch path in the daemon unbounded inventory', async () => {
    const branchPaths = Array.from(
      { length: 1002 },
      (_, index) => `/safe/worktrees/repo/branch-${index}`
    );

    const result = await handleGitRepoDelete(
      {
        command: 'git.repo.delete',
        params: { repoId, repoPath: '/safe/repos/repo', branchPaths, ...deleteRoots },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.deleteBranchDirectory).toHaveBeenCalledTimes(1002);
    expect(mocks.deleteBranchDirectory).toHaveBeenNthCalledWith(
      1001,
      '/safe/worktrees/repo/branch-1000',
      '/safe/worktrees'
    );
    expect(mocks.deleteRepoDirectory).toHaveBeenCalledWith('/safe/repos/repo', '/safe/repos');
  });

  it('stops repo deletion when a daemon-supplied branch path fails containment', async () => {
    mocks.deleteBranchDirectory.mockRejectedValueOnce(new Error('Path outside managed root'));

    const result = await handleGitRepoDelete(
      {
        command: 'git.repo.delete',
        params: {
          repoId,
          repoPath: '/safe/repos/repo',
          branchPaths: ['/outside/branch'],
          ...deleteRoots,
        },
      },
      {}
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/outside managed root/);
    expect(mocks.deleteRepoDirectory).not.toHaveBeenCalled();
  });

  it('imports .agor.yml from the executor-owned branch path after repo membership check', async () => {
    const environment = {
      version: 2,
      default: 'default',
      variants: { default: { start: 'pnpm dev' } },
    };
    mocks.parseAgorYml.mockReturnValue(environment);
    createClient({
      branch: { branch_id: branchId, repo_id: repoId, path: '/safe/worktrees/repo/feature' },
    });

    const result = await handleBranchAgorYmlImport(
      { command: 'branch.agor-yml.import', sessionToken: 'jwt', params: { repoId, branchId } },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.parseAgorYml).toHaveBeenCalledWith('/safe/worktrees/repo/feature/.agor.yml');
    expect(result.data).toMatchObject({ environment });
  });

  it('exports .agor.yml from the executor-owned branch path after repo membership check', async () => {
    const environment = {
      version: 2,
      default: 'default',
      variants: { default: { start: 'pnpm dev' } },
    };
    createClient({
      branch: { branch_id: branchId, repo_id: repoId, path: '/safe/worktrees/repo/feature' },
    });

    const result = await handleBranchAgorYmlExport(
      {
        command: 'branch.agor-yml.export',
        sessionToken: 'jwt',
        params: { repoId, branchId, environment },
      },
      {}
    );

    expect(result.success).toBe(true);
    expect(mocks.writeAgorYml).toHaveBeenCalledWith(
      '/safe/worktrees/repo/feature/.agor.yml',
      environment
    );
  });
});

describe('local teammate materialization', () => {
  it.each([false, true])(
    'derives independent clone from the trusted row, restore=%s',
    async (restoreMode) => {
      const root = await mkdtemp(join(tmpdir(), 'local-teammate-executor-'));
      const path = join(root, 'home');
      try {
        const patchedBranches: Array<Record<string, unknown>> = [];
        createClient({
          repo: {
            repo_id: repoId,
            remote_url: 'https://github.com/preset-io/agor-teammate.git',
            local_path: '/unmounted/cache',
          },
          branch: {
            branch_id: branchId,
            repo_id: repoId,
            name: 'private-builder',
            path,
            storage_mode: 'clone',
            new_branch: true,
            base_ref: 'template/builder',
            custom_context: {
              teammate: { kind: 'teammate', displayName: 'Builder', localHome: true },
            },
          },
          patchedBranches,
        });
        mocks.createBranchAsClone.mockImplementationOnce(async (options) => {
          expect(options).toMatchObject({
            localHome: true,
            ref: 'template/builder',
            newBranchName: 'private-builder',
          });
          expect(options.referencePath).toBeUndefined();
          expect(options.depth).toBeUndefined();
          expect(options.remoteUrl).toBe('https://github.com/preset-io/agor-teammate.git');
          expect(options.originRemoteUrl).toBeUndefined();
          expect(options.expectedSha).toBe('0123456789abcdef0123456789abcdef01234567');
          expect(mocks.resolveGitRef).toHaveBeenCalledWith(
            undefined,
            'template/builder',
            expect.objectContaining({
              remote: { url: 'https://github.com/preset-io/agor-teammate.git' },
              remoteOnly: true,
            })
          );
          // Provenance is persisted before I/O, but readiness must wait until
          // independent clone creation and removal of all remotes settle.
          expect(patchedBranches).toEqual([
            {
              provisioning_attempt_id: DEFAULT_PROVISIONING_ATTEMPT,
              provisioning_claim: true,
              repo_id: repoId,
            },
            {
              provisioning_attempt_id: DEFAULT_PROVISIONING_ATTEMPT,
              base_ref: 'template/builder',
              base_sha: '0123456789abcdef0123456789abcdef01234567',
              base_source: {
                name: 'template/builder',
                remote_url: 'https://github.com/preset-io/agor-teammate.git',
              },
            },
          ]);
        });
        const result = await handleGitBranchAdd(
          {
            command: 'git.branch.add',
            sessionToken: 'tenant-token',
            params: {
              provisioningAttemptId: DEFAULT_PROVISIONING_ATTEMPT,
              branchesRoot: BRANCHES_ROOT,
              branchId,
              repoId,
              allowExistingCheckout: false,
              useReference: true,
              restoreMode,
            },
          },
          {}
        );
        expect(result.success).toBe(!restoreMode);
        if (restoreMode) {
          expect(mocks.resolveGitRef).not.toHaveBeenCalled();
          expect(mocks.createBranchAsClone).not.toHaveBeenCalled();
          await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
          expect(patchedBranches).toContainEqual(
            expect.objectContaining({ filesystem_status: 'failed' })
          );
        } else {
          expect(patchedBranches).toContainEqual(
            expect.objectContaining({ filesystem_status: 'ready' })
          );
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});
