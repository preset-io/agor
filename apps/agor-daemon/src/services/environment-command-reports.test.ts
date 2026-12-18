import { join } from 'node:path';
import { getBranchesDir } from '@agor/core/config';
import {
  BranchMaintenanceRepository,
  BranchRepository,
  EnvironmentCommandRepository,
  generateId,
  runWithTenantContext,
} from '@agor/core/db';
import type { Application } from '@agor/core/feathers';
import {
  type AuthenticatedParams,
  ENVIRONMENT_COMMAND_BUDGET,
  EXECUTOR_LAUNCH_REFUSED_MESSAGE,
  environmentCommandTokenId,
  hasUnverifiedEnvironmentWriter,
  type TenantID,
} from '@agor/core/types';
import { afterEach, describe, expect, vi } from 'vitest';
import { seedEnvironmentCommandBranch } from '../../../../packages/core/src/db/repositories/environment-commands.test-support';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { ExecutorLaunchRefusedError } from '../utils/environment-command-dispatch.js';
import { BranchesService } from './branches';
import { EnvironmentCommandReportsService } from './environment-command-reports';

const { dispatch, query, spawn } = vi.hoisted(() => ({
  dispatch: vi.fn(async () => undefined),
  query: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock('../utils/spawn-executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/spawn-executor.js')>()),
  requestExecutor: query,
  spawnExecutor: spawn,
}));
vi.mock('../utils/environment-command-dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/environment-command-dispatch.js')>()),
  dispatchEnvironmentCommand: dispatch,
}));
afterEach(() => vi.clearAllMocks());
const tenantId = 'environment-service-test' as TenantID;
const seedManagedBranch = (db: Parameters<typeof seedEnvironmentCommandBranch>[0]) =>
  seedEnvironmentCommandBranch(db, {
    path: join(getBranchesDir(), 'fixture', 'repo', `env-${generateId()}`),
  });
const config = {
  deployment: { mode: 'ha', ha: { execution_topology: 'external' } },
  execution: {
    unix_user_mode: 'delegated',
    executor_command_template: 'fake-launcher --no-wait',
    managed_envs_execution_mode: 'hybrid',
    environment_command_job_deadline_ms: 365000,
  },
};

