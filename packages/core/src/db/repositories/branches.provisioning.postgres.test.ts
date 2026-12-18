import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateId } from '../../lib/ids';
import type { BranchID, TenantID, UserID } from '../../types';
import { createDatabase, type Database } from '../client';
import { executeRaw, lockRowForUpdate, rawRows, select, update } from '../database-wrapper';
import { initializeDatabase } from '../migrate';
import { branches } from '../schema';
import {
  createTenantScopedDatabaseProxy,
  runWithTenantDatabaseScope,
  runWithTenantDatabaseTransaction,
} from '../tenant-scope';
import { BranchMaintenanceRepository } from './branch-maintenance';
import { BranchWorkspaceOverlapError } from './branch-path-overlap';
import { BranchRepository } from './branches';
import { EnvironmentCommandRepository } from './environment-commands';
import { seedEnvironmentCommandBranch } from './environment-commands.test-support';
import { RepoRepository } from './repos';
import { UserPrimaryTeammateRepository } from './user-primary-teammate';
import { UsersRepository } from './users';

const url = process.env.AGOR_TEST_POSTGRES_URL;
describe.skipIf(!url || process.env.AGOR_DB_DIALECT !== 'postgresql')(
  'provisioning across database connections under RLS',
  () => {
    let first: Database;
    let second: Database;
    beforeAll(async () => {
      first = createDatabase({ dialect: 'postgresql', url: url! });
      second = createDatabase({ dialect: 'postgresql', url: url! });
      await initializeDatabase(first);
      const result = await executeRaw(
        first,
        sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      );
      expect(
        (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows)[0]
      ).toMatchObject({ rolsuper: false, rolbypassrls: false });
    }, 60_000);
    afterAll(async () => {
      for (const db of [first, second])
        await (db as Database & { $client: { end: () => Promise<void> } }).$client.end();
    });
    it('records creation provenance only inside the owning tenant and active generation', async () => {
      const one = createTenantScopedDatabaseProxy(first, { requireScope: true });
      const two = createTenantScopedDatabaseProxy(second, { requireScope: true });
      const a = `source-a-${generateId()}` as TenantID;
      const b = `source-b-${generateId()}` as TenantID;
      const provenance = { base_ref: 'refs/heads/main', base_sha: 'a'.repeat(40) };
      const branch = await runWithTenantDatabaseScope(one, a, async () => {
        const owner = await new UsersRepository(one).create({
          email: 'source@example.test',
          role: 'member',
        });
        const repo = await new RepoRepository(one).create({
          name: 'Source',
          slug: 'fixture/source',
          repo_type: 'local',
          local_path: '/fixture/source',
          default_branch: 'main',
        });
        return new BranchRepository(one).create({
          repo_id: repo.repo_id,
          created_by: owner.user_id,
          name: 'Source',
          ref: 'feature',
          path: '/fixture/feature',
          branch_unique_id: 1,
          filesystem_status: 'creating',
          provisioning_operation: 'create',
          provisioning_attempt_id: 'current',
        });
      });
      await runWithTenantDatabaseScope(two, b, async () => {
        await expect(
          new BranchRepository(two).recordProvisioningProvenance(
            branch.branch_id,
            provenance,
            'current'
          )
        ).rejects.toThrow();
      });
      await runWithTenantDatabaseScope(two, a, async () => {
        const rows = new BranchRepository(two);
        await expect(
          rows.recordProvisioningProvenance(branch.branch_id, provenance, 'stale')
        ).rejects.toThrow('not admitted');
        await expect(rows.update(branch.branch_id, provenance)).rejects.toThrow(
          'materialization inputs'
        );
        expect(
          await rows.recordProvisioningProvenance(branch.branch_id, provenance, 'current')
        ).toMatchObject({ ...provenance, filesystem_status: 'creating' });
        await rows.claimProvisioningWriter(branch.branch_id, 'current', branch.repo_id);
        expect(
          (
            await rows.acknowledgeProvisioningAttempt(
              branch.branch_id,
              { filesystem_status: 'ready' },
              'current'
            )
          ).applied
        ).toBe(true);
        await expect(
          rows.recordProvisioningProvenance(branch.branch_id, provenance, 'current')
        ).rejects.toThrow('not admitted');
      });
    });
    it('observes an unresolved environment writer committed while restore waits on the branch lock', async () => {
      const tenant = `restore-environment-${generateId()}` as TenantID;
      const { branch, user } = await runWithTenantDatabaseScope(first, tenant, (scoped) =>
        seedEnvironmentCommandBranch(scoped)
      );
      const branchId = branch.branch_id;
      const userId = user.user_id;
      const filter = eq(branches.branch_id, branchId);
      const start = { branch_id: branchId, action: 'start' as const, attempt_id: generateId() };
      const stop = { branch_id: branchId, action: 'stop' as const, attempt_id: generateId() };
      await runWithTenantDatabaseScope(first, tenant, async (scoped) => {
        const commands = new EnvironmentCommandRepository(scoped);
        await commands.admit({ branch, userId, action: start.action, attemptId: start.attempt_id });
        await commands.report({ ...start, kind: 'claim' });
      });

      let competing!: Promise<PromiseSettledResult<unknown>[]>;
      let resolvePeerPid!: (pid: number) => void;
      let rejectPeerPid!: (error: unknown) => void;
      const blocked = new Promise<number>((resolve, reject) => {
        resolvePeerPid = resolve;
        rejectPeerPid = reject;
      });
      const before = await runWithTenantDatabaseTransaction(first, tenant, async (tx) => {
        await lockRowForUpdate(tx, first, branches, filter);
        const current = (await select(tx).from(branches).where(filter).one())!;
        const environment = current.data.environment_instance!;
        await update(tx, branches)
          .set({
            data: {
              ...current.data,
              environment_instance: {
                ...environment,
                command_attempt: {
                  ...environment.command_attempt!,
                  result_deadline: '2000-01-01T00:00:00.000Z',
                },
              },
            },
          })
          .where(filter)
          .run();
        const commands = new EnvironmentCommandRepository(tx);
        await commands.admit({ branch, userId, action: stop.action, attemptId: stop.attempt_id });
        await commands.report({ ...stop, kind: 'claim' });
        await commands.report({
          ...stop,
          kind: 'result',
          outcome: 'succeeded',
          message: 'Stop complete',
        });
        const rows = new BranchRepository(tx);
        await rows.update(branchId, { archived: true });
        const held = await rows.findById(branchId);
        expect(held?.environment_instance).toMatchObject({
          status: 'stopped',
          unverified_command_writers: [{ id: start.attempt_id }],
        });

        const operation = runWithTenantDatabaseTransaction(second, tenant, async (peer) => {
          const [backend] = rawRows(await executeRaw(peer, sql`SELECT pg_backend_pid() AS pid`));
          resolvePeerPid(Number(backend.pid));
          return new BranchRepository(peer).claimForProvisioning(branchId, 'replacement', {
            restore: true,
            archived: true,
          });
        });
        void operation.catch(rejectPeerPid);
        competing = Promise.allSettled([operation]);
        const peerPid = await blocked;
        await vi.waitFor(
          async () => {
            const [row] = rawRows(
              await executeRaw(tx, sql`SELECT pg_blocking_pids(${peerPid}) AS blockers`)
            );
            expect(row.blockers).toHaveLength(1);
          },
          { timeout: 5000, interval: 10 }
        );
        return held;
      });

      expect(await competing).toEqual([
        expect.objectContaining({
          status: 'fulfilled',
          value: expect.objectContaining({ claimed: false, branch: before }),
        }),
      ]);
      await runWithTenantDatabaseScope(first, tenant, async (scoped) => {
        const rows = new BranchRepository(scoped);
        expect(await rows.findById(branchId)).toEqual(before);
        await new EnvironmentCommandRepository(scoped).report(
          { ...start, kind: 'containment' },
          { expectedRequester: userId }
        );
        await expect(
          rows.claimForProvisioning(branchId, 'replacement', { restore: true, archived: true })
        ).resolves.toMatchObject({
          claimed: true,
          branch: { archived: false, provisioning_attempt_id: 'replacement' },
        });
      });
    });
    it.each(['failed', 'cleaned'] as const)(
      'admits only one %s recovery, fences stale outcomes and denies a foreign tenant',
      async (status) => {
        const a = `provision-a-${generateId()}` as TenantID;
        const b = `provision-b-${generateId()}` as TenantID;
        const one = createTenantScopedDatabaseProxy(first, { requireScope: true });
        const two = createTenantScopedDatabaseProxy(second, { requireScope: true });
        const branch = await runWithTenantDatabaseScope(one, a, async () => {
          const user = await new UsersRepository(one).create({
            email: 'owner@example.test',
            role: 'member',
          });
          const repo = await new RepoRepository(one).create({
            name: 'Fictional repo',
            slug: 'fictional/repo',
            repo_type: 'local',
            local_path: '/fictional/repo',
            default_branch: 'main',
          });
          const rows = new BranchRepository(one);
          const row = await rows.create({
            branch_id: generateId() as BranchID,
            repo_id: repo.repo_id,
            created_by: user.user_id,
            name: 'Fictional branch',
            ref: 'main',
            path: '/fictional/branch',
            branch_unique_id: 1,
            filesystem_status: status === 'failed' ? 'creating' : status,
            archived: false,
            archived_at: new Date().toISOString(),
            archived_by: user.user_id,
            provisioning_attempt_id: 'old',
            provisioning_operation: 'restore',
          });
          if (status === 'failed')
            await rows.markProvisioningFailedIfCreating(
              row.branch_id,
              'Fixture never launched',
              'old'
            );
          return row;
        });
        const claims = await Promise.all(
          [one, two].map((db, i) =>
            runWithTenantDatabaseScope(db, a, () =>
              new BranchRepository(db).claimForProvisioning(branch.branch_id, `new-${i}`, {
                restore: true,
              })
            )
          )
        );
        expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
        expect(claims.find((claim) => claim.claimed)!.branch.archived_at).toBeUndefined();
        expect(claims.find((claim) => claim.claimed)!.branch.archived_by).toBeUndefined();
        const attempt = claims.find((claim) => claim.claimed)!.branch.provisioning_attempt_id;
        expect(claims.every((claim) => claim.branch.provisioning_operation === 'restore')).toBe(
          true
        );
        const stale = await runWithTenantDatabaseScope(two, a, () =>
          new BranchRepository(two).acknowledgeProvisioningAttempt(
            branch.branch_id,
            { filesystem_status: 'ready' },
            'old'
          )
        );
        expect(stale.applied).toBe(false);
        await runWithTenantDatabaseScope(two, b, async () => {
          expect(await new BranchRepository(two).findById(branch.branch_id)).toBeNull();
          await expect(
            new BranchRepository(two).claimForProvisioning(branch.branch_id, 'foreign', {
              restore: true,
            })
          ).rejects.toThrow();
          await expect(
            new BranchRepository(two).recordProvisioningProvenance(
              branch.branch_id,
              { base_ref: 'refs/heads/main', base_sha: 'a'.repeat(40) },
              attempt!
            )
          ).rejects.toThrow();
          await expect(
            new BranchRepository(two).acknowledgeProvisioningAttempt(
              branch.branch_id,
              { filesystem_status: 'ready' },
              attempt
            )
          ).rejects.toThrow();
        });
        await runWithTenantDatabaseScope(one, a, () =>
          new BranchRepository(one).claimProvisioningWriter(
            branch.branch_id,
            attempt!,
            branch.repo_id
          )
        );
        await runWithTenantDatabaseScope(two, a, async () => {
          const rows = new BranchRepository(two);
          await expect(
            rows.markProvisioningFailedIfCreating(branch.branch_id, 'Watchdog', attempt)
          ).resolves.toMatchObject({ changed: true });
          await expect(
            rows.claimForProvisioning(branch.branch_id, 'replacement', { restore: true })
          ).resolves.toMatchObject({ claimed: false });
        });
        const outcomes = await Promise.all(
          [one, two].map((db, i) =>
            runWithTenantDatabaseScope(db, a, () =>
              new BranchRepository(db).acknowledgeProvisioningAttempt(
                branch.branch_id,
                { filesystem_status: i === 0 ? 'ready' : 'failed' },
                attempt
              )
            )
          )
        );
        expect(outcomes.filter((outcome) => outcome.applied)).toHaveLength(1);
        const winner = outcomes.find((outcome) => outcome.applied)!.branch.filesystem_status;
        expect(outcomes.every((outcome) => outcome.branch.filesystem_status === winner)).toBe(true);
        await runWithTenantDatabaseScope(one, a, async () => {
          const users = new UserPrimaryTeammateRepository(one);
          await users.setPrimaryTeammate(branch.created_by as UserID, branch.branch_id, {
            source: 'explicit',
          });
          await expect(
            new BranchMaintenanceRepository(one).claim(branch.branch_id, 'cleanup')
          ).rejects.toThrow('Primary teammate is protected');
          await users.clearPrimaryTeammate(branch.created_by as UserID);
          const maintenance = new BranchMaintenanceRepository(one);
          const { claim } = await maintenance.claim(branch.branch_id, 'cleanup');
          await maintenance.release(claim);
        });
      }
    );
    it('admits only one of two concurrent nested workspace creates', async () => {
      const one = createTenantScopedDatabaseProxy(first, { requireScope: true });
      const two = createTenantScopedDatabaseProxy(second, { requireScope: true });
      const tenant = `paths-${generateId()}` as TenantID;
      const { owner, repo } = await runWithTenantDatabaseScope(one, tenant, async () => ({
        owner: await new UsersRepository(one).create({
          email: 'paths@example.test',
          role: 'member',
        }),
        repo: await new RepoRepository(one).create({
          name: 'Paths',
          slug: 'fixture/paths',
          repo_type: 'local',
          local_path: '/fixture/paths',
          default_branch: 'main',
        }),
      }));
      const create = (db: Database, name: string, uniqueId: number) =>
        runWithTenantDatabaseScope(db, tenant, () =>
          new BranchRepository(db).create({
            repo_id: repo.repo_id,
            created_by: owner.user_id,
            name,
            ref: name,
            path: `/fixture/worktrees/fixture/paths/${name}`,
            branch_unique_id: uniqueId,
          })
        );
      const results = await Promise.allSettled([
        create(one, 'parent', 1),
        create(two, 'parent/child', 2),
      ]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      expect(
        (results.find(({ status }) => status === 'rejected') as PromiseRejectedResult).reason
      ).toBeInstanceOf(BranchWorkspaceOverlapError);
    });
  }
);
