/**
 * Schedule hook tests
 *
 * Covers two partial-update paths:
 *
 * 1. Patching `cron_expression` without a preloaded `params.schedule` — the
 *    `ensureCurrentScheduleLoaded` lazy-load fetches the row, then
 *    `recomputeNextRunAt` updates `data.next_run_at`.
 *
 * 2. Patching `timezone_mode: 'local'` while relying on an existing
 *    `timezone` on the row — `validateScheduleConfig` must read the
 *    MERGED (current + patch) shape, not just the incoming payload.
 *
 * The hooks are dependency-injected (ScheduleRepository is a factory
 * arg) so we stub `findById` instead of spinning up the full app.
 */

import type { HookContext, Schedule, ScheduleID } from '@agor/core/types';
import { SERIAL_DEADLINE_PROMPT_MARKER } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureCurrentScheduleLoaded,
  ensureScheduleRunsAsCaller,
  recomputeNextRunAt,
  validateScheduleConfig,
} from './schedule-hooks';

/** Build a fully-populated Schedule fixture with overrides. */
function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    schedule_id: 'sched-test-0001' as ScheduleID,
    branch_id: 'br-test-0001' as Schedule['branch_id'],
    name: 'Test schedule',
    cron_expression: '0 * * * *',
    timezone_mode: 'local',
    timezone: 'America/Los_Angeles',
    prompt: 'do the thing',
    agentic_tool_config: { agentic_tool: 'claude-code' },
    enabled: true,
    allow_concurrent_runs: false,
    retention: 5,
    last_run_at: undefined,
    last_run_session_id: undefined,
    next_run_at: 1_000_000_000_000, // arbitrary epoch ms
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    created_by: 'user-test-0001' as Schedule['created_by'],
    ...overrides,
  } as Schedule;
}

/** Minimal HookContext for unit-testing the schedules hooks. */
function makeContext(opts: {
  method: 'create' | 'patch';
  id?: string;
  data: Partial<Schedule>;
  cachedSchedule?: Schedule;
  provider?: string;
  user?: { user_id?: string; role?: string; _isServiceAccount?: boolean };
}): HookContext {
  return {
    method: opts.method,
    id: opts.id,
    data: opts.data,
    params: {
      provider: opts.provider,
      user: opts.user,
      ...(opts.cachedSchedule ? { schedule: opts.cachedSchedule } : {}),
    },
  } as unknown as HookContext;
}

/** Stub repo that records `findById` calls and returns a fixed row. */
function makeStubRepo(row: Schedule | null = null) {
  const findById = vi.fn().mockResolvedValue(row);
  return { findById } as unknown as import('@agor/core/db').ScheduleRepository & {
    findById: ReturnType<typeof vi.fn>;
  };
}

describe('ensureCurrentScheduleLoaded', () => {
  it('no-ops on create (no current row to load)', async () => {
    const repo = makeStubRepo();
    const ctx = makeContext({ method: 'create', data: { cron_expression: '0 * * * *' } });
    await ensureCurrentScheduleLoaded(repo)(ctx);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(ctx.params.schedule).toBeUndefined();
  });

  it('no-ops on patch when authorization already cached the schedule', async () => {
    const cached = makeSchedule({ name: 'cached' });
    const repo = makeStubRepo();
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
      cachedSchedule: cached,
    });
    await ensureCurrentScheduleLoaded(repo)(ctx);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(ctx.params.schedule).toBe(cached);
  });

  it('loads on patch when no cached schedule exists', async () => {
    const row = makeSchedule({ name: 'from-db' });
    const repo = makeStubRepo(row);
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
    });
    await ensureCurrentScheduleLoaded(repo)(ctx);
    expect(repo.findById).toHaveBeenCalledWith('sched-test-0001');
    expect(ctx.params.schedule).toBe(row);
  });

  it('returns gracefully on patch when context.id is missing', async () => {
    const repo = makeStubRepo();
    const ctx = makeContext({ method: 'patch', data: { cron_expression: '*/5 * * * *' } });
    await ensureCurrentScheduleLoaded(repo)(ctx);
    expect(repo.findById).not.toHaveBeenCalled();
    expect(ctx.params.schedule).toBeUndefined();
  });
});

