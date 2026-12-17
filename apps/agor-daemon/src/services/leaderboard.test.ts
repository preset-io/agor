/**
 * LeaderboardService tests.
 *
 * Exercises the aggregation service end-to-end against an in-memory SQLite
 * instance. Tasks are inserted directly (bypassing the repository) because
 * `TaskRepository.create` always stamps `created_at = new Date()`, and these
 * tests need deterministic timestamps for bucketing assertions.
 */

import {
  branches,
  type Database,
  generateId,
  insert,
  isSQLiteDatabase,
  RepoRepository,
  runWithTenantDatabaseScope,
  sessions,
  sql,
  TaskRepository,
  tasks,
  taskUsageTable,
  users,
} from '@agor/core/db';
import { type SessionID, TaskStatus } from '@agor/core/types';
import { describe, expect } from 'vitest';
import { ownedDbTest as dbTest } from '../../../../packages/core/src/db/test-helpers';
import { LeaderboardService } from './leaderboard';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * A fixed base timestamp (2026-04-15T12:00:00Z) so bucketing tests can assert
 * exact day/week/month boundaries without relying on wall-clock time.
 */
const BASE_TS = new Date('2026-04-15T12:00:00.000Z').getTime();

function tsAt({
  daysOffset = 0,
  hoursOffset = 0,
}: {
  daysOffset?: number;
  hoursOffset?: number;
} = {}): Date {
  return new Date(BASE_TS + daysOffset * 86_400_000 + hoursOffset * 3_600_000);
}

async function seedUser(db: Database, id: string, name: string, email: string): Promise<void> {
  await insert(db, users)
    .values({
      user_id: id,
      created_at: new Date(),
      email,
      password: 'x',
      name,
      emoji: 'emoji',
      role: 'member',
      data: {},
    })
    .run();
}

async function seedRepoAndBranch(
  db: Database,
  opts: { slug: string; branchId: string; branchName: string; uniqueId: number }
): Promise<string> {
  const repoRepo = new RepoRepository(db);
  const repo = await repoRepo.create({
    repo_id: generateId(),
    slug: opts.slug,
    name: `Repo ${opts.slug}`,
    repo_type: 'remote' as const,
    remote_url: `https://github.com/test/${opts.slug}.git`,
    local_path: `/tmp/${opts.slug}`,
    default_branch: 'main',
  });

  await insert(db, branches)
    .values({
      branch_id: opts.branchId,
      repo_id: repo.repo_id,
      created_at: new Date(),
      created_by: 'test-user',
      primary_owner_user_id: 'test-user',
      name: opts.branchName,
      ref: 'main',
      branch_unique_id: opts.uniqueId,
      data: { path: `/tmp/${opts.slug}/wt`, git_state: { ref_at_start: 'main' } },
    })
    .run();

  return repo.repo_id;
}

async function seedSession(
  db: Database,
  opts: {
    sessionId: string;
    branchId: string;
    tool: 'claude-code' | 'codex' | 'gemini' | 'copilot';
    forkedFromSessionId?: string;
  }
): Promise<void> {
  const now = new Date();
  await insert(db, sessions)
    .values({
      session_id: opts.sessionId,
      created_at: now,
      updated_at: now,
      status: 'idle',
      agentic_tool: opts.tool,
      branch_id: opts.branchId,
      forked_from_session_id: opts.forkedFromSessionId,
      created_by: 'test-user',
      data: { genealogy: { children: [] }, contextFiles: [], tasks: [], git_state: {} },
    })
    .run();
}

async function seedTask(
  db: Database,
  opts: {
    taskId?: string;
    sessionId: string;
    createdBy: string;
    createdAt: Date;
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd?: number;
    durationMs?: number;
    completedAt?: Date;
    /** Omit normalized_sdk_response, as for a stopped task that reported no usage. */
    noUsage?: boolean;
    status?: TaskStatus;
  }
): Promise<void> {
  const data = {
    description: 'test',
    full_prompt: 'test',
    message_range: { start_index: 0, end_index: 0, start_timestamp: opts.createdAt.toISOString() },
    git_state: { ref_at_start: 'main', sha_at_start: 'abc' },
    model: opts.model,
    duration_ms: opts.durationMs,
    ...(opts.noUsage
      ? {}
      : {
          normalized_sdk_response: {
            tokenUsage: {
              inputTokens: opts.inputTokens,
              outputTokens: opts.outputTokens,
              totalTokens: opts.inputTokens + opts.outputTokens,
            },
            costUsd: opts.costUsd,
            durationMs: opts.durationMs,
          },
        }),
  };

  await insert(db, tasks)
    .values({
      task_id: opts.taskId ?? generateId(),
      session_id: opts.sessionId,
      created_at: opts.createdAt,
      completed_at: opts.completedAt,
      status: opts.status ?? TaskStatus.COMPLETED,
      created_by: opts.createdBy,
      data,
    })
    .run();
}

