import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgenticToolPresetRepository,
  BranchRepository,
  createDatabase,
  createTenantScopedDatabaseProxy,
  generateId,
  MCPServerRepository,
  RepoRepository,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  ScheduleRepository,
  SessionRepository,
  TaskRepository,
  UsersRepository,
} from '@agor/core/db';
import { BadRequest, Forbidden } from '@agor/core/feathers';
import type {
  BranchID,
  Schedule,
  ScheduleAgenticToolConfig,
  ScheduleCreateData,
  UserID,
  UUID,
} from '@agor/core/types';
import {
  SERIAL_DEADLINE_PROMPT_MARKER,
  SessionStatus,
  TaskStatus,
  USER_DEFAULT_AGENTIC_CONFIGURATION,
  WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION,
} from '@agor/core/types';
import { describe, expect, it } from 'vitest';
import { initializeDatabase } from '../../../../packages/core/src/db/migrate';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { type ScheduleParams, SchedulesService } from './schedules';

const LEGACY_WORKSPACE_DEFAULT = '___workspace_default___';

async function setupContext(db: ConstructorParameters<typeof SchedulesService>[0]) {
  const users = new UsersRepository(db);
  const creator = await users.create({
    email: `schedule-service-creator-${generateId()}@example.com`,
    name: 'Schedule creator',
    default_agentic_config: {
      codex: { modelConfig: { mode: 'exact', model: 'gpt-5.4' } },
    },
  });
  const caller = await users.create({
    email: `schedule-service-caller-${generateId()}@example.com`,
    name: 'Schedule caller',
  });
  const repo = await new RepoRepository(db).create({
    repo_id: generateId(),
    slug: `schedule-service-${generateId()}`,
    name: 'Schedule service test repo',
    repo_type: 'remote',
    remote_url: 'https://github.com/test/repo.git',
    local_path: `/tmp/${generateId()}`,
    default_branch: 'main',
  });
  const branch = await new BranchRepository(db).create({
    branch_id: generateId() as BranchID,
    repo_id: repo.repo_id as UUID,
    name: 'schedule-service-test',
    ref: 'schedule-service-test',
    branch_unique_id: Math.floor(Math.random() * 1_000_000),
    path: `/tmp/${generateId()}`,
    base_ref: 'main',
    new_branch: false,
    created_by: creator.user_id,
  });
  return { creator, caller, branch };
}

function scheduleData(branchId: BranchID, config: ScheduleAgenticToolConfig): ScheduleCreateData {
  return {
    branch_id: branchId,
    name: 'Default config schedule',
    cron_expression: '0 * * * *',
    timezone_mode: 'utc',
    prompt: 'Run',
    agentic_tool_config: config,
  };
}

function params(user: unknown, schedule?: Schedule): ScheduleParams {
  return { user, ...(schedule ? { schedule } : {}) } as ScheduleParams;
}