describe('validateScheduleConfig', () => {
  it('rejects create data that omits timezone mode and would otherwise default to invalid local', async () => {
    const ctx = makeContext({
      method: 'create',
      data: { cron_expression: '0 9 * * *', prompt: 'Run' },
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/timezone_mode is required/);
  });

  it('rejects an invalid timezone mode on create', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 9 * * *',
        timezone_mode: 'invalid',
        prompt: 'Run',
      } as unknown as Partial<Schedule>,
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/either 'local' or 'utc'/);
  });

  it('rejects an invalid timezone mode on patch', async () => {
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'invalid' } as unknown as Partial<Schedule>,
      cachedSchedule: makeSchedule(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/either 'local' or 'utc'/);
  });

  it('rejects a timezone on a UTC create', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 9 * * *',
        timezone_mode: 'utc',
        timezone: 'America/Los_Angeles',
        prompt: 'Run',
      },
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/must be omitted/);
  });

  it('validates cron against merged tz on patch', async () => {
    // Current schedule has tz='America/Los_Angeles'; patch only sends a
    // new cron. Validator must compose merged tz from the current row.
    const current = makeSchedule({ timezone_mode: 'local', timezone: 'America/Los_Angeles' });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '0 9 * * 1-5' },
      cachedSchedule: current,
    });
    await expect(validateScheduleConfig()(ctx)).resolves.not.toThrow();
  });

  it("M1: accepts timezone_mode='local' patch when current row already has a timezone", async () => {
    // The exact case Codex flagged: PATCH { timezone_mode: 'local' }
    // shouldn't require resending the existing timezone value.
    const current = makeSchedule({ timezone_mode: 'utc', timezone: 'America/Los_Angeles' });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'local' },
      cachedSchedule: current,
    });
    await expect(validateScheduleConfig()(ctx)).resolves.not.toThrow();
  });

  it("rejects timezone_mode='local' patch when merged shape has no timezone", async () => {
    const current = makeSchedule({ timezone_mode: 'utc', timezone: undefined });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'local' },
      cachedSchedule: current,
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/IANA timezone/);
  });

  it('rejects unknown IANA timezone on patch', async () => {
    // No cron in the payload so the IANA check is the first to fire.
    // (When a cron IS in the payload, cron-parser rejects the bad tz
    // first with "Invalid cron expression" — same net effect: rejected.)
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone: 'Not/AReal_Zone' },
      cachedSchedule: makeSchedule(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/Unknown IANA timezone/);
  });

  it('rejects invalid cron expression', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: 'not a cron',
        timezone_mode: 'utc',
        prompt: 'x',
      },
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/Invalid cron expression/);
  });

  it('rejects empty prompt', async () => {
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { prompt: '   ' },
      cachedSchedule: makeSchedule(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/Schedule prompt cannot be empty/);
  });
});

describe('ensureScheduleRunsAsCaller', () => {
  it('allows the schedule creator to patch their own schedule', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { name: 'renamed' },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-alice', role: 'member' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).not.toThrow();
  });

  it('rejects external patch attempts against schedules created by another user', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { prompt: 'do something else' },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-bob', role: 'member' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/only modify or run schedules/);
  });

  it('allows superadmins to patch schedules created by another user', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { prompt: 'ops fix' },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-admin', role: 'superadmin' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).not.toThrow();
  });

  it('rejects attempts to change created_by/run-as even by the creator', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { created_by: 'user-bob' as Schedule['created_by'] },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-alice', role: 'member' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/Cannot change/);
  });

  it('rejects attempts to change created_by/run-as even by a superadmin', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { created_by: 'user-bob' as Schedule['created_by'] },
      cachedSchedule: current,
      provider: 'rest',
      user: { user_id: 'user-admin', role: 'superadmin' },
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).toThrow(/Cannot change/);
  });

  it('allows internal scheduler/service calls', () => {
    const current = makeSchedule({ created_by: 'user-alice' as Schedule['created_by'] });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { created_by: 'user-bob' as Schedule['created_by'] },
      cachedSchedule: current,
    });

    expect(() => ensureScheduleRunsAsCaller()(ctx)).not.toThrow();
  });
});