/**
 * Seed a canonical dataset used across several tests:
 *
 * - 2 users (alice, bob)
 * - 1 repo / 1 branch (simplifies most assertions)
 * - 2 sessions, one claude-code (alice) and one codex (bob)
 * - 4 tasks spanning 3 consecutive days (Apr 15, 16, 17) on 2 models
 */
async function seedCanonicalDataset(db: Database): Promise<{
  aliceId: string;
  bobId: string;
  branchId: string;
  claudeSessionId: string;
  codexSessionId: string;
}> {
  const aliceId = 'user-alice';
  const bobId = 'user-bob';
  const branchId = 'wt-main';
  const claudeSessionId = 'sess-claude';
  const codexSessionId = 'sess-codex';

  await seedUser(db, aliceId, 'Alice', 'alice@example.com');
  await seedUser(db, bobId, 'Bob', 'bob@example.com');
  await seedRepoAndBranch(db, {
    slug: 'main',
    branchId,
    branchName: 'main-wt',
    uniqueId: 1,
  });
  await seedSession(db, { sessionId: claudeSessionId, branchId, tool: 'claude-code' });
  await seedSession(db, { sessionId: codexSessionId, branchId, tool: 'codex' });

  // Alice / claude-code / sonnet — 2 tasks on Apr 15 (same day)
  await seedTask(db, {
    sessionId: claudeSessionId,
    createdBy: aliceId,
    createdAt: tsAt({ daysOffset: 0, hoursOffset: 0 }),
    model: 'claude-sonnet-4-6',
    inputTokens: 1000,
    outputTokens: 500,
    costUsd: 0.1,
    durationMs: 2000,
  });
  await seedTask(db, {
    sessionId: claudeSessionId,
    createdBy: aliceId,
    createdAt: tsAt({ daysOffset: 0, hoursOffset: 2 }),
    model: 'claude-sonnet-4-6',
    inputTokens: 2000,
    outputTokens: 1000,
    costUsd: 0.2,
    durationMs: 3000,
  });
  // Alice / claude-code / opus — Apr 16
  await seedTask(db, {
    sessionId: claudeSessionId,
    createdBy: aliceId,
    createdAt: tsAt({ daysOffset: 1 }),
    model: 'claude-opus-4-6',
    inputTokens: 4000,
    outputTokens: 2000,
    costUsd: 0.6,
    durationMs: 5000,
  });
  // Bob / codex / gpt-5 — Apr 17
  await seedTask(db, {
    sessionId: codexSessionId,
    createdBy: bobId,
    createdAt: tsAt({ daysOffset: 2 }),
    model: 'gpt-5',
    inputTokens: 800,
    outputTokens: 200,
    costUsd: 0.05,
    durationMs: 1000,
  });

  return { aliceId, bobId, branchId, claudeSessionId, codexSessionId };
}

// ---------------------------------------------------------------------------
// Backward compatibility
// ---------------------------------------------------------------------------

describe('LeaderboardService backward compatibility', () => {
  dbTest('legacy user/branch/repo groupBy returns the same row shape', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find();

    expect(result.limit).toBe(50);
    expect(result.offset).toBe(0);
    expect(result.data.length).toBeGreaterThan(0);

    for (const row of result.data) {
      // Legacy fields still present
      expect(row.userId).toBeDefined();
      expect(row.branchId).toBeDefined();
      expect(row.repoId).toBeDefined();
      expect(typeof row.totalTokens).toBe('number');
      expect(typeof row.totalCost).toBe('number');
      expect(typeof row.taskCount).toBe('number');
      // No bucket field by default
      expect(row.bucket).toBeUndefined();
      // No model/tool fields since neither was requested
      expect(row.model).toBeUndefined();
      expect(row.tool).toBeUndefined();
    }
  });

  dbTest('totalTokens still sums normalized totalTokens', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'user' } });
    const alice = result.data.find((r) => r.userId === 'user-alice');
    expect(alice).toBeDefined();
    // Alice: (1000+500) + (2000+1000) + (4000+2000) = 10500
    expect(alice?.totalTokens).toBe(10_500);
    // New split metrics
    expect(alice?.totalInputTokens).toBe(7_000);
    expect(alice?.totalOutputTokens).toBe(3_500);
  });
});

// ---------------------------------------------------------------------------
// New dimensions
// ---------------------------------------------------------------------------