describe('SchedulesService default configuration references', () => {
  it('does not convert unexpected database failures into bad requests', async () => {
    const databaseFailure = new Error('database unavailable');
    const db = {
      select: () => {
        throw databaseFailure;
      },
    } as unknown as ConstructorParameters<typeof SchedulesService>[0];
    const service = new SchedulesService(db);

    await expect(
      service.create({
        branch_id: '00000000-0000-7000-8000-000000000010' as BranchID,
        name: 'Unavailable preset',
        cron_expression: '0 * * * *',
        timezone_mode: 'utc',
        prompt: 'Run',
        agentic_tool_config: {
          agentic_tool: 'codex',
          preset_id:
            '00000000-0000-7000-8000-000000000001' as Schedule['agentic_tool_config']['preset_id'],
        },
      })
    ).rejects.toBe(databaseFailure);
  });

  for (const [input, expected] of [
    [USER_DEFAULT_AGENTIC_CONFIGURATION, USER_DEFAULT_AGENTIC_CONFIGURATION],
    [WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION, WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION],
    [LEGACY_WORKSPACE_DEFAULT, WORKSPACE_DEFAULT_AGENTIC_CONFIGURATION],
  ] as const) {
    dbTest(`persists ${input} as canonical reference`, async ({ db }) => {
      const { creator, branch } = await setupContext(db);
      const service = new SchedulesService(db);

      const created = await service.create(
        scheduleData(branch.branch_id, {
          agentic_tool: 'codex',
          preset_id: input as Schedule['agentic_tool_config']['preset_id'],
        }),
        params(creator)
      );

      expect(created.agentic_tool_config).toMatchObject({
        agentic_tool: 'codex',
        configuration_reference: expected,
        model_config: expect.objectContaining({
          mode: expect.any(String),
          model: expect.any(String),
        }),
      });
    });
  }

  dbTest('validates a patched user default as the schedule creator', async ({ db }) => {
    const { creator, caller, branch } = await setupContext(db);
    const scheduleRepo = new ScheduleRepository(db);
    const existing = await scheduleRepo.create({
      ...scheduleData(branch.branch_id, {
        agentic_tool: 'codex',
      }),
      created_by: creator.user_id,
    });
    const service = new SchedulesService(db);
    const missingCaller = { ...caller, user_id: generateId() };

    const patched = await service.patch(
      existing.schedule_id,
      {
        agentic_tool_config: {
          agentic_tool: 'codex',
          configuration_reference: USER_DEFAULT_AGENTIC_CONFIGURATION,
        },
      },
      params(missingCaller, existing)
    );

    expect(patched.agentic_tool_config.configuration_reference).toBe(
      USER_DEFAULT_AGENTIC_CONFIGURATION
    );
  });

  dbTest('persists a validated concrete preset ID', async ({ db }) => {
    const { creator, branch } = await setupContext(db);
    const preset = await new AgenticToolPresetRepository(db).create(
      { tool: 'codex', name: 'Concrete preset', configuration: {} },
      creator.user_id as UserID
    );
    const service = new SchedulesService(db);

    const created = await service.create(
      scheduleData(branch.branch_id, {
        agentic_tool: 'codex',
        preset_id: preset.preset_id,
      }),
      params(creator)
    );

    expect(created.agentic_tool_config.preset_id).toBe(preset.preset_id);
  });

  dbTest('rejects mixed default and inline sources as a bad request', async ({ db }) => {
    const { creator, branch } = await setupContext(db);
    const service = new SchedulesService(db);

    await expect(
      service.create(
        scheduleData(branch.branch_id, {
          agentic_tool: 'codex',
          configuration_reference: USER_DEFAULT_AGENTIC_CONFIGURATION,
          model_config: { mode: 'exact', model: 'gpt-5.4' },
        }),
        params(creator)
      )
    ).rejects.toBeInstanceOf(BadRequest);
  });

  dbTest('rejects an incomplete inline OpenCode pair before persistence', async ({ db }) => {
    const { creator, branch } = await setupContext(db);
    const service = new SchedulesService(db);

    await expect(
      service.create(
        scheduleData(branch.branch_id, {
          agentic_tool: 'opencode',
          model_config: { mode: 'exact', provider: 'openai', model: '' },
        }),
        params(creator)
      )
    ).rejects.toThrow(/provider and model/i);
    expect(await new ScheduleRepository(db).findAll()).toHaveLength(0);
  });

  dbTest('resolves the exact OpenCode pair from the schedule creator', async ({ db }) => {
    const { branch } = await setupContext(db);
    const creator = await new UsersRepository(db).create({
      email: `opencode-schedule-${generateId()}@example.com`,
      name: 'OpenCode schedule creator',
      default_agentic_config: {
        opencode: {
          modelConfig: {
            mode: 'exact',
            provider: 'openai',
            model: 'gpt-test',
          },
        },
      },
    });
    const service = new SchedulesService(db);

    const created = await service.create(
      scheduleData(branch.branch_id, { agentic_tool: 'opencode' }),
      params(creator)
    );

    expect(created.agentic_tool_config).toMatchObject({
      agentic_tool: 'opencode',
      model_config: {
        mode: 'exact',
        provider: 'openai',
        model: 'gpt-test',
        updated_at: expect.any(String),
      },
    });
  });

  dbTest('rejects multi-patch of a configuration source', async ({ db }) => {
    const { creator } = await setupContext(db);
    const service = new SchedulesService(db);

    await expect(
      service.patch(
        null,
        {
          agentic_tool_config: {
            agentic_tool: 'codex',
            configuration_reference: USER_DEFAULT_AGENTIC_CONFIGURATION,
          },
        },
        params(creator)
      )
    ).rejects.toBeInstanceOf(BadRequest);
  });
});