describe('executor-owned command reports', () => {
  dbTest('uses the same attempt-scoped report protocol for a local executor', async ({ db }) => {
    const { branch, user } = await seedManagedBranch(db);
    const app = {
      get: () => ({
        deployment: { mode: 'single' },
        execution: {
          unix_user_mode: 'simple',
          managed_envs_execution_mode: 'hybrid',
          environment_command_job_deadline_ms: 365000,
        },
      }),
      sessionTokenService: { generateCommandToken: vi.fn(async () => 'test-credential') },
      service: () => ({ emit: vi.fn() }),
    } as unknown as Application;
    const service = new BranchesService(db, app);
    vi.spyOn(service, 'get').mockImplementation(
      async () => (await new BranchRepository(db).findById(branch.branch_id))! as never
    );
    vi.spyOn(service as never, 'resolveEnvironmentExecutorContext').mockResolvedValue({
      env: {},
      branchFsAccess: 'write',
    } as never);
    const params = {
      provider: 'rest',
      tenant: { tenant_id: tenantId, source: 'explicit' },
      user: { ...user, role: 'member' },
    } as AuthenticatedParams;

    await runWithTenantContext(tenantId, async () => {
      const admitted = await service.startEnvironment(branch.branch_id, params);
      const attempt = admitted.environment_instance!.command_attempt!;
      expect(attempt.command_budget_ms).toBe(ENVIRONMENT_COMMAND_BUDGET.standaloneCommandMs);
      expect(spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          command: 'environment.lifecycle',
          sessionToken: 'test-credential',
          params: expect.objectContaining({
            action: 'start',
            attempt: expect.objectContaining({ id: attempt.id }),
          }),
        }),
        expect.objectContaining({
          templateVariables: expect.objectContaining({ branch_id: branch.branch_id }),
        })
      );
      expect(
        (
          app as unknown as {
            sessionTokenService: { generateCommandToken: ReturnType<typeof vi.fn> };
          }
        ).sessionTokenService.generateCommandToken
      ).toHaveBeenCalledWith(
        environmentCommandTokenId('start', attempt.id),
        user.user_id,
        branch.branch_id,
        ENVIRONMENT_COMMAND_BUDGET.launchMs +
          ENVIRONMENT_COMMAND_BUDGET.claimMs +
          ENVIRONMENT_COMMAND_BUDGET.standaloneCommandMs +
          ENVIRONMENT_COMMAND_BUDGET.cleanupMs +
          ENVIRONMENT_COMMAND_BUDGET.reportMs +
          ENVIRONMENT_COMMAND_BUDGET.containmentReportMs
      );
    });
  });

  dbTest('settles a JSON webhook through the same typed lifecycle result', async ({ db }) => {
    const { branch, user } = await seedManagedBranch(db);
    const app = {
      get: () => ({
        deployment: { mode: 'single' },
        execution: { managed_envs_execution_mode: 'hybrid' },
      }),
      service: () => ({ emit: vi.fn() }),
    } as unknown as Application;
    const service = new BranchesService(db, app);
    vi.spyOn(service, 'get').mockImplementation(
      async () => (await new BranchRepository(db).findById(branch.branch_id))! as never
    );
    vi.spyOn(service as never, 'resolveEnvironmentCommand').mockResolvedValue({
      kind: 'webhook',
      url: 'https://controller.example.test/start',
    } as never);
    vi.spyOn(service as never, 'executeEnvironmentWebhook').mockResolvedValue({
      body: JSON.stringify({
        app: 'https://space-5000.app.github.dev',
        health: 'https://space-3000.app.github.dev/health',
      }),
      contentType: 'application/json',
      truncated: false,
      status: 200,
    } as never);
    const params = {
      provider: 'rest',
      tenant: { tenant_id: tenantId, source: 'explicit' },
      user: { ...user, role: 'member' },
    } as AuthenticatedParams;

    await runWithTenantContext(tenantId, async () => {
      const result = await service.startEnvironment(branch.branch_id, params);
      expect(result.environment_instance).toMatchObject({
        status: 'starting',
        health_url: 'https://space-3000.app.github.dev/health',
        access_urls: [{ name: 'App', url: 'https://space-5000.app.github.dev/' }],
        last_command: { status: 'succeeded' },
      });
    });
  });

  for (const unresolvedShell of [false, true]) {
    dbTest(
      `a failed webhook adds no checkout writer (existing shell writer: ${unresolvedShell})`,
      async ({ db }) => {
        const { branch, user } = await seedManagedBranch(db);
        const app = {
          get: () => ({
            deployment: { mode: 'single' },
            execution: { managed_envs_execution_mode: 'hybrid' },
          }),
          service: () => ({ emit: vi.fn() }),
        } as unknown as Application;
        const service = new BranchesService(db, app);
        const branches = new BranchRepository(db);
        vi.spyOn(service, 'get').mockImplementation(
          async () => (await branches.findById(branch.branch_id))! as never
        );
        vi.spyOn(service as never, 'executeEnvironmentWebhook')
          .mockRejectedValueOnce(new Error('synthetic controller failure') as never)
          .mockResolvedValueOnce({ body: '', truncated: false, status: 200 } as never);
        const params = {
          provider: 'rest',
          tenant: { tenant_id: tenantId, source: 'explicit' },
          user: { ...user, role: 'member' },
        } as AuthenticatedParams;

        await runWithTenantContext(tenantId, async () => {
          const commands = new EnvironmentCommandRepository(db);
          const maintenance = new BranchMaintenanceRepository(db);
          let confirmationOf: string | undefined;
          if (unresolvedShell) {
            confirmationOf = generateId();
            const solidScope = {
              branch_id: branch.branch_id,
              action: 'start' as const,
              attempt_id: confirmationOf,
            };
            await commands.admit({
              branch,
              action: 'start',
              attemptId: confirmationOf,
              userId: user.user_id,
            });
            await commands.report({ ...solidScope, kind: 'claim' });
            await commands.report({
              ...solidScope,
              kind: 'result',
              outcome: 'unknown',
              message: 'Unverified shell',
            });
          }
          await branches.update(branch.branch_id, {
            start_command: 'https://controller.example.test/start',
            stop_command: 'https://controller.example.test/stop',
          });
          const failure = await service.startEnvironment(branch.branch_id, params, confirmationOf);
          expect(failure.environment_instance?.last_command).toMatchObject({ status: 'unknown' });
          const webhook = failure.environment_instance?.command_attempt;
          expect(webhook?.execution_kind).toBe('webhook');
          expect(hasUnverifiedEnvironmentWriter(failure.environment_instance)).toBe(
            unresolvedShell
          );
          expect(
            failure.environment_instance?.unverified_command_writers?.map((writer) => writer.id) ??
              []
          ).toEqual(confirmationOf ? [confirmationOf] : []);
          const stopped = await service.stopEnvironment(branch.branch_id, params);
          expect(stopped.environment_instance?.status).toBe('stopped');
          expect(stopped.environment_instance?.command_history?.at(-1)?.attempt).toMatchObject({
            id: webhook?.id,
            execution_kind: 'webhook',
          });
          expect(spawn).not.toHaveBeenCalled();
          expect(dispatch).not.toHaveBeenCalled();
          const archive = maintenance.claim(branch.branch_id, 'cleanup', user.user_id);
          if (unresolvedShell) {
            await expect(archive).rejects.toThrow('environment command outcome is unknown');
          } else {
            await expect(archive).resolves.toMatchObject({ acquired: true });
          }
        });
      }
    );
  }

  dbTest(
    'maps a superseded (stale) report to a coded 409 instead of an uncoded 5xx',
    async ({ db }) => {
      const { branch, user } = await seedManagedBranch(db);
      // A live attempt exists; the executor reports on an attempt that is no longer it.
      const liveId = generateId();
      await new EnvironmentCommandRepository(db).admit({
        branch,
        userId: user.user_id,
        action: 'start',
        attemptId: liveId,
      });
      const staleId = generateId();
      const reporter = new EnvironmentCommandReportsService(db, {
        service: () => ({ emit: vi.fn() }),
      } as unknown as Application);
      const params = {
        provider: 'rest',
        tenant: { tenant_id: tenantId, source: 'explicit' },
        user: { ...user, role: 'member' },
        authentication: {
          strategy: 'jwt',
          payload: {
            type: 'executor-session',
            purpose: 'executor-command',
            session_id: environmentCommandTokenId('start', staleId),
            branch_id: branch.branch_id,
            tenant_id: tenantId,
            sub: user.user_id,
          },
        },
      } as AuthenticatedParams;
      await runWithTenantContext(tenantId, async () => {
        // A 409 is a coded client error: the executor stops retrying and the
        // metric reads status_code:409, never the uncoded status that pages on-call.
        await expect(
          reporter.create(
            {
              branch_id: branch.branch_id,
              attempt_id: staleId,
              action: 'start',
              kind: 'result',
              outcome: 'succeeded',
              message: 'late result for a superseded attempt',
            },
            params
          )
        ).rejects.toMatchObject({ code: 409, name: 'Conflict' });
      });
    }
  );

  dbTest(
    'maps other permanent report conflicts (a result before claim) to a coded 409 too',
    async ({ db }) => {
      const { branch, user } = await seedManagedBranch(db);
      const id = generateId();
      await new EnvironmentCommandRepository(db).admit({
        branch,
        userId: user.user_id,
        action: 'start',
        attemptId: id,
      });
      const reporter = new EnvironmentCommandReportsService(db, {
        service: () => ({ emit: vi.fn() }),
      } as unknown as Application);
      const params = {
        provider: 'rest',
        tenant: { tenant_id: tenantId, source: 'explicit' },
        user: { ...user, role: 'member' },
        authentication: {
          strategy: 'jwt',
          payload: {
            type: 'executor-session',
            purpose: 'executor-command',
            session_id: environmentCommandTokenId('start', id),
            branch_id: branch.branch_id,
            tenant_id: tenantId,
            sub: user.user_id,
          },
        },
      } as AuthenticatedParams;
      await runWithTenantContext(tenantId, async () => {
        // A result before the claim is a permanent protocol conflict: coded 409,
        // not an uncoded throw the executor would retry into a storm.
        await expect(
          reporter.create(
            {
              branch_id: branch.branch_id,
              attempt_id: id,
              action: 'start',
              kind: 'result',
              outcome: 'succeeded',
              message: 'result arrived before any claim',
            },
            params
          )
        ).rejects.toMatchObject({ code: 409, name: 'Conflict' });

        const scope = { branch_id: branch.branch_id, attempt_id: id, action: 'start' };
        const containment = { ...scope, kind: 'containment' };
        await expect(reporter.create(containment, params)).rejects.toMatchObject({ code: 409 });
        await reporter.create({ ...scope, kind: 'claim' }, params);
        await reporter.create(
          { ...scope, kind: 'result', outcome: 'unknown', message: 'Unknown command outcome' },
          params
        );
        await expect(
          reporter.create(containment, { ...params, authentication: undefined })
        ).rejects.toMatchObject({ code: 403 });
        await expect(reporter.create(containment, params)).resolves.toBeDefined();
        const contained = await new BranchRepository(db).findById(branch.branch_id);
        expect(contained?.environment_instance?.command_attempt?.workspace_writer_contained).toBe(
          true
        );
        expect(contained?.environment_instance?.unverified_command_writers).toBeUndefined();
      });
    }
  );

  dbTest(
    'records a refused launch as failed and unclaimed, and any other handoff failure as unknown',
    async ({ db }) => {
      const { branch, user } = await seedManagedBranch(db);
      const app = {
        get: () => config,
        sessionTokenService: { generateCommandToken: vi.fn(async () => 'test-credential') },
        service: () => ({ emit: vi.fn() }),
      } as unknown as Application;
      const service = new BranchesService(db, app);
      vi.spyOn(service, 'get').mockImplementation(
        async () => (await new BranchRepository(db).findById(branch.branch_id))! as never
      );
      vi.spyOn(service as never, 'resolveEnvironmentExecutorContext').mockResolvedValue({
        env: {},
        branchFsAccess: 'write',
        delegatedHomeKey: 'opaque-test-home',
      } as never);
      const params = {
        provider: 'rest',
        tenant: { tenant_id: tenantId, source: 'explicit' },
        user: { ...user, role: 'member' },
      } as AuthenticatedParams;
      await runWithTenantContext(tenantId, async () => {
        dispatch.mockRejectedValueOnce(new ExecutorLaunchRefusedError());
        const refused = (await service.startEnvironment(branch.branch_id, params))
          .environment_instance!;
        expect(refused).toMatchObject({
          status: 'error',
          last_error: EXECUTOR_LAUNCH_REFUSED_MESSAGE,
          last_command: {
            action: 'start',
            status: 'failed',
            message: EXECUTOR_LAUNCH_REFUSED_MESSAGE,
          },
          command_attempt: { finished_at: expect.any(String) },
        });
        expect(refused.command_attempt?.claimed_at).toBeUndefined();

        dispatch.mockRejectedValueOnce(new Error('Environment launcher did not confirm admission'));
        const lost = (await service.stopEnvironment(branch.branch_id, params))
          .environment_instance!;
        expect(lost.last_command).toMatchObject({ action: 'stop', status: 'unknown' });
        expect(lost.last_error).toContain('Remote outcome is unknown');
      });
    }
  );

  dbTest('refuses an out-of-root row before admitting a command attempt', async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const app = {
      get: () => config,
      sessionTokenService: { generateCommandToken: vi.fn(async () => 'test-credential') },
      service: () => ({ emit: vi.fn() }),
    } as unknown as Application;
    const service = new BranchesService(db, app);
    vi.spyOn(service, 'get').mockImplementation(
      async () => (await new BranchRepository(db).findById(branch.branch_id))! as never
    );
    vi.spyOn(service as never, 'resolveEnvironmentExecutorContext').mockResolvedValue({
      env: {},
      branchFsAccess: 'write',
    } as never);
    const params = {
      provider: 'rest',
      tenant: { tenant_id: tenantId, source: 'explicit' },
      user: { ...user, role: 'member' },
    } as AuthenticatedParams;
    await runWithTenantContext(tenantId, async () => {
      await expect(service.startEnvironment(branch.branch_id, params)).rejects.toThrow(
        'managed branch directory'
      );
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    const stored = await new BranchRepository(db).findById(branch.branch_id);
    expect(stored?.environment_instance).toMatchObject({ status: 'stopped' });
    expect(stored?.environment_instance?.command_attempt).toBeUndefined();
  });

  dbTest(
    'returns admitted state without a claim/result waiter and settles through another service instance',
    async ({ db }) => {
      const { branch, user } = await seedManagedBranch(db);
      const emit = vi.fn();
      const instanceConfig = {
        ...config,
        execution: { ...config.execution, session_token_expiration_ms: 574_999 },
      };
      const generateCommandToken = vi.fn(async () => 'test-credential');
      const app = {
        get: () => instanceConfig,
        sessionTokenService: { generateCommandToken },
        service: () => ({ emit }),
      } as unknown as Application;
      const service = new BranchesService(db, app);
      vi.spyOn(service, 'get').mockImplementation(
        async () => (await new BranchRepository(db).findById(branch.branch_id))! as never
      );
      vi.spyOn(service as never, 'resolveEnvironmentExecutorContext').mockResolvedValue({
        env: {},
        branchFsAccess: 'write',
        delegatedHomeKey: 'opaque-test-home',
      } as never);
      const params = {
        provider: 'rest',
        tenant: { tenant_id: tenantId, source: 'explicit' },
        user: { ...user, role: 'member' },
      } as AuthenticatedParams;
      await runWithTenantContext(tenantId, async () => {
        await expect(service.startEnvironment(branch.branch_id, params)).rejects.toThrow('575000');
        expect(generateCommandToken).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        instanceConfig.execution.session_token_expiration_ms = 575_000;
        const admitted = await service.startEnvironment(branch.branch_id, params);
        const attempt = admitted.environment_instance!.command_attempt!;
        expect(generateCommandToken).toHaveBeenCalledWith(
          environmentCommandTokenId('start', attempt.id),
          user.user_id,
          branch.branch_id,
          575_000
        );
        expect(attempt.claimed_at).toBeUndefined();
        expect(attempt.finished_at).toBeUndefined();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls[0]).toBeDefined();
        await expect(service.stopEnvironment(branch.branch_id, params)).rejects.toThrow(
          'still active'
        );
        await expect(service.restartEnvironment(branch.branch_id, params)).rejects.toThrow(
          'Restart is unavailable'
        );
        expect(dispatch).toHaveBeenCalledTimes(1);
        // A diagnostic query has its own prerequisites and never owns lifecycle state.
        expect(await service.getLogs(branch.branch_id, params)).toMatchObject({
          error: expect.stringContaining('executor-response-v1'),
        });
        expect(query).not.toHaveBeenCalled();
        Object.assign(instanceConfig.execution, {
          executor_response: {
            external_protocol: 'executor-response-v1',
            origin_url: 'https://exact-replica.example.test',
          },
        });
        query.mockResolvedValueOnce({
          success: true,
          data: { logs: 'diagnostic snapshot', timestamp: 'now', workspaceQuiescent: true },
        });
        expect(await service.getLogs(branch.branch_id, params)).toMatchObject({
          logs: 'diagnostic snapshot',
        });
        query.mockRejectedValueOnce(new Error('initiating query replica disappeared'));
        expect(await service.getLogs(branch.branch_id, params)).toMatchObject({
          error: 'initiating query replica disappeared',
        });
        expect((await service.get(branch.branch_id)).environment_instance?.command_attempt).toEqual(
          attempt
        );
        const reporter = new EnvironmentCommandReportsService(db, app);
        const reportParams = {
          ...params,
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-command',
              session_id: environmentCommandTokenId('start', attempt.id),
              branch_id: branch.branch_id,
              tenant_id: tenantId,
              sub: user.user_id,
            },
          },
        } as AuthenticatedParams;
        const scope = { branch_id: branch.branch_id, attempt_id: attempt.id, action: 'start' };
        await reporter.create({ ...scope, kind: 'claim' }, reportParams);
        const otherUserId = generateId();
        await expect(
          reporter.create(
            {
              ...scope,
              kind: 'result',
              outcome: 'succeeded',
              message: 'another actor tried to settle the attempt',
            },
            {
              ...reportParams,
              user: { ...reportParams.user!, user_id: otherUserId, role: 'admin' },
              authentication: {
                ...reportParams.authentication!,
                payload: { ...reportParams.authentication!.payload, sub: otherUserId },
              },
            } as AuthenticatedParams
          )
        ).rejects.toThrow('actor changed');
        const revokedParams = {
          ...reportParams,
          user: { ...reportParams.user!, role: 'viewer' as const },
        } as AuthenticatedParams;
        await reporter.create(
          {
            ...scope,
            kind: 'result',
            outcome: 'succeeded',
            message: 'remote trigger exited zero',
            access_urls: [{ name: 'Preview', url: 'https://preview.example.test' }],
          },
          revokedParams
        );
        expect((await service.get(branch.branch_id)).environment_instance).toMatchObject({
          status: 'running',
          access_urls: [{ name: 'App', url: 'https://preview.example.test/' }],
        });
        expect(emit).toHaveBeenCalledWith(
          'patched',
          expect.anything(),
          expect.objectContaining({ params: expect.objectContaining({ tenant: params.tenant }) })
        );
      });
    }
  );

  dbTest(
    'rejects ordinary/task/foreign-scope credentials and untrusted or oversized report data',
    async ({ db }) => {
      const { branch, user } = await seedManagedBranch(db);
      const id = generateId();
      await new EnvironmentCommandRepository(db).admit({
        branch,
        userId: user.user_id,
        action: 'start',
        attemptId: id,
      });
      const reporter = new EnvironmentCommandReportsService(db, {
        service: () => ({ emit: vi.fn() }),
      } as unknown as Application);
      const payload = {
        type: 'executor-session',
        purpose: 'executor-command',
        session_id: environmentCommandTokenId('start', id),
        branch_id: branch.branch_id,
        tenant_id: tenantId,
        sub: user.user_id,
      };
      const params = {
        provider: 'rest',
        tenant: { tenant_id: tenantId, source: 'explicit' },
        user: { ...user, role: 'member' },
        authentication: { strategy: 'jwt', payload },
      } as AuthenticatedParams;
      const scope = { branch_id: branch.branch_id, attempt_id: id, action: 'start', kind: 'claim' };
      await runWithTenantContext(tenantId, async () => {
        for (const auth of [
          undefined,
          { ...payload, purpose: 'executor-task' },
          { ...payload, branch_id: generateId() },
          { ...payload, session_id: environmentCommandTokenId('stop', id) },
          { ...payload, session_id: environmentCommandTokenId('start', generateId()) },
        ]) {
          await expect(
            reporter.create(scope, {
              ...params,
              authentication: auth ? { strategy: 'jwt', payload: auth } : undefined,
            } as AuthenticatedParams)
          ).rejects.toThrow('scoped');
        }
        await expect(
          reporter.create(scope, {
            ...params,
            user: { ...user, role: 'viewer', user_id: generateId() },
          } as AuthenticatedParams)
        ).rejects.toThrow('permission');
        for (const data of [
          { ...scope, kind: 'output', sequence: 1, output: '😀'.repeat(32768), truncated: false },
          {
            ...scope,
            kind: 'result',
            outcome: 'succeeded',
            message: 'x',
            access_urls: [{ name: 'bad', url: 'javascript:alert(1)' }],
          },
          {
            ...scope,
            kind: 'result',
            outcome: 'succeeded',
            message: 'x',
            access_urls: [{ name: 'Preview', url: 'https://preview.example.test', extra: true }],
          },
          { ...scope, status: 'running' },
        ])
          await expect(reporter.create(data, params)).rejects.toThrow('Invalid or oversized');
        await expect(
          reporter.create(scope, {
            ...params,
            tenant: { tenant_id: 'foreign' as TenantID, source: 'explicit' },
          })
        ).rejects.toThrow('current tenant');
        await expect(
          reporter.create(scope, {
            ...params,
            authentication: { strategy: 'jwt', payload: { ...payload, tenant_id: 'foreign' } },
          })
        ).rejects.toThrow('current tenant');
        expect(
          (await new BranchRepository(db).findById(branch.branch_id))?.environment_instance
            ?.command_attempt?.claimed_at
        ).toBeUndefined();
      });
    }
  );
});