describe('LeaderboardService dimensions', () => {
  dbTest('groupBy: "model" returns one row per distinct model', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'model' } });
    const modelNames = new Set(result.data.map((r) => r.model));
    expect(modelNames).toEqual(new Set(['claude-sonnet-4-6', 'claude-opus-4-6', 'gpt-5']));

    // Sonnet row aggregates both Apr 15 tasks
    const sonnet = result.data.find((r) => r.model === 'claude-sonnet-4-6');
    expect(sonnet?.taskCount).toBe(2);
    expect(sonnet?.totalTokens).toBe(4_500);
    expect(sonnet?.totalInputTokens).toBe(3_000);
    expect(sonnet?.totalOutputTokens).toBe(1_500);
  });

  dbTest('groupBy: "tool" returns one row per agentic tool', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'tool' } });
    const tools = new Set(result.data.map((r) => r.tool));
    expect(tools).toEqual(new Set(['claude-code', 'codex']));

    const claude = result.data.find((r) => r.tool === 'claude-code');
    expect(claude?.taskCount).toBe(3);
    expect(claude?.sessionCount).toBe(1);

    const codex = result.data.find((r) => r.tool === 'codex');
    expect(codex?.taskCount).toBe(1);
    expect(codex?.sessionCount).toBe(1);
  });

  dbTest('groupBy: "user,model" returns rows keyed by both fields', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'user,model' } });
    // Alice has 2 models, Bob has 1
    expect(result.data).toHaveLength(3);
    for (const row of result.data) {
      expect(row.userId).toBeDefined();
      expect(row.model).toBeDefined();
    }
    const aliceOpus = result.data.find(
      (r) => r.userId === 'user-alice' && r.model === 'claude-opus-4-6'
    );
    expect(aliceOpus?.totalTokens).toBe(6_000);
  });
});

// ---------------------------------------------------------------------------
// New metrics
// ---------------------------------------------------------------------------

describe('LeaderboardService metrics', () => {
  dbTest('sessionCount reflects distinct sessions per group', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'user' } });
    // Alice used 1 session (claude), Bob used 1 (codex)
    const alice = result.data.find((r) => r.userId === 'user-alice');
    const bob = result.data.find((r) => r.userId === 'user-bob');
    expect(alice?.sessionCount).toBe(1);
    expect(bob?.sessionCount).toBe(1);
  });

  dbTest('totalDurationMs sums normalized durationMs per group', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'user' } });
    const alice = result.data.find((r) => r.userId === 'user-alice');
    // Alice durations: 2000 + 3000 + 5000 = 10_000
    expect(alice?.totalDurationMs).toBe(10_000);
  });
});

// ---------------------------------------------------------------------------
// Bucketing
// ---------------------------------------------------------------------------