describe('SchedulesService MCP server attachments', () => {
  async function createServer(
    db: ConstructorParameters<typeof SchedulesService>[0],
    ownerUserId?: UserID
  ) {
    return new MCPServerRepository(db).create({
      name: `schedule-mcp-${generateId()}`,
      transport: 'stdio',
      command: 'node',
      args: [],
      scope: ownerUserId ? 'session' : 'global',
      source: 'user',
      enabled: true,
      ...(ownerUserId ? { owner_user_id: ownerUserId } : {}),
    });
  }

  function codexSchedule(branchId: BranchID, mcpServerIds: string[]): ScheduleCreateData {
    return {
      ...scheduleData(branchId, { agentic_tool: 'codex' }),
      mcp_server_ids: mcpServerIds,
    };
  }

  dbTest('rejects a server the schedule creator cannot use', async ({ db }) => {
    const { creator, caller, branch } = await setupContext(db);
    const othersServer = await createServer(db, caller.user_id as UserID);
    const service = new SchedulesService(db);

    await expect(
      service.create(codexSchedule(branch.branch_id, [othersServer.mcp_server_id]), params(creator))
    ).rejects.toBeInstanceOf(Forbidden);
    expect(await new ScheduleRepository(db).findAll()).toHaveLength(0);
  });

  dbTest('accepts shared servers and servers the creator owns', async ({ db }) => {
    const { creator, branch } = await setupContext(db);
    const shared = await createServer(db);
    const own = await createServer(db, creator.user_id as UserID);
    const service = new SchedulesService(db);

    const created = await service.create(
      codexSchedule(branch.branch_id, [shared.mcp_server_id, own.mcp_server_id]),
      params(creator)
    );

    expect(created.mcp_server_ids).toEqual([shared.mcp_server_id, own.mcp_server_id]);
  });

  dbTest('validates a patched server list against the run-as creator', async ({ db }) => {
    const { creator, caller, branch } = await setupContext(db);
    const existing = await new ScheduleRepository(db).create({
      ...codexSchedule(branch.branch_id, []),
      created_by: creator.user_id,
    });
    const callersServer = await createServer(db, caller.user_id as UserID);
    const service = new SchedulesService(db);

    await expect(
      service.patch(
        existing.schedule_id,
        { mcp_server_ids: [callersServer.mcp_server_id] },
        params(caller, existing)
      )
    ).rejects.toBeInstanceOf(Forbidden);
    expect(
      (await new ScheduleRepository(db).findById(existing.schedule_id))?.mcp_server_ids
    ).toEqual([]);
  });
});

