import {
  BranchMaintenanceRepository,
  BranchRepository,
  BranchWorkspaceOperationRepository,
  branchArchiveReceipts,
  branches,
  createDatabase,
  type Database,
  eq,
  executeRaw,
  generateId,
  initializeDatabase,
  lockRowForUpdate,
  RepoRepository,
  rawRows,
  runWithTenantDatabaseScope,
  runWithTenantDatabaseTransaction,
  SessionRepository,
  select,
  sql,
  TaskRepository,
  UserApiKeysRepository,
  update,
} from '@agor/core/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedEnvironmentCommandBranch } from '../../../../packages/core/src/db/repositories/environment-commands.test-support';
import { archiveMcpFixture } from '../../test/branch-archive-fixture';

const url = process.env.AGOR_TEST_POSTGRES_URL;
describe.skipIf(!url || process.env.AGOR_DB_DIALECT !== 'postgresql')(
  'authenticated MCP archive RLS',
  () => {
    let db: Database;
    beforeAll(async () => {
      db = createDatabase({ dialect: 'postgresql', url: url! });
      await initializeDatabase(db);
    });
    afterAll(async () => {
      if (db) await (db as Database & { $client: { end(): Promise<void> } }).$client.end();
    });
    it('retains the terminal receipt after dismissal and identifies a replacement checkout', async () => {
      const tenant = `archive-receipt-${generateId()}`;
      const fixture = await archiveMcpFixture(db, true);
      try {
        const { branch, user, rawKey } = await runWithTenantDatabaseScope(
          db,
          tenant,
          async (scoped) => {
            const seeded = await seedEnvironmentCommandBranch(scoped);
            const { rawKey } = await new UserApiKeysRepository(scoped).create(
              seeded.user.user_id,
              'receipt'
            );
            return { ...seeded, rawKey };
          }
        );
        const branchId = branch.branch_id;
        const inventory = await fixture.call(
          rawKey,
          'agor_branches_get_archive_precondition',
          { branchId },
          true,
          tenant
        );
        expect(inventory.result?.isError, JSON.stringify(inventory)).not.toBe(true);
        const evidence = JSON.parse(inventory.result!.content[0]!.text);
        const precondition = {
          requestId: 'a'.repeat(32),
          preconditionSha256: evidence.precondition_sha256,
        };
        const operationId = await runWithTenantDatabaseScope(db, tenant, async (scoped) => {
          const maintenance = new BranchMaintenanceRepository(scoped);
          const workspace = new BranchWorkspaceOperationRepository(scoped);
          const repo = (await new RepoRepository(scoped).findById(branch.repo_id))!;
          const { claim } = await maintenance.claim(branchId, 'cleanup', user.user_id, undefined, {
            precondition,
            operation: {
              action: 'archive',
              filesystem_action: 'deleted',
              status: 'accepted',
              requested_by: user.user_id,
              requested_at: new Date().toISOString(),
              deadline_at: new Date(Date.now() + 600_000).toISOString(),
            },
            snapshot: {
              repo_id: branch.repo_id,
              path: branch.path,
              repo_path: repo.local_path!,
              storage_mode: branch.storage_mode,
            },
          });
          await workspace.archiveMetadata(claim);
          const execution = await maintenance.beginExecution(claim);
          await maintenance.claimExecution(claim, execution, (tx) =>
            workspace.validateLaunch(tx, claim)
          );
          await workspace.finish(claim, execution, 'succeeded');
          await workspace.dismissNotification(branchId, claim.operation_id, async () => {});
          expect(
            (await new BranchRepository(scoped).findById(branchId))?.workspace_operation
          ).toBeUndefined();
          return claim.operation_id;
        });
        const readReceipt = async () => {
          const result = await fixture.call(
            rawKey,
            'agor_branches_get_archive_receipt',
            { branchId, ...precondition },
            true,
            tenant
          );
          expect(result.result?.isError, JSON.stringify(result)).not.toBe(true);
          return JSON.parse(result.result!.content[0]!.text);
        };
        const receipt = await readReceipt();
        expect(receipt).toMatchObject({
          operation_id: operationId,
          outcome: 'succeeded',
          filesystem_status: 'deleted',
          current_filesystem_status: 'deleted',
          checkout_incarnation: evidence.checkout_incarnation,
          current_checkout_incarnation: evidence.checkout_incarnation,
        });
        await runWithTenantDatabaseScope(db, tenant, async (scoped) => {
          const filter = eq(branches.branch_id, branchId);
          const former = (await select(scoped).from(branches).where(filter).one())!;
          await update(scoped, branches)
            .set({
              archived: false,
              filesystem_status: 'ready',
              data: { ...former.data, provisioning_attempt_id: generateId() },
            })
            .where(filter)
            .run();
        });
        const later = await readReceipt();
        expect(later).toMatchObject({
          operation_id: operationId,
          outcome: 'succeeded',
          filesystem_status: 'deleted',
          finished_at: receipt.finished_at,
          checkout_incarnation: receipt.checkout_incarnation,
          current_filesystem_status: 'ready',
          current_archived: false,
        });
        expect(later.current_checkout_incarnation).not.toBe(receipt.current_checkout_incarnation);
      } finally {
        await fixture.close();
      }
    });

    it('denies foreign inventory and archive, including a stolen fingerprint', async () => {
      const tenantA = `archive-a-${generateId()}`;
      const tenantB = `archive-b-${generateId()}`;
      async function seed(tenant: string) {
        return runWithTenantDatabaseScope(db, tenant, async (scoped) => {
          const data = await seedEnvironmentCommandBranch(scoped);
          const { rawKey } = await new UserApiKeysRepository(scoped).create(
            data.user.user_id,
            'archive fixture'
          );
          return { ...data, rawKey };
        });
      }
      const owner = await seed(tenantA);
      const other = await seed(tenantB);
      const fixture = await archiveMcpFixture(db, true);
      try {
        const inventoryTool = 'agor_branches_get_archive_precondition';
        const branchArgs = { branchId: owner.branch.branch_id };
        const inventory = await fixture.call(
          owner.rawKey,
          inventoryTool,
          branchArgs,
          true,
          tenantA
        );
        expect(inventory.result?.isError, JSON.stringify(inventory)).not.toBe(true);
        const evidence = JSON.parse(inventory.result!.content[0]!.text);
        expect(evidence).toMatchObject({
          branch_id: owner.branch.branch_id,
          sessions: [],
          tasks: [],
        });
        const foreignInventory = await fixture.call(
          other.rawKey,
          inventoryTool,
          branchArgs,
          true,
          tenantB
        );
        expect(foreignInventory.result?.isError, JSON.stringify(foreignInventory)).toBe(true);
        expect(JSON.parse(foreignInventory.result!.content[0]!.text)).toMatchObject({
          error: expect.stringMatching(/Branch.*not found/i),
        });
        const foreignChecked = await fixture.call(
          other.rawKey,
          'agor_branches_archive',
          {
            ...branchArgs,
            filesystemAction: 'deleted',
            archivePrecondition: {
              preconditionSha256: evidence.precondition_sha256,
              requestId: '22222222856546b0ae26a456ac381a10',
            },
          },
          true,
          tenantB
        );
        expect(foreignChecked.result?.isError, JSON.stringify(foreignChecked)).toBe(true);
        expect(JSON.parse(foreignChecked.result!.content[0]!.text)).toMatchObject({
          error: expect.stringMatching(/Branch.*not found/i),
        });
        for (const filesystemAction of [undefined, 'preserved', 'cleaned', 'deleted']) {
          const response = await fixture.call(
            other.rawKey,
            'agor_branches_archive',
            {
              branchId: owner.branch.branch_id,
              ...(filesystemAction ? { filesystemAction } : {}),
            },
            true,
            tenantB
          );
          expect(response.status).toBe(200);
          expect(response.result?.isError).toBe(true);
          expect(JSON.parse(response.result!.content[0]!.text)).toMatchObject({
            error: expect.stringMatching(/Branch.*not found/i),
            tool: 'agor_branches_archive',
          });
          await runWithTenantDatabaseScope(db, tenantA, async (scoped) => {
            // Public Branch projections intentionally hide the private claim.
            const row = await select(scoped)
              .from(branches)
              .where(eq(branches.branch_id, owner.branch.branch_id))
              .one();
            expect(row).toBeDefined();
            expect(row!.data.workspace_operation).toBeUndefined();
            expect(row!.data.maintenance).toBeUndefined();
          });
        }
        const mismatchedKey = await fixture.call(
          owner.rawKey,
          'agor_branches_archive',
          { branchId: owner.branch.branch_id },
          false,
          tenantB
        );
        expect(mismatchedKey.status).toBe(401);
        await runWithTenantDatabaseScope(db, tenantA, async (scoped) => {
          expect(await new BranchRepository(scoped).findById(owner.branch.branch_id)).toMatchObject(
            { archived: false, filesystem_status: 'ready' }
          );
        });
        const accepted = await fixture.call(
          owner.rawKey,
          'agor_branches_archive',
          { branchId: owner.branch.branch_id, filesystemAction: 'preserved' },
          true,
          tenantA
        );
        expect(accepted.result?.isError, JSON.stringify(accepted)).not.toBe(true);
        expect(accepted.error).toBeUndefined();
        await runWithTenantDatabaseScope(db, tenantA, async (scoped) => {
          expect(await new BranchRepository(scoped).findById(owner.branch.branch_id)).toMatchObject(
            {
              archived: true,
              filesystem_status: 'ready',
              workspace_operation: { status: 'succeeded' },
            }
          );
        });
        await runWithTenantDatabaseScope(db, tenantB, async (scoped) => {
          expect(await new BranchRepository(scoped).findById(other.branch.branch_id)).toMatchObject(
            { archived: false, filesystem_status: 'ready' }
          );
        });
      } finally {
        await fixture.close();
      }
    });

    it('serializes checked archive behind managed task admission on the same exact branch', async () => {
      const tenant = `archive-race-${generateId()}`;
      const { branch, user, session, rawKey } = await runWithTenantDatabaseScope(
        db,
        tenant,
        async (scoped) => {
          const { branch, user } = await seedEnvironmentCommandBranch(scoped);
          const session = await new SessionRepository(scoped).create({
            branch_id: branch.branch_id,
            agentic_tool: 'codex',
            created_by: user.user_id,
          });
          const { rawKey } = await new UserApiKeysRepository(scoped).create(
            user.user_id,
            'archive race'
          );
          return { branch, user, session, rawKey };
        }
      );
      const fixture = await archiveMcpFixture(db, true);
      try {
        const branchArgs = { branchId: branch.branch_id };
        const inventory = await fixture.call(
          rawKey,
          'agor_branches_get_archive_precondition',
          branchArgs,
          true,
          tenant
        );
        expect(inventory.result?.isError, JSON.stringify(inventory)).not.toBe(true);
        const evidence = JSON.parse(inventory.result!.content[0]!.text);
        let archive: ReturnType<typeof fixture.call> | undefined;
        await runWithTenantDatabaseTransaction(db, tenant, async (tx) => {
          await lockRowForUpdate(tx, db, branches, eq(branches.branch_id, branch.branch_id));
          archive = fixture.call(
            rawKey,
            'agor_branches_archive',
            {
              ...branchArgs,
              filesystemAction: 'deleted',
              archivePrecondition: {
                preconditionSha256: evidence.precondition_sha256,
                requestId: '33333333856546b0ae26a456ac381a10',
              },
            },
            true,
            tenant
          );
          await vi.waitFor(
            async () => {
              const [observation] = rawRows(
                await executeRaw(
                  tx,
                  sql`
              SELECT EXISTS (
                SELECT 1 FROM pg_stat_activity
                WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
              ) AS blocked
            `
                )
              );
              expect(observation?.blocked).toBe(true);
            },
            { timeout: 2500 }
          );
          await new TaskRepository(tx).create({
            session_id: session.session_id,
            created_by: user.user_id,
            status: 'completed',
          });
        });
        const refused = await archive;
        expect(refused?.result?.isError, JSON.stringify(refused)).not.toBe(true);
        expect(JSON.parse(refused!.result!.content[0]!.text)).toEqual({
          success: false,
          archive_rejection: {
            request_id: '33333333856546b0ae26a456ac381a10',
            precondition_sha256: evidence.precondition_sha256,
            reason: 'precondition_changed',
          },
        });
        const ledger = await fixture.call(
          rawKey,
          'agor_branches_get_archive_receipt',
          {
            ...branchArgs,
            requestId: '33333333856546b0ae26a456ac381a10',
            preconditionSha256: evidence.precondition_sha256,
          },
          true,
          tenant
        );
        expect(ledger.result?.isError, JSON.stringify(ledger)).not.toBe(true);
        expect(JSON.parse(ledger.result!.content[0]!.text)).toMatchObject({
          contract_version: 2,
          branch_id: branch.branch_id,
          outcome: 'rejected',
          request_id: '33333333856546b0ae26a456ac381a10',
          rejection_reason: 'precondition_changed',
        });
        const foreignTenant = `archive-foreign-${generateId()}`;
        const foreignKey = await runWithTenantDatabaseScope(db, foreignTenant, async (scoped) => {
          const { user: outsider } = await seedEnvironmentCommandBranch(scoped);
          return (await new UserApiKeysRepository(scoped).create(outsider.user_id, 'foreign'))
            .rawKey;
        });
        const foreign = await fixture.call(
          foreignKey,
          'agor_branches_get_archive_receipt',
          {
            ...branchArgs,
            requestId: '33333333856546b0ae26a456ac381a10',
            preconditionSha256: evidence.precondition_sha256,
          },
          true,
          foreignTenant
        );
        expect(foreign.result?.isError, JSON.stringify(foreign)).toBe(true);
        expect(JSON.stringify(foreign)).not.toContain(evidence.precondition_sha256);
        await runWithTenantDatabaseScope(db, foreignTenant, async (scoped) => {
          expect(
            await select(scoped)
              .from(branchArchiveReceipts)
              .where(eq(branchArchiveReceipts.branch_id, branch.branch_id))
              .all()
          ).toEqual([]);
        });
        const currentInventory = await fixture.call(
          rawKey,
          'agor_branches_get_archive_precondition',
          branchArgs,
          true,
          tenant
        );
        expect(currentInventory.result?.isError, JSON.stringify(currentInventory)).not.toBe(true);
        const freshDigest = JSON.parse(
          currentInventory.result!.content[0]!.text
        ).precondition_sha256;
        const competing = await runWithTenantDatabaseScope(
          db,
          tenant,
          async (scoped) =>
            (
              await new BranchMaintenanceRepository(scoped).claim(
                branch.branch_id,
                'workspace_write',
                user.user_id
              )
            ).claim
        );
        const newRequestId = '44444444856546b0ae26a456ac381a10';
        const competingArgs = {
          ...branchArgs,
          filesystemAction: 'deleted',
          archivePrecondition: { requestId: newRequestId, preconditionSha256: freshDigest },
        };
        const conflict = await fixture.call(
          rawKey,
          'agor_branches_archive',
          competingArgs,
          true,
          tenant
        );
        expect(conflict.result?.isError, JSON.stringify(conflict)).not.toBe(true);
        expect(JSON.parse(conflict.result!.content[0]!.text)).toEqual({
          success: false,
          archive_rejection: {
            request_id: newRequestId,
            precondition_sha256: freshDigest,
            reason: 'competing_maintenance',
            conflicting_operation_id: competing.operation_id,
            conflicting_generation: competing.generation,
          },
        });
        await runWithTenantDatabaseScope(db, tenant, async (scoped) =>
          new BranchMaintenanceRepository(scoped).release(competing)
        );
        const conflictReplay = await fixture.call(
          rawKey,
          'agor_branches_get_archive_receipt',
          {
            ...branchArgs,
            requestId: newRequestId,
            preconditionSha256: freshDigest,
          },
          true,
          tenant
        );
        expect(conflictReplay.result?.isError, JSON.stringify(conflictReplay)).not.toBe(true);
        expect(JSON.parse(conflictReplay.result!.content[0]!.text)).toMatchObject({
          contract_version: 2,
          outcome: 'rejected',
          rejection_reason: 'competing_maintenance',
          conflicting_operation_id: competing.operation_id,
          conflicting_generation: competing.generation,
        });
        await runWithTenantDatabaseScope(db, tenant, async (scoped) => {
          const row = await select(scoped)
            .from(branches)
            .where(eq(branches.branch_id, branch.branch_id))
            .one();
          expect(row).toMatchObject({ archived: false, filesystem_status: 'ready' });
          expect(row!.data.workspace_operation).toBeUndefined();
          expect(row!.data.maintenance).toBeUndefined();
        });
      } finally {
        await fixture.close();
      }
    });
  }
);
