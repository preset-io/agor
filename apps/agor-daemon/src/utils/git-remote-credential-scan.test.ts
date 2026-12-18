import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBranchPath } from '@agor/core/config';
import {
  BranchMaintenanceRepository,
  BranchRepository,
  BranchWorkspaceOperationRepository,
  branches as branchRows,
  eq,
  generateId,
  runWithTenantContext,
  select,
  update,
} from '@agor/core/db';
import { type BranchID, MANAGED_GIT_CREDENTIAL_RECONCILE } from '@agor/core/types';
import { scrubGitConfigRemoteCredentials } from '@agor/git';
import { expect, vi } from 'vitest';
import { seedEnvironmentCommandBranch } from '../../../../packages/core/src/db/repositories/environment-commands.test-support';
import { ownedDbTest as test } from '../../../../packages/core/src/db/test-helpers';
import { reconcileManagedCloneGitCredentials } from './git-remote-credential-scan.js';
import { requestExecutor } from './spawn-executor.js';

vi.mock('./spawn-executor.js', () => ({
  getDaemonUrl: () => 'http://daemon.test',
  requestExecutor: vi.fn(),
}));
vi.mock('../services/session-token-service.js', () => ({
  issueExecutorCommandToken: vi.fn(async (_app, command: string) => command),
}));

const tenantId = 'credential-repair-fixture';
const command = MANAGED_GIT_CREDENTIAL_RECONCILE;

for (const [scenario, claimed, code, expected] of [
  ['expired before claim', false, 'GIT_MANAGED_CREDENTIALS_RECONCILE_FAILED', undefined],
  [
    'claim committed before lost reply',
    true,
    'GIT_MANAGED_CREDENTIALS_RECONCILE_FAILED',
    `${command}:claimed`,
  ],
  ['unrelated worker failure', false, 'EXECUTOR_RESULT_LOST', command],
  [
    'stale reply for a different command',
    false,
    'GIT_MANAGED_CREDENTIALS_RECONCILE_FAILED',
    'branch.files.read',
  ],
  [
    'stale reply for an absent invocation',
    false,
    'GIT_MANAGED_CREDENTIALS_RECONCILE_FAILED',
    undefined,
  ],
] as const) {
  test(`startup credential release is exact after ${scenario}`, async ({ db }) =>
    runWithTenantContext(tenantId, async () => {
      const { branch: linked, user } = await seedEnvironmentCommandBranch(db);
      const branches = new BranchRepository(db);
      const maintenance = new BranchMaintenanceRepository(db);
      const clone = await branches.create({
        branch_id: generateId() as BranchID,
        branch_unique_id: linked.branch_unique_id + 1,
        name: 'credential-release-clone',
        ref: linked.ref,
        repo_id: linked.repo_id,
        created_by: user.user_id,
        path: getBranchPath('credential-repair/fixture', 'release', tenantId),
        storage_mode: 'clone',
        filesystem_status: 'ready',
      });
      const unrelated = await maintenance.reserveWorkspaceMaterialization(
        clone.branch_id,
        clone.path,
        'branch.files.browse'
      );
      const filter = eq(branchRows.branch_id, clone.branch_id);
      const read = async () => (await select(db).from(branchRows).where(filter).one())!;
      let invocation!: string;
      const executor = vi
        .mocked(requestExecutor)
        .mockReset()
        .mockImplementationOnce(async (payload) => {
          invocation = String(payload.sessionToken).slice(command.length + 1);
          if (claimed)
            await maintenance.claimCloneCredentialRepair(clone.branch_id, invocation, clone.path);
          if (
            scenario === 'stale reply for a different command' ||
            scenario === 'stale reply for an absent invocation'
          ) {
            const row = await read();
            const materializations = { ...row.data.workspace_materializations };
            if (expected === undefined) delete materializations[invocation];
            else materializations[invocation] = expected;
            await update(db, branchRows)
              .set({ data: { ...row.data, workspace_materializations: materializations } })
              .where(filter)
              .run();
          }
          return {
            success: false,
            error: { code, message: scenario, details: { credentialClaimed: false } },
          };
        });
      await reconcileManagedCloneGitCredentials(
        {} as Parameters<typeof reconcileManagedCloneGitCredentials>[0],
        db,
        tenantId
      );
      expect(executor).toHaveBeenCalledOnce();
      expect((await read()).data.workspace_materializations).toEqual({
        [unrelated]: 'branch.files.browse',
        ...(expected === undefined ? {} : { [invocation]: expected }),
      });
      await maintenance.finishWorkspaceMaterialization(
        clone.branch_id,
        unrelated,
        'branch.files.browse'
      );
      if (expected === undefined) {
        const admitted = await maintenance.claim(clone.branch_id, 'cleanup', user.user_id);
        expect(admitted.acquired).toBe(true);
        await maintenance.release(admitted.claim);
      } else {
        await expect(maintenance.claim(clone.branch_id, 'cleanup', user.user_id)).rejects.toThrow(
          /materialization/i
        );
      }
    }));
}

