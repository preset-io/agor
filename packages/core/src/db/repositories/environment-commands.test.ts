import { afterEach, describe, expect, vi } from 'vitest';
import { generateId } from '../../lib/ids';
import {
  ENVIRONMENT_COMMAND_BUDGET as BUDGET,
  EXECUTOR_LAUNCH_REFUSED_MESSAGE,
  environmentStartConfirmation,
  hasUnverifiedEnvironmentWriter,
  type UserID,
} from '../../types';
import { runWithTenantDatabaseScope } from '../tenant-scope';
import { dbTest, ownedDbTest } from '../test-helpers';
import { BranchMaintenanceRepository } from './branch-maintenance';
import { BranchRepository } from './branches';
import { EnvironmentCommandRepository } from './environment-commands';
import { seedEnvironmentCommandBranch } from './environment-commands.test-support';
import { EnvironmentHealthRepository } from './environment-health';

afterEach(() => vi.useRealTimers());
describe('shared environment command admission and transitions', () => {
  dbTest('allows a 90-second cold start without lengthening command execution', async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    vi.useFakeTimers({ toFake: ['Date'] });
    const commands = new EnvironmentCommandRepository(db);
    const attemptId = generateId();
    const admittedAt = Date.now();
    const admitted = await commands.admit({
      branch,
      action: 'start',
      attemptId,
      userId: user.user_id,
    });
    expect(Date.parse(admitted.command_attempt!.claim_deadline) - admittedAt).toBe(180_000);
    vi.setSystemTime(admittedAt + 90_000);
    expect(await commands.expire(branch.branch_id)).toBe(false);
    const claimed = await commands.report({
      branch_id: branch.branch_id,
      attempt_id: attemptId,
      action: 'start',
      kind: 'claim',
    });
    expect(Date.parse(claimed.command_attempt!.command_deadline) - Date.now()).toBe(300_000);
  });
  dbTest(
    'serializes competing admissions/claims, fences stale reports, and ignores duplicate results',
    async ({ db }) => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      const a = new EnvironmentCommandRepository(db);
      const b = new EnvironmentCommandRepository(db);
      const attemptId = generateId();
      const inputs = { branch, action: 'start' as const, userId: user.user_id, attemptId };
      const admitted = await Promise.allSettled([
        a.admit(inputs),
        b.admit({ ...inputs, attemptId: generateId() }),
      ]);
      expect(admitted.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const live = (await new BranchRepository(db).findById(branch.branch_id))!
        .environment_instance!;
      const scope = {
        branch_id: branch.branch_id,
        attempt_id: live.command_attempt!.id,
        action: 'start' as const,
      };
      const claims = await Promise.allSettled([
        a.report({ ...scope, kind: 'claim' }),
        b.report({ ...scope, kind: 'claim' }),
      ]);
      expect(
        claims.filter((r) => r.status === 'fulfilled'),
        claims.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok')).join('; ')
      ).toHaveLength(1);
      await expect(
        a.report({
          ...scope,
          attempt_id: generateId(),
          kind: 'result',
          outcome: 'succeeded',
          message: 'stale',
        })
      ).rejects.toThrow('Stale');
      await a.report({ ...scope, kind: 'output', sequence: 2, output: 'latest', truncated: true });
      await b.report({ ...scope, kind: 'output', sequence: 1, output: 'stale', truncated: false });
      const finished = await b.report({
        ...scope,
        kind: 'result',
        outcome: 'succeeded',
        message: 'Done',
      });
      expect(finished).toMatchObject({
        status: 'running',
        command_attempt: { output: 'latest', output_truncated: true },
        last_health_check: { status: 'unknown' },
      });
      expect(
        await a.report({ ...scope, kind: 'result', outcome: 'failed', message: 'late duplicate' })
      ).toEqual(finished);
    }
  );

  dbTest(
    'preserves failed/unknown diagnostics; retries Stop; enforces exact, non-sticky Start consent',
    async ({ db }) => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      const commands = new EnvironmentCommandRepository(db);
      const startId = generateId();
      await commands.admit({ branch, action: 'start', attemptId: startId, userId: user.user_id });
      await commands.report({
        branch_id: branch.branch_id,
        action: 'start',
        attempt_id: startId,
        kind: 'claim',
      });
      await commands.report({
        branch_id: branch.branch_id,
        action: 'start',
        attempt_id: startId,
        kind: 'result',
        outcome: 'failed',
        message: 'partial provider failure',
        output: 'provider created resource before failure',
      });
      await expect(
        commands.admit({ branch, action: 'start', attemptId: generateId(), userId: user.user_id })
      ).rejects.toThrow('cleanup is unconfirmed');
      const stopId = generateId();
      await commands.admit({ branch, action: 'stop', attemptId: stopId, userId: user.user_id });
      await commands.dispatchFailed(branch.branch_id, stopId);
      await expect(
        commands.admit({
          branch,
          action: 'start',
          attemptId: generateId(),
          userId: user.user_id,
          confirmationOf: startId,
        })
      ).rejects.toThrow('cleanup is unconfirmed');
      const confirmed = await commands.admit({
        branch,
        action: 'start',
        attemptId: generateId(),
        userId: user.user_id,
        confirmationOf: stopId,
      });
      expect(confirmed.command_attempt?.confirmation_of).toBe(stopId);
      expect(confirmed.command_history).toHaveLength(2);
      expect(confirmed.command_history?.[0].attempt.output).toContain('provider created');
      expect(environmentStartConfirmation(confirmed)).toBeUndefined();
      await expect(
        commands.admit({ branch, action: 'stop', attemptId: generateId(), userId: user.user_id })
      ).rejects.toThrow('still active');
    }
  );

  dbTest('fails a refused unclaimed attempt but never releases a claimed one', async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const commands = new EnvironmentCommandRepository(db);
    const refusedId = generateId();
    await commands.admit({ branch, action: 'start', attemptId: refusedId, userId: user.user_id });
    await commands.dispatchFailed(branch.branch_id, refusedId, 'launch_refused');
    const refused = (await new BranchRepository(db).findById(branch.branch_id))!
      .environment_instance!;
    expect(refused.last_command).toMatchObject({
      attempt_id: refusedId,
      status: 'failed',
      message: EXECUTOR_LAUNCH_REFUSED_MESSAGE,
    });
    expect(refused.command_attempt).toMatchObject({ finished_at: expect.any(String) });
    expect(refused.command_attempt?.claimed_at).toBeUndefined();

    const claimedId = generateId();
    await commands.admit({ branch, action: 'stop', attemptId: claimedId, userId: user.user_id });
    await commands.report({
      branch_id: branch.branch_id,
      attempt_id: claimedId,
      action: 'stop',
      kind: 'claim',
    });
    await commands.dispatchFailed(branch.branch_id, claimedId, 'launch_refused');
    const claimed = (await new BranchRepository(db).findById(branch.branch_id))!
      .environment_instance!;
    expect(claimed.command_attempt).toMatchObject({ id: claimedId });
    expect(claimed.command_attempt?.finished_at).toBeUndefined();
  });

  ownedDbTest(
    'checked archive holds an expired Start across successful Stops until exact containment',
    async ({ db }) => {
      await runWithTenantDatabaseScope(db, 'default', async (scoped) => {
        const { branch, user } = await seedEnvironmentCommandBranch(scoped);
        vi.useFakeTimers({ toFake: ['Date'] });
        const commands = new EnvironmentCommandRepository(scoped);
        const maintenance = new BranchMaintenanceRepository(scoped);
        const userId = user.user_id;
        const branchId = branch.branch_id;
        const start = { branch_id: branchId, action: 'start' as const, attempt_id: generateId() };
        const admitted = await commands.admit({
          branch,
          action: start.action,
          attemptId: start.attempt_id,
          userId,
        });
        await commands.report({ ...start, kind: 'claim' });
        vi.setSystemTime(Date.parse(admitted.command_attempt!.result_deadline) + 1);

        const finallyStopped = async () => {
          const stop = { branch_id: branchId, action: 'stop' as const, attempt_id: generateId() };
          await commands.admit({ branch, action: stop.action, attemptId: stop.attempt_id, userId });
          await commands.report({ ...stop, kind: 'claim' });
          return commands.report({
            ...stop,
            kind: 'result',
            outcome: 'succeeded',
            message: 'Stop exited zero',
          });
        };
        // Admission expires the Start under the same lock that admits its successor.
        for (let i = 0; i < BUDGET.history; i += 1) await finallyStopped();
        const stopped = await finallyStopped();
        expect(stopped.status).toBe('stopped');
        expect(stopped.command_history?.map((item) => item.attempt.id)).not.toContain(
          start.attempt_id
        );
        expect(stopped.unverified_command_writers).toMatchObject([{ id: start.attempt_id }]);

        const claimArchive = async () => {
          const evidence = await maintenance.getArchivePrecondition(
            branchId,
            userId,
            async () => {}
          );
          return maintenance.claim(branchId, 'cleanup', userId, undefined, {
            precondition: {
              preconditionSha256: evidence.precondition_sha256,
              requestId: generateId(),
            },
            operation: {
              action: 'archive',
              filesystem_action: 'deleted',
              status: 'accepted',
              requested_by: userId,
              requested_at: new Date().toISOString(),
              deadline_at: new Date(Date.now() + 60_000).toISOString(),
            },
            snapshot: {
              repo_id: branch.repo_id,
              path: branch.path,
              repo_path: '/tmp/environment-test',
              storage_mode: branch.storage_mode,
            },
          });
        };
        await expect(claimArchive()).rejects.toThrow('environment command outcome is unknown');
        await expect(
          commands.report(
            { ...start, kind: 'result', outcome: 'succeeded', message: 'Late result' },
            { expectedRequester: userId }
          )
        ).rejects.toThrow('Stale');
        await expect(
          commands.report(
            { ...start, kind: 'containment' },
            { expectedRequester: generateId() as UserID }
          )
        ).rejects.toThrow('Stale');
        await expect(
          commands.report(
            { ...start, action: 'stop', kind: 'containment' },
            { expectedRequester: userId }
          )
        ).rejects.toThrow('Stale');
        const contained = await commands.report(
          { ...start, kind: 'containment' },
          { expectedRequester: userId }
        );
        expect(hasUnverifiedEnvironmentWriter(contained)).toBe(false);
        expect(contained.last_command).toEqual(stopped.last_command);
        await expect(claimArchive()).resolves.toMatchObject({ acquired: true });
      });
    }
  );

  for (const order of [
    'containment first',
    'result first',
    'without containment',
    'definite non-launch',
  ] as const) {
    ownedDbTest(`shell result preserves exact writer evidence with ${order}`, async ({ db }) => {
      await runWithTenantDatabaseScope(db, 'default', async (scoped) => {
        const { branch, user } = await seedEnvironmentCommandBranch(scoped);
        const commands = new EnvironmentCommandRepository(scoped);
        const maintenance = new BranchMaintenanceRepository(scoped);
        const userId = user.user_id;
        const branchId = branch.branch_id;
        const start = { branch_id: branchId, action: 'start' as const, attempt_id: generateId() };
        const actor = { expectedRequester: userId };
        await commands.admit({ branch, action: start.action, attemptId: start.attempt_id, userId });
        await commands.report({ ...start, kind: 'claim' }, actor);
        const contain = () => commands.report({ ...start, kind: 'containment' }, actor);
        if (order === 'containment first') await contain();
        const outcome = order === 'definite non-launch' ? 'failed' : 'unknown';
        const reported = await commands.report(
          {
            ...start,
            kind: 'result',
            outcome,
            message:
              outcome === 'failed' ? 'Start command could not start' : 'Invalid lifecycle result',
          },
          actor
        );
        expect(hasUnverifiedEnvironmentWriter(reported)).toBe(
          order !== 'containment first' && outcome === 'unknown'
        );
        if (order === 'result first') await contain();
        const stop = { branch_id: branchId, action: 'stop' as const, attempt_id: generateId() };
        await commands.admit({ branch, action: stop.action, attemptId: stop.attempt_id, userId });
        await commands.report({ ...stop, kind: 'claim' }, actor);
        const stopped = await commands.report(
          {
            ...stop,
            kind: 'result',
            outcome: 'succeeded',
            message: 'Stop exited zero',
          },
          actor
        );
        expect(stopped.command_history?.at(-1)?.result?.status).toBe(outcome);
        expect(hasUnverifiedEnvironmentWriter(stopped)).toBe(order === 'without containment');
        const archive = maintenance.claim(branchId, 'cleanup', userId);
        if (order === 'without containment') {
          await expect(archive).rejects.toThrow('environment command outcome is unknown');
        } else {
          await expect(archive).resolves.toMatchObject({ acquired: true });
        }
      });
    });
  }

  dbTest(
    'independently expires lost claim/result and never lets late claims run',
    async ({ db }) => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      vi.useFakeTimers({ toFake: ['Date'] });
      const commands = new EnvironmentCommandRepository(db);
      const first = generateId();
      await commands.admit({ branch, action: 'start', attemptId: first, userId: user.user_id });
      vi.setSystemTime(Date.now() + BUDGET.claimMs + 1);
      expect(await commands.expire(branch.branch_id)).toBe(true);
      await expect(
        commands.report({
          branch_id: branch.branch_id,
          attempt_id: first,
          action: 'start',
          kind: 'claim',
        })
      ).rejects.toThrow('expired');
      const second = generateId();
      const environment = await commands.admit({
        branch,
        action: 'stop',
        attemptId: second,
        userId: user.user_id,
      });
      await commands.report({
        branch_id: branch.branch_id,
        attempt_id: second,
        action: 'stop',
        kind: 'claim',
      });
      await commands.dispatchFailed(branch.branch_id, second); // launcher loss cannot release a claimed runner
      expect(await commands.expire(branch.branch_id)).toBe(false);
      vi.setSystemTime(Date.parse(environment.command_attempt!.result_deadline) + 1);
      expect(await commands.expire(branch.branch_id)).toBe(true);
      const current = (await new BranchRepository(db).findById(branch.branch_id))!
        .environment_instance!;
      expect(current.last_command?.status).toBe('unknown');
      expect(current.last_error).toContain('incomplete');
      const third = generateId();
      await commands.admit({ branch, action: 'stop', attemptId: third, userId: user.user_id });
      await commands.report({
        branch_id: branch.branch_id,
        attempt_id: third,
        action: 'stop',
        kind: 'claim',
      });
      await commands.report({
        branch_id: branch.branch_id,
        attempt_id: third,
        action: 'stop',
        kind: 'result',
        outcome: 'succeeded',
        message: 'Stop exited zero',
      });
      await expect(
        commands.admit({ branch, action: 'start', attemptId: generateId(), userId: user.user_id })
      ).resolves.toMatchObject({ status: 'starting' });
    }
  );

  dbTest(
    'blocks mutation bypasses and prevents an early health result releasing command ownership',
    async ({ db }) => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      const branches = new BranchRepository(db);
      const commands = new EnvironmentCommandRepository(db);
      const id = generateId();
      await commands.admit({ branch, action: 'start', attemptId: id, userId: user.user_id });
      for (const patch of [
        { environment_instance: { status: 'stopped' as const } },
        {
          environment_instance: {
            status: 'stopped' as const,
            process: undefined,
            last_error: undefined,
          },
        },
        { start_command: 'evil' },
        { health_check_url: undefined, start_command: undefined },
        { archived: true },
        { path: '/elsewhere' },
      ]) {
        await expect(branches.update(branch.branch_id, patch)).rejects.toThrow(
          /active environment command|attempt-scoped/
        );
      }
      await expect(branches.delete(branch.branch_id)).rejects.toThrow('active environment command');
      const health = new EnvironmentHealthRepository(db);
      const claim = await health.claim({
        branchId: branch.branch_id,
        claimToken: 'health',
        leaseDurationMs: 10000,
        identity: { instanceId: 'other', bootId: 'other' },
      });
      if (claim.outcome !== 'claimed') throw new Error('health not claimed');
      await health.commit({
        branchId: branch.branch_id,
        claimToken: 'health',
        environmentGeneration: claim.claim.environment_generation,
        observation: { status: 'healthy', message: 'HTTP 200', recordWhileStarting: true },
      });
      expect((await branches.findById(branch.branch_id))?.environment_instance?.status).toBe(
        'starting'
      );
      await expect(
        commands.admit({ branch, action: 'stop', attemptId: generateId(), userId: user.user_id })
      ).rejects.toThrow('still active');
    }
  );

  dbTest(
    'rejects changed command snapshots and archived/unready branches before launch',
    async ({ db }) => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      const branches = new BranchRepository(db);
      const commands = new EnvironmentCommandRepository(db);
      await branches.update(branch.branch_id, { start_command: 'changed' });
      await expect(
        commands.admit({ branch, action: 'start', attemptId: generateId(), userId: user.user_id })
      ).rejects.toThrow('configuration changed');
      await branches.update(branch.branch_id, { archived: true });
      await expect(
        commands.admit({ branch, action: 'start', attemptId: generateId(), userId: user.user_id })
      ).rejects.toThrow('require a ready');
    }
  );

  dbTest(
    'clears dynamic URLs at Start/Stop boundaries and persists the admitted budget',
    async ({ db }) => {
      const seeded = await seedEnvironmentCommandBranch(db);
      const branches = new BranchRepository(db);
      const branch = (await branches.update(seeded.branch.branch_id, {
        app_url: 'https://provider.example.test',
      }))!;
      const commands = new EnvironmentCommandRepository(db);
      const startId = generateId();
      const starting = await commands.admit({
        branch,
        action: 'start',
        attemptId: startId,
        userId: seeded.user.user_id,
        commandBudgetMs: BUDGET.standaloneCommandMs,
      });
      expect(starting).toMatchObject({
        access_urls: [{ name: 'App', url: 'https://provider.example.test' }],
        command_attempt: { command_budget_ms: BUDGET.standaloneCommandMs },
      });
      expect(
        Date.parse(starting.command_attempt!.command_deadline) -
          Date.parse(starting.command_attempt!.requested_at)
      ).toBe(BUDGET.claimMs + BUDGET.standaloneCommandMs);
      const startScope = {
        branch_id: branch.branch_id,
        action: 'start' as const,
        attempt_id: startId,
      };
      await commands.report({ ...startScope, kind: 'claim' });
      await commands.report({
        ...startScope,
        kind: 'result',
        outcome: 'succeeded',
        message: 'ready',
        lifecycle_result: {
          app: 'https://dynamic.example.test',
          health: 'https://dynamic.example.test/health',
        },
      });

      const stopId = generateId();
      await commands.admit({
        branch,
        action: 'stop',
        attemptId: stopId,
        userId: seeded.user.user_id,
      });
      const stopScope = {
        branch_id: branch.branch_id,
        action: 'stop' as const,
        attempt_id: stopId,
      };
      await commands.report({ ...stopScope, kind: 'claim' });
      const stopped = await commands.report({
        ...stopScope,
        kind: 'result',
        outcome: 'succeeded',
        message: 'stopped',
      });
      expect(stopped.health_url).toBeUndefined();
      expect(stopped.access_urls).toEqual([{ name: 'App', url: 'https://provider.example.test' }]);

      const restarted = await commands.admit({
        branch,
        action: 'start',
        attemptId: generateId(),
        userId: seeded.user.user_id,
      });
      expect(restarted.health_url).toBeUndefined();
      expect(restarted.access_urls).toEqual([
        { name: 'App', url: 'https://provider.example.test' },
      ]);
    }
  );
});