describe('recomputeNextRunAt', () => {
  it('seeds next_run_at on create when cron is set and value is missing', async () => {
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 9 * * *',
        timezone_mode: 'utc',
        prompt: 'x',
      },
    });
    await recomputeNextRunAt()(ctx);
    expect(typeof (ctx.data as Partial<Schedule>).next_run_at).toBe('number');
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeGreaterThan(Date.now());
  });

  it('does not overwrite an explicit next_run_at on create', async () => {
    const explicit = Date.now() + 60_000;
    const ctx = makeContext({
      method: 'create',
      data: {
        cron_expression: '0 * * * *',
        timezone_mode: 'utc',
        prompt: 'x',
        next_run_at: explicit,
      },
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).toBe(explicit);
  });

  it('H1: recomputes on patch with the current schedule preloaded', async () => {
    const current = makeSchedule({ cron_expression: '0 0 * * 0', next_run_at: 1_000_000_000_000 });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
      cachedSchedule: current, // simulates ensureCurrentScheduleLoaded having run
    });
    await recomputeNextRunAt()(ctx);
    const updated = (ctx.data as Partial<Schedule>).next_run_at;
    expect(typeof updated).toBe('number');
    expect(updated).not.toBe(1_000_000_000_000);
    expect(updated).toBeGreaterThan(Date.now() - 1000);
    expect(updated).toBeLessThan(Date.now() + 6 * 60 * 1000); // within next 6 minutes
  });

  it('recomputes on timezone_mode patch', async () => {
    const current = makeSchedule({
      cron_expression: '0 9 * * *',
      timezone_mode: 'utc',
      timezone: 'America/Los_Angeles',
      next_run_at: 1_000_000_000_000,
    });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { timezone_mode: 'local' },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).not.toBe(1_000_000_000_000);
  });

  it('M2: recomputes when enabled flips false → true', async () => {
    const current = makeSchedule({
      enabled: false,
      cron_expression: '0 * * * *',
      next_run_at: 1_000_000_000_000, // stale
    });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { enabled: true },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).not.toBe(1_000_000_000_000);
  });

  it('does NOT recompute on patches that touch neither timing nor enable-toggle', async () => {
    const current = makeSchedule({ next_run_at: 1_000_000_000_000 });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { name: 'renamed', retention: 10 },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    // next_run_at was not in the incoming payload and should not be set
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });

  it('does NOT recompute when enabled flips true → false', async () => {
    const current = makeSchedule({ enabled: true, next_run_at: 1_000_000_000_000 });
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { enabled: false },
      cachedSchedule: current,
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });

  it('bails gracefully on patch with no current row cached', async () => {
    // Defensive: shouldn't happen post-ensureCurrentScheduleLoaded, but
    // the hook should not crash.
    const ctx = makeContext({
      method: 'patch',
      id: 'sched-test-0001',
      data: { cron_expression: '*/5 * * * *' },
    });
    await expect(recomputeNextRunAt()(ctx)).resolves.not.toThrow();
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });
});

describe('serial deadline validation and cursor preservation', () => {
  const serial = () =>
    makeSchedule({
      prompt: `${SERIAL_DEADLINE_PROMPT_MARKER} Run`,
      agentic_tool_config: { agentic_tool: 'codex', execution_policy: 'serial_deadline_v1' },
    });

  it('requires a compatible prompt on opt-in', async () => {
    const current = serial();
    const ctx = makeContext({ method: 'create', data: { ...current, prompt: 'Old prompt' } });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/marker/i);
  });

  it.each(['serial_deadline_v2', null, true])(
    'rejects unsupported policy %j at the server boundary',
    async (execution_policy) => {
      const current = serial();
      const ctx = makeContext({
        method: 'patch',
        cachedSchedule: current,
        data: {
          agentic_tool_config: { agentic_tool: 'codex', execution_policy },
        } as unknown as Partial<Schedule>,
      });
      await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/execution_policy/i);
    }
  );

  it('rejects overlap on a merged serial patch', async () => {
    const ctx = makeContext({
      method: 'patch',
      data: { allow_concurrent_runs: true },
      cachedSchedule: serial(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/allow_concurrent_runs/i);
  });

  it('rejects removing the marker on a merged serial patch', async () => {
    const ctx = makeContext({
      method: 'patch',
      data: { prompt: 'Old prompt' },
      cachedSchedule: serial(),
    });
    await expect(validateScheduleConfig()(ctx)).rejects.toThrow(/marker/i);
  });

  it('accepts opt-in with the default serial setting on create', async () => {
    const { allow_concurrent_runs: _ignored, ...data } = serial();
    await expect(
      validateScheduleConfig()(makeContext({ method: 'create', data }))
    ).resolves.toBeDefined();
  });

  it.each([
    { cron_expression: '0 * * * *' },
    { timezone_mode: 'local', timezone: 'America/Los_Angeles' },
    { agentic_tool_config: { agentic_tool: 'codex', execution_policy: 'serial_deadline_v1' } },
    { enabled: true },
  ] as const)('preserves the serial due cursor on unchanged config or enable %j', async (data) => {
    const current = serial();
    current.enabled = false;
    const ctx = makeContext({
      method: 'patch',
      data,
      cachedSchedule: current,
      user: { user_id: 'manual-actor' },
    });
    await recomputeNextRunAt()(ctx);
    expect((ctx.data as Partial<Schedule>).next_run_at).toBeUndefined();
  });
});