describe('SchedulesService serial deadline policy', () => {
  dbTest(
    'validates direct writes and merged patches, preserving materialized policy',
    async ({ db }) => {
      const { creator, branch } = await setupContext(db);
      const service = new SchedulesService(db);
      const data = {
        ...scheduleData(branch.branch_id, {
          agentic_tool: 'codex',
          configuration_reference: USER_DEFAULT_AGENTIC_CONFIGURATION,
          execution_policy: 'serial_deadline_v1',
        }),
        prompt: SERIAL_DEADLINE_PROMPT_MARKER,
      };
      await expect(
        service.create({ ...data, prompt: 'Old prompt' }, params(creator))
      ).rejects.toThrow(/marker/i);
      await expect(
        service.create({ ...data, allow_concurrent_runs: true }, params(creator))
      ).rejects.toThrow(/allow_concurrent_runs/i);
      await expect(
        service.create({ ...data, cron_expression: '* * * * *' }, params(creator))
      ).rejects.toThrow(/at least five minutes/i);
      const created = await service.create(data, params(creator));
      expect(created.agentic_tool_config.execution_policy).toBe('serial_deadline_v1');
      expect(
        (
          await service.patch(
            created.schedule_id,
            {
              agentic_tool_config: { agentic_tool: 'codex' },
            },
            params(creator)
          )
        ).agentic_tool_config.execution_policy
      ).toBe('serial_deadline_v1');
      await expect(
        service.patch(created.schedule_id, { allow_concurrent_runs: true }, params(creator))
      ).rejects.toThrow(/allow_concurrent_runs/i);
      await expect(
        service.patch(created.schedule_id, { prompt: 'Old prompt' }, params(creator))
      ).rejects.toThrow(/marker/i);
      expect(
        (await service.patch(created.schedule_id, { name: 'Rename' }, params(creator)))
          .agentic_tool_config.execution_policy
      ).toBe('serial_deadline_v1');
    }
  );

  dbTest(
    'requires quiescence for cadence, opting in, and discontinuing policy when the cursor is pending',
    async ({ db }) => {
      const { creator, branch } = await setupContext(db);
      const service = new SchedulesService(db);
      const repo = new ScheduleRepository(db);
      const serial = await repo.create({
        ...scheduleData(branch.branch_id, {
          agentic_tool: 'codex',
          execution_policy: 'serial_deadline_v1',
        }),
        prompt: SERIAL_DEADLINE_PROMPT_MARKER,
        created_by: creator.user_id,
        next_run_at: Date.now() - 60_000,
      });
      for (const patch of [
        { cron_expression: '*/5 * * * *' },
        {
          agentic_tool_config: {
            agentic_tool: 'codex' as const,
            execution_policy: 'legacy' as const,
          },
        },
      ]) {
        await expect(service.patch(serial.schedule_id, patch, params(creator))).rejects.toThrow(
          /quiescen/i
        );
      }
      const legacy = await repo.create({
        ...scheduleData(branch.branch_id, { agentic_tool: 'codex' }),
        prompt: SERIAL_DEADLINE_PROMPT_MARKER,
        created_by: creator.user_id,
        next_run_at: Date.now() - 60_000,
      });
      await expect(
        service.patch(
          legacy.schedule_id,
          {
            agentic_tool_config: { agentic_tool: 'codex', execution_policy: 'serial_deadline_v1' },
          },
          params(creator)
        )
      ).rejects.toThrow(/quiescen/i);
      const disabled = await service.patch(serial.schedule_id, { enabled: false }, params(creator));
      expect(disabled.next_run_at).toBe(serial.next_run_at);
      expect(disabled.agentic_tool_config.execution_policy).toBe('serial_deadline_v1');
    }
  );

  dbTest(
    'rejects cadence and policy edits during initialization or execution, then allows a quiescent edit',
    async ({ db }) => {
      const { creator, branch } = await setupContext(db);
      const service = new SchedulesService(db);
      const repo = new ScheduleRepository(db);
      const serial = await repo.create({
        ...scheduleData(branch.branch_id, {
          agentic_tool: 'codex',
          execution_policy: 'serial_deadline_v1',
        }),
        prompt: SERIAL_DEADLINE_PROMPT_MARKER,
        created_by: creator.user_id,
        next_run_at: Date.now() + 3_600_000,
      });
      const sessionRepo = new SessionRepository(db);
      const run = await sessionRepo.create({
        branch_id: branch.branch_id,
        agentic_tool: 'codex',
        schedule_id: serial.schedule_id,
        scheduled_from_branch: true,
        status: SessionStatus.RUNNING,
        created_by: creator.user_id,
      });
      for (const patch of [
        { cron_expression: '*/5 * * * *' },
        {
          agentic_tool_config: {
            agentic_tool: 'codex' as const,
            execution_policy: 'legacy' as const,
          },
        },
      ]) {
        await expect(service.patch(serial.schedule_id, patch, params(creator))).rejects.toThrow(
          /quiescen/i
        );
      }
      // IDLE is still busy until initialization is acknowledged.
      await sessionRepo.update(run.session_id, { status: SessionStatus.IDLE });
      await expect(
        service.patch(
          serial.schedule_id,
          { timezone_mode: 'local', timezone: 'Europe/Paris' },
          params(creator)
        )
      ).rejects.toThrow(/quiescen/i);
      expect(await sessionRepo.markScheduledInitializationComplete(run.session_id)).toBe(true);
      const taskRepo = new TaskRepository(db);
      const task = await taskRepo.create({
        session_id: run.session_id,
        prompt: 'Queued work',
        status: TaskStatus.QUEUED,
        created_by: creator.user_id,
      });
      await expect(
        service.patch(serial.schedule_id, { cron_expression: '*/5 * * * *' }, params(creator))
      ).rejects.toThrow(/quiescen/i);
      await taskRepo.update(task.task_id, { status: TaskStatus.COMPLETED });
      expect(
        (
          await service.patch(
            serial.schedule_id,
            { cron_expression: '*/5 * * * *' },
            params(creator)
          )
        ).cron_expression
      ).toBe('*/5 * * * *');
    }
  );
});

