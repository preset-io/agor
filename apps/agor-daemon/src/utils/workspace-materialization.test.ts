import {
  BranchMaintenanceRepository,
  BranchRepository,
  bindRepositoryToTenantUnitOfWork,
  createTenantScopedDatabaseProxy,
  generateId,
  RepoRepository,
  runWithTenantContext,
} from '@agor/core/db';
import { expect, vi } from 'vitest';
import { seedEnvironmentCommandBranch } from '../../../../packages/core/src/db/repositories/environment-commands.test-support';
import { ownedDbTest as test } from '../../../../packages/core/src/db/test-helpers';
import { recordExecutorLaunchRefusal } from './executor-launch-refusal.js';
import { requestExecutor } from './spawn-executor.js';
import { requestWorkspaceMaterialization } from './workspace-materialization.js';

vi.mock('./spawn-executor.js', () => ({ requestExecutor: vi.fn() }));

for (const command of [
  'branch.knowledge.write',
  'branch.artifact.land',
  'branch.upload.materialize',
] as const) {
  test(`${command} and checked archive exclude each other before dispatch`, async ({ db }) =>
    runWithTenantContext('materialization-fixture', async () => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      const guarded = createTenantScopedDatabaseProxy(db);
      const maintenance = new BranchMaintenanceRepository(db);
      const writer = bindRepositoryToTenantUnitOfWork(
        guarded,
        new BranchMaintenanceRepository(guarded)
      );
      const repo = await new RepoRepository(db).findById(branch.repo_id);
      const claimArchive = async () => {
        const evidence = await maintenance.getArchivePrecondition(
          branch.branch_id,
          user.user_id,
          async () => {}
        );
        return maintenance.claim(branch.branch_id, 'cleanup', user.user_id, undefined, {
          precondition: {
            preconditionSha256: evidence.precondition_sha256,
            requestId: generateId().replaceAll('-', ''),
          },
          operation: {
            action: 'archive',
            filesystem_action: 'deleted',
            status: 'accepted',
            requested_by: user.user_id,
            requested_at: new Date().toISOString(),
            deadline_at: new Date(Date.now() + 60000).toISOString(),
          },
          snapshot: {
            repo_id: branch.repo_id,
            path: branch.path,
            repo_path: repo!.local_path!,
            storage_mode: branch.storage_mode,
          },
        });
      };
      const params = { branchId: branch.branch_id };
      const executor = vi.mocked(requestExecutor);
      executor.mockReset();
      for (const code of ['EXECUTOR_LAUNCH_REFUSED', 'EXECUTOR_CWD_MISSING']) {
        executor.mockResolvedValueOnce(
          recordExecutorLaunchRefusal({ success: false, error: { code, message: code } })
        );
        await expect(
          requestWorkspaceMaterialization(writer, branch, { command, params }, {})
        ).resolves.toMatchObject({ error: { code } });
      }
      executor.mockImplementationOnce(async () => {
        await expect(claimArchive()).rejects.toThrow(/materialization/i);
        expect(
          (await new BranchRepository(db).findById(branch.branch_id))?.workspace_operation
        ).toBeUndefined();
        return { success: true };
      });
      await expect(
        requestWorkspaceMaterialization(writer, branch, { command, params }, {})
      ).resolves.toMatchObject({ success: true });
      expect((await claimArchive()).acquired).toBe(true);
      await expect(
        requestWorkspaceMaterialization(writer, branch, { command, params }, {})
      ).rejects.toThrow(/maintenance/i);
      expect(executor).toHaveBeenCalledTimes(3);
    }));
}

test('an executor-reported lookalike refusal leaves its workspace reservation intact', async ({
  db,
}) =>
  runWithTenantContext('materialization-fixture', async () => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const maintenance = new BranchMaintenanceRepository(db);
    const command = 'branch.knowledge.write';
    const refuse = {
      success: false,
      error: { code: 'EXECUTOR_CWD_MISSING', message: 'lookalike' },
    };
    vi.mocked(requestExecutor).mockReset().mockResolvedValueOnce(refuse);
    const before = await maintenance.getArchivePrecondition(
      branch.branch_id,
      user.user_id,
      async () => {}
    );
    await expect(
      requestWorkspaceMaterialization(
        maintenance,
        branch,
        { command, params: { branchId: branch.branch_id } },
        {}
      )
    ).resolves.toEqual(refuse);
    const after = await maintenance.getArchivePrecondition(
      branch.branch_id,
      user.user_id,
      async () => {}
    );
    expect(after.precondition_sha256).not.toBe(before.precondition_sha256);
  }));
