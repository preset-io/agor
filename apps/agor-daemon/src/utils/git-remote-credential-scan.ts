import { setTimeout as delay } from 'node:timers/promises';
import {
  BranchMaintenanceRepository,
  BranchRepository,
  RepoRepository,
  runWithTenantDatabaseScope,
  type TenantScopeAwareDatabase,
} from '@agor/core/db';
import { MANAGED_GIT_CREDENTIAL_RECONCILE } from '@agor/core/types';
import type { Application } from '../declarations.js';
import { issueExecutorCommandToken } from '../services/session-token-service.js';
import { isExecutorLaunchRefusal } from './executor-launch-refusal.js';
import { managedBranchesRoot } from './managed-branch-path.js';
import { getDaemonUrl, requestExecutor } from './spawn-executor.js';
import { withFreshTenantWrite } from './tenant-db-scope.js';

/**
 * Best-effort startup repair for credential-bearing git remote URLs.
 *
 * This repairs persisted repo.remote_url rows for all registered repos, because
 * those values are Agor-owned metadata. Filesystem .git/config scrubbing runs
 * only against remote repos managed by Agor and their branches; it deliberately
 * skips `repo_type: local` entries because those may point at an operator's
 * pre-existing repository outside `~/.agor`, and mutating those configs during
 * daemon boot would be surprising. Local repos still get opportunistically
 * scrubbed at Agor git-operation boundaries and can be repaired explicitly via
 * `agor local scrub-git-remotes --write`.
 */
export async function scrubManagedGitRemoteCredentials(
  db: TenantScopeAwareDatabase
): Promise<void> {
  const repoRepo = new RepoRepository(db);
  try {
    const dbScrub = await repoRepo.scrubRemoteUrls();
    if (dbScrub.changed > 0) {
      console.warn(
        `🔒 SECURITY: scrubbed credential-bearing URL userinfo from ${dbScrub.changed} persisted repo remote URL entr${
          dbScrub.changed === 1 ? 'y' : 'ies'
        }. Rotate any token(s) that may have been exposed.`
      );
    }
  } catch (error) {
    console.warn(
      `[git-remote-scrub] Failed to scrub persisted repo remote URLs: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/** Run scoped clone credential repair without holding a database unit across an executor call. */
export async function reconcileManagedCloneGitCredentials(
  app: Application,
  db: TenantScopeAwareDatabase,
  tenantId: string
): Promise<void> {
  const candidates = await runWithTenantDatabaseScope(db, tenantId, async (scoped) => {
    const repos = await new RepoRepository(scoped).findAll();
    const branches = new BranchRepository(scoped);
    const clones = [];
    for (const repo of repos) {
      if (repo.repo_type !== 'remote') continue;
      for (const branch of await branches.findAllByRepoId(repo.repo_id)) {
        if (
          branch.storage_mode === 'clone' &&
          ['ready', 'preserved', 'cleaned'].includes(branch.filesystem_status ?? '')
        )
          clones.push(branch);
      }
    }
    return clones;
  });
  const command = MANAGED_GIT_CREDENTIAL_RECONCILE;
  const maintenance = new BranchMaintenanceRepository(db);
  const write = <T>(work: () => Promise<T>) => withFreshTenantWrite(db, tenantId, work);
  let remaining = candidates;
  for (let pass = 0; pass < 3 && remaining.length > 0; pass++) {
    if (pass > 0) await delay(pass * 500);
    const deferred = [];
    for (const branch of remaining) {
      let branchesRoot: string;
      try {
        branchesRoot = managedBranchesRoot(branch.path, tenantId);
      } catch {
        console.warn('[git-remote-scrub] Ignored a clone outside its managed branch storage');
        continue;
      }
      let invocation: string;
      try {
        invocation = await write(() =>
          maintenance.reserveWorkspaceMaterialization(branch.branch_id, branch.path, command)
        );
      } catch {
        deferred.push(branch);
        continue;
      }
      const finish = (credentialClaimed: boolean) =>
        write(() =>
          maintenance.finishWorkspaceMaterialization(branch.branch_id, invocation, command, {
            credentialClaimed,
          })
        );
      let sessionToken: string;
      try {
        sessionToken = await write(() =>
          issueExecutorCommandToken(
            app,
            `${command}:${invocation}`,
            branch.primary_owner_user_id ?? branch.created_by,
            branch.branch_id
          )
        );
      } catch (error) {
        await finish(false);
        throw error;
      }
      const result = await requestExecutor(
        {
          command,
          daemonUrl: getDaemonUrl(),
          sessionToken,
          params: {
            branchId: branch.branch_id,
            repoId: branch.repo_id,
            branchesRoot,
          },
        },
        { logPrefix: '[startup.git-clone-credential-reconcile]' }
      );
      const resultDetails = (result.success ? result.data : result.error?.details) as
        | { credentialClaimed?: boolean }
        | undefined;
      const credentialFailure =
        !result.success && result.error?.code === 'GIT_MANAGED_CREDENTIALS_RECONCILE_FAILED';
      if (isExecutorLaunchRefusal(result)) {
        await finish(false);
        deferred.push(branch);
      } else if (
        resultDetails?.credentialClaimed === true &&
        (result.success || credentialFailure)
      ) {
        await finish(true);
      } else {
        const released =
          credentialFailure &&
          resultDetails?.credentialClaimed === false &&
          (await write(() =>
            maintenance.releaseUnclaimedCloneCredentialRepair(branch.branch_id, invocation)
          ));
        if (!released)
          console.warn(
            '[git-remote-scrub] Clone credential repair remains fenced pending terminal evidence'
          );
      }
    }
    remaining = deferred;
  }
  if (remaining.length > 0)
    console.warn(
      `[git-remote-scrub] Deferred credential repair for ${remaining.length} managed clones`
    );
}