describe('LeaderboardService bucketing', () => {
  dbTest('bucket: "day" emits one row per day and orders chronologically', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { bucket: 'day', groupBy: '' } });
    // 3 distinct days: Apr 15, 16, 17
    expect(result.data).toHaveLength(3);
    // Chronological order
    expect(result.data[0].bucket).toBe('2026-04-15T00:00:00.000Z');
    expect(result.data[1].bucket).toBe('2026-04-16T00:00:00.000Z');
    expect(result.data[2].bucket).toBe('2026-04-17T00:00:00.000Z');
    // Apr 15 aggregates the two sonnet tasks
    expect(result.data[0].taskCount).toBe(2);
    expect(result.data[0].totalTokens).toBe(4_500);
  });

  dbTest('bucket combined with groupBy:user returns per-user-per-day rows', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { bucket: 'day', groupBy: 'user' } });
    // Alice has tasks on 2 days, Bob on 1 → 3 rows total
    expect(result.data).toHaveLength(3);
    // First chronologically is Alice on Apr 15
    expect(result.data[0].bucket).toBe('2026-04-15T00:00:00.000Z');
    expect(result.data[0].userId).toBe('user-alice');

    // Each row has bucket + user dimension
    for (const row of result.data) {
      expect(row.bucket).toBeDefined();
      expect(row.userId).toBeDefined();
    }
  });

  dbTest('bucket: "month" collapses all fixture rows into one bucket', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { bucket: 'month', groupBy: '' } });
    expect(result.data).toHaveLength(1);
    expect(result.data[0].bucket).toBe('2026-04-01T00:00:00.000Z');
    expect(result.data[0].taskCount).toBe(4);
  });

  dbTest('invalid bucket value rejects with a clear error', async ({ db }) => {
    const service = new LeaderboardService(db);
    await expect(service.find({ query: { bucket: 'year' as never } })).rejects.toThrow(
      /Invalid bucket/
    );
  });

  dbTest('bucket: "week" groups Mon-Sun (ISO) into one row', async ({ db }) => {
    // Apr 13 2026 is a Monday. Apr 15/16/17 all fall into that week; Apr 20 is
    // the start of the next week. We explicitly span the Sun→Mon boundary to
    // verify the ISO-Monday truncation.
    const aliceId = 'user-alice';
    const branchId = 'wt-main';
    const claudeSessionId = 'sess-claude';

    await seedUser(db, aliceId, 'Alice', 'alice@example.com');
    await seedRepoAndBranch(db, {
      slug: 'main',
      branchId,
      branchName: 'main-wt',
      uniqueId: 1,
    });
    await seedSession(db, { sessionId: claudeSessionId, branchId, tool: 'claude-code' });

    // Monday Apr 13
    await seedTask(db, {
      sessionId: claudeSessionId,
      createdBy: aliceId,
      createdAt: new Date('2026-04-13T10:00:00.000Z'),
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.01,
      durationMs: 1000,
    });
    // Sunday Apr 19 (still in the Apr 13 ISO week)
    await seedTask(db, {
      sessionId: claudeSessionId,
      createdBy: aliceId,
      createdAt: new Date('2026-04-19T23:30:00.000Z'),
      model: 'claude-sonnet-4-6',
      inputTokens: 200,
      outputTokens: 100,
      costUsd: 0.02,
      durationMs: 2000,
    });
    // Monday Apr 20 (next ISO week)
    await seedTask(db, {
      sessionId: claudeSessionId,
      createdBy: aliceId,
      createdAt: new Date('2026-04-20T09:00:00.000Z'),
      model: 'claude-sonnet-4-6',
      inputTokens: 300,
      outputTokens: 150,
      costUsd: 0.03,
      durationMs: 3000,
    });

    const service = new LeaderboardService(db);
    const result = await service.find({ query: { bucket: 'week', groupBy: '' } });

    expect(result.data).toHaveLength(2);
    expect(result.data[0].bucket).toBe('2026-04-13T00:00:00.000Z');
    expect(result.data[0].taskCount).toBe(2);
    expect(result.data[1].bucket).toBe('2026-04-20T00:00:00.000Z');
    expect(result.data[1].taskCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Value filters
// ---------------------------------------------------------------------------

describe('LeaderboardService value filters', () => {
  dbTest('accepts scalar and array filters for slice-and-dice queries', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({
      query: {
        userId: ['user-alice', 'user-bob'],
        tool: 'claude-code',
        model: ['claude-sonnet-4-6', 'claude-opus-4-6'],
        groupBy: 'user,model',
      },
    });

    expect(result.data).toHaveLength(2);
    expect(new Set(result.data.map((row) => row.userId))).toEqual(new Set(['user-alice']));
    expect(new Set(result.data.map((row) => row.model))).toEqual(
      new Set(['claude-sonnet-4-6', 'claude-opus-4-6'])
    );
  });

  dbTest('supports plural aliases and comma-separated values for filters', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({
      query: {
        userIds: 'user-alice,user-bob',
        tools: ['codex'],
        groupBy: 'user,tool',
      },
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].userId).toBe('user-bob');
    expect(result.data[0].tool).toBe('codex');
  });
});

// ---------------------------------------------------------------------------
// Date filters
// ---------------------------------------------------------------------------

describe('LeaderboardService date filters', () => {
  dbTest('startDate/endDate bound the result set', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    // Include only Apr 16 (the opus task)
    const result = await service.find({
      query: {
        startDate: '2026-04-16T00:00:00.000Z',
        endDate: '2026-04-16T23:59:59.999Z',
        groupBy: 'model',
      },
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].model).toBe('claude-opus-4-6');
    expect(result.data[0].taskCount).toBe(1);
  });

  dbTest('invalid startDate rejects with a clear error', async ({ db }) => {
    const service = new LeaderboardService(db);
    await expect(service.find({ query: { startDate: 'not-a-date' } })).rejects.toThrow(
      /Invalid startDate/
    );
  });
});

// ---------------------------------------------------------------------------
// Session-cumulative usage
// ---------------------------------------------------------------------------

/**
 * Claude Code stores the session's running cost on every task, and Codex its
 * running cost and token counters, so summing them across a session's tasks
 * over-counts. Gemini and Copilot store each task's own usage.
 */