dbTest(
  'serial policy edits use the owning tenant scope and reject another tenant using the same ID',
  async ({ db }) => {
    const guarded = createTenantScopedDatabaseProxy(db, { requireScope: true });
    const service = new SchedulesService(guarded);
    const { creator, schedule } = await runWithTenantDatabaseScope(
      guarded,
      'tenant-a',
      async () => {
        const { creator, branch } = await setupContext(guarded);
        const schedule = await new ScheduleRepository(guarded).create({
          ...scheduleData(branch.branch_id, {
            agentic_tool: 'codex',
            execution_policy: 'serial_deadline_v1',
          }),
          prompt: SERIAL_DEADLINE_PROMPT_MARKER,
          created_by: creator.user_id,
          next_run_at: Date.now() + 3_600_000,
        });
        return { creator, schedule };
      }
    );
    const patch = { cron_expression: '*/5 * * * *' };
    await expect(
      service.patch(schedule.schedule_id, patch, params(creator, schedule))
    ).rejects.toThrow(/Missing tenant database scope/);
    // SQLite/static deployments isolate tenant partitions by database. Arm the
    // second handle so borrowing tenant A's scope cannot authorize tenant B.
    const directory = mkdtempSync(join(tmpdir(), 'schedule-tenant-b-'));
    const otherDb = createDatabase({ url: `file:${join(directory, 'test.db')}` });
    try {
      await initializeDatabase(otherDb);
      const otherGuarded = createTenantScopedDatabaseProxy(otherDb, { requireScope: true });
      const otherService = new SchedulesService(otherGuarded);
      await runWithTenantDatabaseScope(guarded, 'tenant-a', async () => {
        await expect(
          otherService.patch(schedule.schedule_id, patch, params(creator, schedule))
        ).rejects.toThrow(/Missing tenant database scope/);
      });
      await runWithTenantDatabaseScope(otherGuarded, 'tenant-b', async () => {
        await expect(
          otherService.patch(schedule.schedule_id, patch, params(creator))
        ).rejects.toMatchObject({ code: 404 });
      });
      await runWithTenantContext('tenant-b', async () => {
        await expect(
          runWithTenantDatabaseScope(guarded, 'tenant-a', () =>
            service.patch(schedule.schedule_id, patch, params(creator))
          )
        ).rejects.toThrow(/active tenant context tenant-b/);
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    await runWithTenantDatabaseScope(guarded, 'tenant-a', async () => {
      const updated = await service.patch(schedule.schedule_id, patch, {
        ...params(creator),
        tenant: { tenant_id: 'tenant-a', source: 'explicit' },
      } as ScheduleParams);
      expect(updated.cron_expression).toBe(patch.cron_expression);
    });
  }
);