test('startup scrubs retained clone credentials after settled restore and archive-clean', async ({
  db,
}) => {
  const home = await mkdtemp(join(tmpdir(), 'agor-clone-credential-'));
  vi.stubEnv('AGOR_DATA_HOME', home);
  try {
    await runWithTenantContext(tenantId, async () => {
      const { branch: linked, user } = await seedEnvironmentCommandBranch(db);
      const branches = new BranchRepository(db);
      const maintenance = new BranchMaintenanceRepository(db);
      const workspace = new BranchWorkspaceOperationRepository(db);
      const clone = await branches.create({
        branch_id: generateId() as BranchID,
        branch_unique_id: linked.branch_unique_id + 1,
        name: 'restored-clone',
        ref: linked.ref,
        repo_id: linked.repo_id,
        created_by: user.user_id,
        path: getBranchPath('credential-repair/fixture', 'restored-clone', tenantId),
        storage_mode: 'clone',
        archived: true,
        filesystem_status: 'cleaned',
      });
      const attempt = generateId();
      expect(
        (
          await branches.claimForProvisioning(clone.branch_id, attempt, {
            restore: true,
            archived: true,
          })
        ).claimed
      ).toBe(true);
      await branches.claimProvisioningWriter(clone.branch_id, attempt, clone.repo_id);
      await expect(
        maintenance.reserveWorkspaceMaterialization(clone.branch_id, clone.path, command)
      ).rejects.toThrow(/provisioning/i);
      await branches.markProvisioningFailedIfCreating(clone.branch_id, 'fixture watchdog', attempt);
      await expect(
        maintenance.reserveWorkspaceMaterialization(clone.branch_id, clone.path, command)
      ).rejects.toThrow('credential repair cannot start');
      expect(
        (
          await branches.acknowledgeProvisioningAttempt(
            clone.branch_id,
            {
              filesystem_status: 'ready',
            },
            attempt
          )
        ).applied
      ).toBe(true);

      const config = join(clone.path, '.git', 'config');
      const secret = 'synthetic-test-credential';
      await mkdir(join(clone.path, '.git'), { recursive: true });
      await writeFile(
        config,
        `[remote "origin"]\n\turl = https://${secret}@example.test/repo.git\n`
      );

      const { claim } = await maintenance.claim(clone.branch_id, 'cleanup', user.user_id);
      await workspace.prepare(
        claim,
        {
          operation_id: claim.operation_id,
          action: 'archive',
          filesystem_action: 'cleaned',
          status: 'accepted',
          requested_by: user.user_id,
          requested_at: new Date().toISOString(),
          deadline_at: new Date(Date.now() + 60_000).toISOString(),
        },
        {
          repo_id: clone.repo_id,
          path: clone.path,
          repo_path: '/tmp/environment-test',
          storage_mode: 'clone',
        }
      );
      await workspace.archiveMetadata(claim);
      const executionId = await maintenance.beginExecution(claim);
      await maintenance.claimExecution(claim, executionId);
      await workspace.finish(claim, executionId, 'succeeded');
      expect(await branches.findById(clone.branch_id)).toMatchObject({
        archived: true,
        filesystem_status: 'cleaned',
        provisioning_operation: 'restore',
      });

      const executor = vi
        .mocked(requestExecutor)
        .mockReset()
        .mockImplementationOnce(async (payload) => {
          expect(payload.params).toMatchObject({
            branchId: clone.branch_id,
            repoId: clone.repo_id,
          });
          const invocation = String(payload.sessionToken).slice(command.length + 1);
          await maintenance.claimCloneCredentialRepair(clone.branch_id, invocation, clone.path);
          const { findings } = await scrubGitConfigRemoteCredentials(clone.path);
          expect(findings).toHaveLength(1);
          return { success: true, data: { credentialClaimed: true } };
        });
      await reconcileManagedCloneGitCredentials(
        {} as Parameters<typeof reconcileManagedCloneGitCredentials>[0],
        db,
        tenantId
      );
      expect(executor).toHaveBeenCalledOnce();
      const updated = await readFile(config, 'utf8');
      expect(updated).toContain('https://example.test/repo.git');
      expect(updated).not.toContain(secret);
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

for (const archiveFirst of [false, true]) {
  test(`scopes startup clone repair and excludes maintenance in both orders, archive first=${archiveFirst}`, async ({
    db,
  }) =>
    runWithTenantContext(tenantId, async () => {
      const { branch: linked, user } = await seedEnvironmentCommandBranch(db);
      const branches = new BranchRepository(db);
      const clone = await branches.create({
        branch_id: generateId() as BranchID,
        branch_unique_id: linked.branch_unique_id + 1,
        name: 'credential-repair-clone',
        ref: linked.ref,
        repo_id: linked.repo_id,
        created_by: user.user_id,
        path: getBranchPath('credential-repair/fixture', 'clone', tenantId),
        storage_mode: 'clone',
        archived: true,
        filesystem_status: 'preserved',
      });
      const maintenance = new BranchMaintenanceRepository(db);
      const app = {} as Parameters<typeof reconcileManagedCloneGitCredentials>[0];
      const executor = vi.mocked(requestExecutor).mockReset();
      if (archiveFirst) {
        const { acquired } = await maintenance.claim(clone.branch_id, 'cleanup', user.user_id);
        expect(acquired).toBe(true);
        await reconcileManagedCloneGitCredentials(app, db, tenantId);
        expect(executor).not.toHaveBeenCalled();
        return;
      }
      executor.mockImplementationOnce(async (payload) => {
        expect(payload.command).toBe(command);
        expect(payload.params).toMatchObject({ branchId: clone.branch_id, repoId: clone.repo_id });
        const invocation = String(payload.sessionToken).slice(command.length + 1);
        await maintenance.claimCloneCredentialRepair(clone.branch_id, invocation, clone.path);
        await expect(
          maintenance.claimCloneCredentialRepair(clone.branch_id, invocation, clone.path)
        ).rejects.toThrow('no longer exact');
        const proof = await maintenance.getArchivePrecondition(
          clone.branch_id,
          user.user_id,
          async () => {}
        );
        await expect(
          maintenance.claim(clone.branch_id, 'cleanup', user.user_id, undefined, {
            precondition: {
              preconditionSha256: proof.precondition_sha256,
              requestId: generateId().replaceAll('-', ''),
            },
            operation: {
              action: 'archive',
              filesystem_action: 'deleted',
              status: 'accepted',
              requested_by: user.user_id,
              requested_at: new Date().toISOString(),
              deadline_at: new Date(Date.now() + 60_000).toISOString(),
            },
            snapshot: {
              repo_id: clone.repo_id,
              path: clone.path,
              repo_path: '/tmp/base',
              storage_mode: 'clone',
            },
          })
        ).rejects.toThrow(/materialization/i);
        return { success: true, data: { credentialClaimed: true } };
      });
      await reconcileManagedCloneGitCredentials(app, db, tenantId);
      expect(executor).toHaveBeenCalledOnce();
      const next = await maintenance.reserveWorkspaceMaterialization(
        clone.branch_id,
        clone.path,
        command
      );
      expect(next).toBeTruthy();
    }));
}