describe('LeaderboardService session-cumulative usage', () => {
  const userId = 'usage-user';
  const branchId = 'wt-main';
  const seeded = new WeakSet<Database>();

  async function seedOneSession(
    db: Database,
    tool: 'claude-code' | 'codex' | 'gemini' | 'copilot',
    sessionId = `sess-${tool}`,
    forkedFromSessionId?: string
  ): Promise<string> {
    if (!seeded.has(db)) {
      seeded.add(db);
      await seedUser(db, userId, 'Usage user', 'usage@example.invalid');
      await seedRepoAndBranch(db, { slug: 'main', branchId, branchName: 'main-wt', uniqueId: 1 });
    }
    await seedSession(db, { sessionId, branchId, tool, forkedFromSessionId });
    return sessionId;
  }

  async function seedSeries(
    db: Database,
    sessionId: string,
    rows: Array<{ costUsd?: number; inputTokens?: number; outputTokens?: number } | 'no-usage'>,
    model = 'claude-sonnet-4-6',
    firstDay = 0
  ): Promise<void> {
    for (const [index, row] of rows.entries()) {
      await seedTask(db, {
        sessionId,
        createdBy: userId,
        createdAt: tsAt({ daysOffset: firstDay + index }),
        completedAt: tsAt({ daysOffset: firstDay + index, hoursOffset: 1 }),
        model,
        inputTokens: row === 'no-usage' ? 0 : (row.inputTokens ?? 0),
        outputTokens: row === 'no-usage' ? 0 : (row.outputTokens ?? 0),
        costUsd: row === 'no-usage' ? undefined : row.costUsd,
        noUsage: row === 'no-usage',
      });
    }
  }

  async function totals(db: Database, query: Record<string, unknown> = {}) {
    const result = await new LeaderboardService(db).find({ query: { groupBy: 'tool', ...query } });
    return result.data;
  }

  dbTest('SQLite indexes fork baselines instead of scanning them per task', async ({ db }) => {
    const parent = await seedOneSession(db, 'codex', 'plan-parent');
    await seedSeries(db, parent, [{ costUsd: 1 }, { costUsd: 2 }]);
    const fork = await seedOneSession(db, 'codex', 'plan-fork', parent);
    await seedSeries(db, fork, [{ costUsd: 3 }], 'test-model', 3);
    if (!isSQLiteDatabase(db)) throw new Error('Expected SQLite');
    // Pin all callers: leaderboard admission and session/task usage lookups.
    for (const options of [
      {},
      { sessionId: fork as SessionID },
      { matchingSessionIds: sql`SELECT session_id FROM sessions` },
    ]) {
      const usage = taskUsageTable(db, options);
      const plan = await db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN SELECT * FROM ${usage}`);
      const details = plan.map((row) => row.detail).join('\n');
      expect(details).not.toMatch(/SCAN fork_baselines/);
      expect(details).toMatch(/SEARCH fork_baselines USING AUTOMATIC.*INDEX/);
    }
  });

  for (const tool of ['claude-code', 'codex', 'gemini', 'copilot'] as const) {
    dbTest(`${tool} single-task cost uses the same baselines as aggregates`, async ({ db }) => {
      const sessionId = await seedOneSession(db, tool);
      await seedSeries(db, sessionId, [
        { costUsd: 1 },
        { costUsd: 3 },
        'no-usage',
        { costUsd: 0 },
        { costUsd: 0.5 },
        { costUsd: 1.5 },
      ]);
      const repo = new TaskRepository(db);
      const rows = await repo.findBySession(sessionId as SessionID);
      rows.sort((a, b) => a.completed_at!.localeCompare(b.completed_at!));
      const costs = await Promise.all(
        rows.map((task) => repo.getTaskCost(task.task_id, task.session_id))
      );
      expect(costs).toEqual(
        tool === 'codex' || tool === 'claude-code' ? [1, 2, 0, 0, 0.5, 1] : [1, 3, 0, 0, 0.5, 1.5]
      );
      const other = await seedOneSession(db, tool, `other-${tool}`);
      expect(await repo.getTaskCost(rows[1]!.task_id, other as SessionID)).toBe(0);
    });
  }

  dbTest('claude-code cumulative cost 1, 2, 3 counts 3', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'claude-code');
    await seedSeries(db, sessionId, [{ costUsd: 1 }, { costUsd: 2 }, { costUsd: 3 }]);

    const [row] = await totals(db);
    expect(row?.totalCost).toBeCloseTo(3, 10);
    expect(row?.taskCount).toBe(3);
  });

  dbTest('a drop is a reset to a new baseline: 1, 2, 0.5 counts 2.5', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'claude-code');
    await seedSeries(db, sessionId, [{ costUsd: 1 }, { costUsd: 2 }, { costUsd: 0.5 }]);

    const [row] = await totals(db);
    expect(row?.totalCost).toBeCloseTo(2.5, 10);
  });

  dbTest('a task without usage does not reset the baseline', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'claude-code');
    await seedSeries(db, sessionId, [{ costUsd: 1 }, 'no-usage', { costUsd: 0 }, { costUsd: 3 }]);

    const [row] = await totals(db);
    expect(row?.totalCost).toBeCloseTo(3, 10);
    expect(row?.taskCount).toBe(4);
  });

  dbTest('each session keeps its own baseline', async ({ db }) => {
    const first = await seedOneSession(db, 'claude-code', 'sess-claude-1');
    const second = await seedOneSession(db, 'claude-code', 'sess-claude-2');
    await seedSeries(db, first, [{ costUsd: 1 }, { costUsd: 4 }]);
    await seedSeries(db, second, [{ costUsd: 2 }, { costUsd: 3 }]);

    const [row] = await totals(db);
    expect(row?.totalCost).toBeCloseTo(7, 10);
    expect(row?.sessionCount).toBe(2);
  });

  dbTest('a fork starts from the parent total at the time it ran', async ({ db }) => {
    const parent = await seedOneSession(db, 'claude-code', 'sess-parent');
    const fork = await seedOneSession(db, 'claude-code', 'sess-fork', parent);
    // Parent: days 0-1 reach 2, day 3 reaches 4.
    await seedSeries(db, parent, [{ costUsd: 1 }, { costUsd: 2 }]);
    await seedSeries(db, parent, [{ costUsd: 4 }], 'claude-sonnet-4-6', 3);
    // Fork runs on day 2, so it inherits the parent's 2 and adds 0.5, then 0.5.
    await seedSeries(db, fork, [{ costUsd: 2.5 }, { costUsd: 3 }], 'claude-sonnet-4-6', 2);

    const [row] = await totals(db);
    // Parent 4 + fork 1.
    expect(row?.totalCost).toBeCloseTo(5, 10);
  });

  for (const tool of ['claude-code', 'codex'] as const) {
    dbTest(
      `${tool}: a fork keeps its first execution baseline across missing usage`,
      async ({ db }) => {
        const parent = await seedOneSession(db, tool, 'sess-parent');
        const fork = await seedOneSession(db, tool, 'sess-fork', parent);
        await seedSeries(db, parent, [{ costUsd: 2, inputTokens: 200 }]);
        await seedTask(db, {
          sessionId: fork,
          createdBy: userId,
          createdAt: tsAt({ daysOffset: -1 }),
          model: 'model',
          inputTokens: 0,
          outputTokens: 0,
          noUsage: true,
          status: TaskStatus.QUEUED,
        });
        await seedSeries(db, fork, ['no-usage'], 'model', 1);
        await seedSeries(db, parent, [{ costUsd: 4, inputTokens: 400 }], 'model', 2);
        await seedSeries(
          db,
          fork,
          [
            { costUsd: 2.5, inputTokens: 250 },
            { costUsd: 3, inputTokens: 300 },
          ],
          'model',
          3
        );
        expect.soft((await totals(db))[0]?.totalCost).toBeCloseTo(5, 10);
        const usage = await new TaskRepository(db).getSessionUsage(fork as SessionID);
        expect.soft(usage.cost).toBeCloseTo(1, 10);
        expect.soft(usage.input).toBe(tool === 'codex' ? 100 : 550);
      }
    );
  }

  dbTest(
    'a fork inherits the latest positive report independently for each metric',
    async ({ db }) => {
      const parent = await seedOneSession(db, 'codex', 'sess-parent');
      const fork = await seedOneSession(db, 'codex', 'sess-fork', parent);
      await seedSeries(db, parent, [
        { costUsd: 3, inputTokens: 200, outputTokens: 20 },
        { costUsd: 2, inputTokens: 0, outputTokens: 0 },
        { costUsd: 0, inputTokens: 300, outputTokens: 0 },
      ]);
      await seedSeries(
        db,
        fork,
        [{ costUsd: 2.5, inputTokens: 350, outputTokens: 25 }],
        'model',
        3
      );
      await seedSeries(
        db,
        parent,
        [{ costUsd: 9, inputTokens: 900, outputTokens: 90 }],
        'model',
        4
      );
      const usage = await new TaskRepository(db).getSessionUsage(fork as SessionID);
      expect(usage.cost).toBeCloseTo(0.5, 10);
      expect(usage.input).toBe(50);
      expect(usage.output).toBe(5);
    }
  );

  dbTest(
    'a fork includes the last parent report completed exactly at its start',
    async ({ db }) => {
      const parent = await seedOneSession(db, 'codex', 'sess-parent');
      const fork = await seedOneSession(db, 'codex', 'sess-fork', parent);
      // Equal completion times must still use task ID to pick the final report.
      // Fixed IDs: generated ones have no defined order within a millisecond.
      for (const [taskId, costUsd] of [
        ['01960000-0000-7000-8000-000000000001', 2],
        ['01960000-0000-7000-8000-000000000002', 3],
      ] as const) {
        await seedTask(db, {
          taskId,
          sessionId: parent,
          createdBy: userId,
          createdAt: tsAt(),
          completedAt: tsAt({ daysOffset: 1 }),
          model: 'model',
          inputTokens: 0,
          outputTokens: 0,
          costUsd,
        });
      }
      await seedSeries(db, fork, [{ costUsd: 3.5 }], 'model', 1);
      expect((await new TaskRepository(db).getSessionUsage(fork as SessionID)).cost).toBeCloseTo(
        0.5,
        10
      );
    }
  );

  dbTest('a fork that starts below the parent total counts in full', async ({ db }) => {
    const parent = await seedOneSession(db, 'claude-code', 'sess-parent');
    const fork = await seedOneSession(db, 'claude-code', 'sess-fork', parent);
    await seedSeries(db, parent, [{ costUsd: 5 }]);
    await seedSeries(db, fork, [{ costUsd: 0.3 }, { costUsd: 0.4 }], 'claude-sonnet-4-6', 1);

    const [row] = await totals(db);
    expect(row?.totalCost).toBeCloseTo(5.4, 10);
  });

  dbTest('tasks are ordered by completion, not by queue admission', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'claude-code');
    // Admitted in one order, run in the other (the queue was reordered).
    await seedTask(db, {
      sessionId,
      createdBy: userId,
      createdAt: tsAt({ hoursOffset: 0 }),
      completedAt: tsAt({ hoursOffset: 3 }),
      model: 'claude-sonnet-4-6',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 5,
    });
    await seedTask(db, {
      sessionId,
      createdBy: userId,
      createdAt: tsAt({ hoursOffset: 1 }),
      completedAt: tsAt({ hoursOffset: 2 }),
      model: 'claude-sonnet-4-6',
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 2,
    });

    const [row] = await totals(db);
    expect(row?.totalCost).toBeCloseTo(5, 10);
  });

  dbTest('a date window counts only the spend inside it', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'claude-code');
    await seedSeries(db, sessionId, [{ costUsd: 1 }, { costUsd: 2 }, { costUsd: 3.5 }]);

    const [row] = await totals(db, { startDate: tsAt({ daysOffset: 1 }).toISOString() });
    // Day 1 adds 1 (2 - 1) and day 2 adds 1.5 (3.5 - 2); day 0 is outside.
    expect(row?.totalCost).toBeCloseTo(2.5, 10);
    expect(row?.taskCount).toBe(2);
  });

  for (const tool of ['claude-code', 'codex'] as const) {
    dbTest(
      `${tool}: a windowed fork inherits from a parent entirely before the window`,
      async ({ db }) => {
        const parent = await seedOneSession(db, tool, 'sess-parent');
        const fork = await seedOneSession(db, tool, 'sess-fork', parent);
        await seedSeries(db, parent, [{ costUsd: 1 }, { costUsd: 2 }]);
        await seedSeries(db, fork, [{ costUsd: 2.5 }, { costUsd: 3 }], 'model', 2);

        const startDate = tsAt({ daysOffset: 2 }).toISOString();
        const [full] = await totals(db, { startDate });
        expect(full?.totalCost).toBeCloseTo(1, 10);
        expect(full?.taskCount).toBe(2);
        // The inclusive end edge keeps only the first fork task, not its parent.
        const [edge] = await totals(db, { startDate, endDate: startDate });
        expect(edge?.totalCost).toBeCloseTo(0.5, 10);
        expect(edge?.taskCount).toBe(1);
      }
    );
  }

  for (const filter of ['user', 'model'] as const) {
    dbTest(`${filter} filters preserve earlier tasks in the session baseline`, async ({ db }) => {
      const sessionId = await seedOneSession(db, 'claude-code');
      await seedTask(db, {
        sessionId,
        createdBy: 'test-user',
        createdAt: tsAt(),
        model: 'earlier-model',
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 2,
      });
      await seedSeries(db, sessionId, [{ costUsd: 3 }], 'selected-model', 1);
      const [row] = await totals(db, filter === 'user' ? { userId } : { model: 'selected-model' });
      expect(row?.totalCost).toBeCloseTo(1, 10);
      expect(row?.taskCount).toBe(1);
    });
  }

  dbTest('claude-code tokens are per task and stay summed', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'claude-code');
    await seedSeries(db, sessionId, [
      { costUsd: 1, inputTokens: 100, outputTokens: 10 },
      { costUsd: 2, inputTokens: 50, outputTokens: 5 },
    ]);

    const [row] = await totals(db);
    expect(row?.totalInputTokens).toBe(150);
    expect(row?.totalOutputTokens).toBe(15);
    expect(row?.totalTokens).toBe(165);
    expect(row?.totalCost).toBeCloseTo(2, 10);
  });

  dbTest('codex cumulative tokens and cost follow the same rule', async ({ db }) => {
    const sessionId = await seedOneSession(db, 'codex');
    await seedSeries(
      db,
      sessionId,
      [
        { costUsd: 1, inputTokens: 100, outputTokens: 10 },
        { costUsd: 2, inputTokens: 250, outputTokens: 30 },
        { costUsd: 3, inputTokens: 400, outputTokens: 40 },
        // Reset: a fresh Codex thread starts a new running total.
        { costUsd: 0.5, inputTokens: 60, outputTokens: 6 },
      ],
      'gpt-5'
    );

    const [row] = await totals(db);
    expect(row?.totalInputTokens).toBe(460);
    expect(row?.totalOutputTokens).toBe(46);
    expect(row?.totalTokens).toBe(506);
    expect(row?.totalCost).toBeCloseTo(3.5, 10);
  });

  dbTest('a per-task tool (gemini, copilot) stays summed', async ({ db }) => {
    const gemini = await seedOneSession(db, 'gemini');
    const copilot = await seedOneSession(db, 'copilot');
    const perTask = [
      { costUsd: 1, inputTokens: 100, outputTokens: 10 },
      { costUsd: 2, inputTokens: 50, outputTokens: 5 },
      { costUsd: 3, inputTokens: 200, outputTokens: 20 },
    ];
    await seedSeries(db, gemini, perTask, 'gemini-2.5-pro');
    await seedSeries(db, copilot, perTask, 'gpt-5');

    for (const tool of ['gemini', 'copilot']) {
      const row = (await totals(db)).find((r) => r.tool === tool);
      expect(row?.totalCost).toBeCloseTo(6, 10);
      expect(row?.totalInputTokens).toBe(350);
      expect(row?.totalOutputTokens).toBe(35);
      expect(row?.totalTokens).toBe(385);
    }
  });

  dbTest('sorting by cost uses the corrected totals', async ({ db }) => {
    const claude = await seedOneSession(db, 'claude-code');
    const gemini = await seedOneSession(db, 'gemini');
    // Summed, claude would be 1 + 2 + 3 = 6 and sort above gemini's 4.
    await seedSeries(db, claude, [{ costUsd: 1 }, { costUsd: 2 }, { costUsd: 3 }]);
    await seedSeries(db, gemini, [{ costUsd: 2 }, { costUsd: 2 }], 'gemini-2.5-pro');

    const rows = await totals(db, { sortBy: 'cost', sortOrder: 'desc' });
    expect(rows.map((r) => r.tool)).toEqual(['gemini', 'claude-code']);
  });
});

// ---------------------------------------------------------------------------
// Legacy / partial rows
// ---------------------------------------------------------------------------

describe('LeaderboardService legacy rows', () => {
  dbTest('tasks without normalized_sdk_response contribute 0 and still count', async ({ db }) => {
    const aliceId = 'user-alice';
    const branchId = 'wt-main';
    const claudeSessionId = 'sess-claude';

    await seedUser(db, aliceId, 'Alice', 'alice@example.com');
    await seedRepoAndBranch(db, {
      slug: 'main',
      branchId,
      branchName: 'main-wt',
      uniqueId: 1,
    });
    await seedSession(db, { sessionId: claudeSessionId, branchId, tool: 'claude-code' });

    // Legacy task: no normalized_sdk_response at all, only top-level duration_ms
    await insert(db, tasks)
      .values({
        task_id: generateId(),
        session_id: claudeSessionId,
        created_at: new Date('2026-04-15T12:00:00.000Z'),
        status: TaskStatus.COMPLETED,
        created_by: aliceId,
        data: {
          description: 'legacy',
          full_prompt: 'legacy',
          message_range: {
            start_index: 0,
            end_index: 0,
            start_timestamp: '2026-04-15T12:00:00.000Z',
          },
          git_state: { ref_at_start: 'main', sha_at_start: 'abc' },
          model: 'claude-sonnet-4-6',
          duration_ms: 1500,
          // normalized_sdk_response intentionally absent
        },
      })
      .run();

    const service = new LeaderboardService(db);
    const result = await service.find({ query: { groupBy: 'user' } });

    const alice = result.data.find((r) => r.userId === aliceId);
    expect(alice).toBeDefined();
    expect(alice?.taskCount).toBe(1);
    // Token/cost are absent → 0, duration falls back to top-level duration_ms
    expect(alice?.totalTokens).toBe(0);
    expect(alice?.totalInputTokens).toBe(0);
    expect(alice?.totalOutputTokens).toBe(0);
    expect(alice?.totalCost).toBe(0);
    expect(alice?.totalDurationMs).toBe(1500);
  });
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe('LeaderboardService input validation', () => {
  dbTest('unknown groupBy dimension rejects with a clear error', async ({ db }) => {
    const service = new LeaderboardService(db);
    await expect(service.find({ query: { groupBy: 'user,wombat' } })).rejects.toThrow(
      /Invalid groupBy dimension/
    );
  });

  dbTest('normalizes string pagination params and caps large limits', async ({ db }) => {
    await seedCanonicalDataset(db);
    const service = new LeaderboardService(db);

    const result = await service.find({ query: { groupBy: 'user', limit: '50000', offset: '1' } });

    expect(result.limit).toBe(10_000);
    expect(result.offset).toBe(1);
  });
});

// Explicit opt-in: keep a 30k-row timing regression out of ordinary unit runs.
dbTest.skipIf(process.env.AGOR_RUN_LEADERBOARD_BENCHMARK !== '1')(
  'a last-day filter reduces work on 30k tasks',
  async ({ db }) => {
    const { benchmarkLeaderboard } = await import('./leaderboard.benchmark-fixture');
    await runWithTenantDatabaseScope(db, `benchmark-${generateId()}`, benchmarkLeaderboard);
  },
  180_000
);

dbTest.skipIf(process.env.AGOR_RUN_LEADERBOARD_FORK_BENCHMARK !== '1')(
  'many forks share one extracted parent history',
  async ({ db }) => {
    const { benchmarkForkLeaderboard } = await import('./leaderboard.benchmark-fixture');
    await runWithTenantDatabaseScope(db, `benchmark-${generateId()}`, benchmarkForkLeaderboard);
  },
  180_000
);
