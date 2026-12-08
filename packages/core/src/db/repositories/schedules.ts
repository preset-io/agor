/**
 * Schedule Repository
 *
 * Type-safe CRUD operations for the first-class `schedules` table.
 */

import type {
  BranchID,
  PersistedScheduleAgenticToolConfig,
  Schedule,
  ScheduleID,
  SessionID,
  Task,
  TimezoneMode,
  UUID,
} from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { and, asc, desc, eq, gt, isNull, like, lte, ne, or, sql } from 'drizzle-orm';
import { normalizeScheduleAgenticToolDefaultReference } from '../../config/schedule-agentic-tool-config';
import { generateId } from '../../lib/ids';
import { lockBranchForAdmission } from '../branch-admission';
import type { Database } from '../client';
import {
  deleteFrom,
  insert,
  isPostgresDatabase,
  jsonExtract,
  lockRowForUpdate,
  runDatabaseTransaction,
  select,
  txAsDb,
  update,
} from '../database-wrapper';
import {
  branches,
  type ScheduleInsert,
  type ScheduleRow,
  schedules,
  sessions,
  type TaskRow,
  tasks,
} from '../schema';
import {
  attachHiddenTenant,
  type BaseRepository,
  EntityNotFoundError,
  RESOLVE_SHORT_ID_FETCH_LIMIT,
  RepositoryError,
  resolveByShortIdPrefix,
} from './base';
import { visibleBranchAccessCondition } from './branch-access';
import { deepMerge } from './merge-utils';

export interface DueScheduleRef {
  schedule_id: ScheduleID;
  tenant_id?: string;
}

export class ScheduleRepository implements BaseRepository<Schedule, Partial<Schedule>> {
  constructor(private db: Database) {}

  /**
   * Convert database row to Schedule type.
   *
   * `agentic_tool_config` round-trips through JSON: on Postgres it's
   * already an object (jsonb); on SQLite it's a string we parse here.
   */
  private rowToSchedule(row: ScheduleRow): Schedule {
    const storedConfig =
      typeof row.agentic_tool_config === 'string'
        ? (JSON.parse(row.agentic_tool_config) as PersistedScheduleAgenticToolConfig)
        : (row.agentic_tool_config as PersistedScheduleAgenticToolConfig);
    const config: PersistedScheduleAgenticToolConfig = {
      ...storedConfig,
      preset_id:
        (row.agentic_tool_preset_id as PersistedScheduleAgenticToolConfig['preset_id']) ??
        storedConfig.preset_id,
    };

    return attachHiddenTenant(
      {
        schedule_id: row.schedule_id as ScheduleID,
        branch_id: row.branch_id as BranchID,
        name: row.name,
        description: row.description ?? undefined,
        cron_expression: row.cron_expression,
        timezone_mode: row.timezone_mode as TimezoneMode,
        timezone: row.timezone ?? undefined,
        prompt: row.prompt,
        agentic_tool_config: config,
        mcp_server_ids: row.mcp_server_ids ?? undefined,
        enabled: Boolean(row.enabled),
        allow_concurrent_runs: Boolean(row.allow_concurrent_runs),
        retention: row.retention,
        last_run_at: row.last_run_at ?? undefined,
        last_run_session_id: (row.last_run_session_id as SessionID | null) ?? undefined,
        next_run_at: row.next_run_at ?? undefined,
        created_at: new Date(row.created_at).toISOString(),
        updated_at: new Date(row.updated_at).toISOString(),
        created_by: row.created_by as UUID,
      },
      row
    );
  }

  private scheduleToInsert(s: Partial<Schedule>): ScheduleInsert {
    const now = Date.now();
    const scheduleId = (s.schedule_id ?? (generateId() as ScheduleID)) as string;

    if (!s.branch_id) throw new RepositoryError('Schedule must have a branch_id');
    if (!s.created_by) throw new RepositoryError('Schedule must have a created_by');
    if (!s.name) throw new RepositoryError('Schedule must have a name');
    if (!s.cron_expression) throw new RepositoryError('Schedule must have a cron_expression');
    if (!s.prompt) throw new RepositoryError('Schedule must have a prompt');
    if (!s.agentic_tool_config) {
      throw new RepositoryError('Schedule must have an agentic_tool_config');
    }

    const { preset_id, ...configWithoutPreset } = s.agentic_tool_config;
    const storesDefaultReference = Boolean(
      preset_id && normalizeScheduleAgenticToolDefaultReference(preset_id)
    );
    const storedAgenticToolConfig = storesDefaultReference
      ? s.agentic_tool_config
      : configWithoutPreset;
    return {
      schedule_id: scheduleId,
      branch_id: s.branch_id,
      name: s.name,
      description: s.description ?? null,
      cron_expression: s.cron_expression,
      timezone_mode: s.timezone_mode ?? 'local',
      timezone: s.timezone ?? null,
      prompt: s.prompt,
      // Drizzle's jsonb / text-with-json roundtrip handles this for us;
      // pass the object through.
      agentic_tool_config: storedAgenticToolConfig as unknown,
      agentic_tool_preset_id: storesDefaultReference ? null : (preset_id ?? null),
      mcp_server_ids: s.mcp_server_ids ?? null,
      enabled: s.enabled ?? true,
      allow_concurrent_runs: s.allow_concurrent_runs ?? false,
      retention: s.retention ?? 5,
      last_run_at: s.last_run_at ?? null,
      last_run_session_id: s.last_run_session_id ?? null,
      next_run_at: s.next_run_at ?? null,
      created_at: s.created_at ? new Date(s.created_at) : new Date(now),
      updated_at: new Date(now),
      created_by: s.created_by,
    } as ScheduleInsert;
  }

  /**
   * Resolve a short ID prefix to the full schedule ID.
   */
  private async resolveId(id: string): Promise<string> {
    return resolveByShortIdPrefix(id, 'Schedule', async (pattern) => {
      const rows = await select(this.db)
        .from(schedules)
        .where(like(schedules.schedule_id, pattern))
        .limit(RESOLVE_SHORT_ID_FETCH_LIMIT)
        .all();
      return rows.map((r: { schedule_id: string }) => r.schedule_id);
    });
  }

  async create(data: Partial<Schedule>): Promise<Schedule> {
    try {
      const insertData = this.scheduleToInsert(data);
      const row = await runDatabaseTransaction(
        this.db,
        async (tx) => {
          await lockBranchForAdmission(tx, insertData.branch_id);
          return insert(tx, schedules).values(insertData).returning().one();
        },
        { sqliteImmediate: true, sqliteBusyRetries: 9 }
      );
      return this.rowToSchedule(row);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('FOREIGN KEY constraint failed')) {
        throw new RepositoryError(
          `Failed to create schedule: a referenced entity does not exist. ` +
            `Check that branch_id ('${data.branch_id}') and created_by ('${data.created_by}') are valid.`,
          error
        );
      }
      throw new RepositoryError(`Failed to create schedule: ${msg}`, error);
    }
  }

  async findById(id: string): Promise<Schedule | null> {
    try {
      const fullId = await this.resolveId(id);
      const row = await select(this.db)
        .from(schedules)
        .where(eq(schedules.schedule_id, fullId))
        .one();
      if (!row) return null;
      return this.rowToSchedule(row);
    } catch (error) {
      if (error instanceof EntityNotFoundError) return null;
      throw error;
    }
  }

  /**
   * Find all schedules, with optional filters.
   *
   * @param filter.branch_id - only schedules for this branch
   * @param filter.enabled - filter by enabled flag
   * @param filter.created_by - filter by creator user ID
   */
  async findAll(filter?: {
    branch_id?: BranchID;
    enabled?: boolean;
    created_by?: UUID;
  }): Promise<Schedule[]> {
    const conditions = [];
    if (filter?.branch_id) conditions.push(eq(schedules.branch_id, filter.branch_id));
    if (filter?.enabled !== undefined) conditions.push(eq(schedules.enabled, filter.enabled));
    if (filter?.created_by) conditions.push(eq(schedules.created_by, filter.created_by));

    const query = select(this.db).from(schedules);
    const rows =
      conditions.length > 0 ? await query.where(and(...conditions)).all() : await query.all();

    return rows.map((row: ScheduleRow) => this.rowToSchedule(row));
  }

  /**
   * All schedules on a branch (newest first by created_at).
   */
  async findByBranchId(branchId: BranchID): Promise<Schedule[]> {
    const rows = await select(this.db)
      .from(schedules)
      .where(eq(schedules.branch_id, branchId))
      .orderBy(desc(schedules.created_at))
      .all();
    return rows.map((row: ScheduleRow) => this.rowToSchedule(row));
  }

  /**
   * Scheduler hot-path query: all enabled schedules that are due.
   *
   * Returns rows where `next_run_at <= now`, OR `next_run_at IS NULL`
   * (schedules that have never fired and need their first `next_run_at`
   * computed). Ordered by `next_run_at ASC` so the most overdue fires
   * first; NULL `next_run_at` sorts last (`asc` puts NULL last on
   * Postgres but first on SQLite — practically irrelevant since the
   * caller iterates the whole result set per tick).
   *
   * Uses the `schedules_enabled_next_run_idx` covering index.
   */
  private dueCondition(now: number) {
    return and(
      eq(schedules.enabled, true),
      or(isNull(schedules.next_run_at), lte(schedules.next_run_at, now))
    );
  }

  async findDue(now: number = Date.now()): Promise<Schedule[]> {
    const rows = await select(this.db)
      .from(schedules)
      .where(this.dueCondition(now))
      .orderBy(asc(schedules.next_run_at))
      .all();
    return rows.map((row: ScheduleRow) => this.rowToSchedule(row));
  }

  /**
   * Scheduler discovery query. Returns only routing metadata so background
   * workers can enter the correct tenant DB scope before loading schedule
   * contents or spawning sessions. Stable-ID keyset rotation ensures a held
   * overdue batch cannot monopolize discovery; callers wrap after an empty page.
   */
  async findDueRefs(
    now: number = Date.now(),
    limit = 25,
    afterScheduleId?: ScheduleID
  ): Promise<DueScheduleRef[]> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1_000) {
      throw new RepositoryError('Due schedule discovery limit must be between 1 and 1000');
    }
    const tenantColumn = (schedules as unknown as { tenant_id?: unknown }).tenant_id;
    const columns =
      isPostgresDatabase(this.db) && tenantColumn
        ? { schedule_id: schedules.schedule_id, tenant_id: tenantColumn }
        : { schedule_id: schedules.schedule_id };

    const rows = await select(this.db, columns)
      .from(schedules)
      .where(
        and(
          this.dueCondition(now),
          afterScheduleId ? gt(schedules.schedule_id, afterScheduleId) : undefined
        )
      )
      .orderBy(asc(schedules.schedule_id))
      .limit(limit)
      .all();

    return (rows as Array<{ schedule_id: string; tenant_id?: unknown }>).map((row) => ({
      schedule_id: row.schedule_id as ScheduleID,
      ...(typeof row.tenant_id === 'string' && row.tenant_id.length > 0
        ? { tenant_id: row.tenant_id }
        : {}),
    }));
  }

  /**
   * Serialize the short admission decision for one schedule on PostgreSQL.
   * Call inside an existing tenant database scope/transaction. No rendering,
   * launching, or other external work belongs under this row lock.
   */
  async lockForRunAdmission(scheduleId: ScheduleID): Promise<void> {
    await lockRowForUpdate(this.db, this.db, schedules, eq(schedules.schedule_id, scheduleId));
  }

  /** A stale legacy scanner must never overwrite a newly opted-in cursor. */
  async updateLegacyCursor(
    scheduleId: ScheduleID,
    updates: Pick<Partial<Schedule>, 'next_run_at' | 'last_run_at' | 'last_run_session_id'>
  ): Promise<boolean> {
    const policy = jsonExtract(this.db, schedules.agentic_tool_config, 'execution_policy');
    const result = await update(this.db, schedules)
      .set({ ...updates, updated_at: new Date() })
      .where(
        and(
          eq(schedules.schedule_id, scheduleId),
          or(isNull(policy), ne(policy, 'serial_deadline_v1'))
        )
      )
      .run();
    return result.rowsAffected === 1;
  }

  /**
   * CAS for an acknowledged serial cron occurrence. Caller owns the schedule
   * admission transaction/lock. In particular, never derive this from wall time.
   */
  async advanceSerialCursor(
    expected: Schedule,
    nextRunAt: number,
    sessionId: SessionID
  ): Promise<boolean> {
    if (
      expected.next_run_at == null ||
      expected.agentic_tool_config.execution_policy !== 'serial_deadline_v1'
    )
      return false;
    const result = await update(this.db, schedules)
      .set({
        next_run_at: nextRunAt,
        last_run_at: expected.next_run_at,
        last_run_session_id: sessionId,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(schedules.schedule_id, expected.schedule_id),
          eq(schedules.enabled, true),
          eq(schedules.allow_concurrent_runs, false),
          eq(schedules.next_run_at, expected.next_run_at),
          eq(schedules.cron_expression, expected.cron_expression),
          eq(schedules.timezone_mode, expected.timezone_mode),
          expected.timezone == null
            ? isNull(schedules.timezone)
            : eq(schedules.timezone, expected.timezone),
          eq(
            jsonExtract(this.db, schedules.agentic_tool_config, 'execution_policy'),
            'serial_deadline_v1'
          )
        )
      )
      .run();
    return result.rowsAffected === 1;
  }

  /**
   * A terminal status alone cannot release a serial slot. Use tenant-scoped
   * rows and Session -> Task lock order shared by runtime settlement; keep
   * these locks until the new occurrence insert commits. An admitted Session
   * without a durable initialization acknowledgement also retains ownership,
   * including permanent startup failures requiring operator reconciliation.
   */
  async findSerialAdmissionHold(
    scheduleId: ScheduleID
  ): Promise<'unverified_termination' | 'initialization_unverified' | null> {
    const owners = await select(this.db, { session_id: sessions.session_id })
      .from(sessions)
      .where(eq(sessions.schedule_id, scheduleId))
      .orderBy(asc(sessions.session_id))
      .all();
    for (const owner of owners) {
      await lockRowForUpdate(this.db, this.db, sessions, eq(sessions.session_id, owner.session_id));
      const currentOwner = await select(this.db)
        .from(sessions)
        .where(and(eq(sessions.session_id, owner.session_id), eq(sessions.schedule_id, scheduleId)))
        .one();
      if (!currentOwner) continue;
      if (currentOwner.scheduled_from_branch && !currentOwner.scheduler_init_completed_at) {
        return 'initialization_unverified';
      }
      const refs = await select(this.db, { task_id: tasks.task_id })
        .from(tasks)
        .where(eq(tasks.session_id, owner.session_id))
        .orderBy(asc(tasks.task_id))
        .all();
      for (const ref of refs) {
        await lockRowForUpdate(this.db, this.db, tasks, eq(tasks.task_id, ref.task_id));
        const row = await select(this.db)
          .from(tasks)
          .where(and(eq(tasks.task_id, ref.task_id), eq(tasks.session_id, owner.session_id)))
          .one();
        if (!row) continue;
        const data = (
          typeof row.data === 'string' ? JSON.parse(row.data) : row.data
        ) as Partial<Task>;
        if (
          data.sdk_failure?.termination === 'unverified' ||
          (data.termination_request &&
            !data.termination_request.executor_quiesced_at &&
            data.sdk_failure?.termination !== 'verified')
        )
          return 'unverified_termination';
      }
    }
    return null;
  }

  /** Release an expired, unlaunched reservation without advancing its schedule. */
  async retireExpiredSerialInitialization(sessionId: SessionID, now: Date): Promise<boolean> {
    await lockRowForUpdate(this.db, this.db, sessions, eq(sessions.session_id, sessionId));
    const session = await select(this.db)
      .from(sessions)
      .where(eq(sessions.session_id, sessionId))
      .one();
    const run = session?.data?.custom_context?.scheduled_run;
    const deadline = run?.execution_deadline;
    if (
      !session?.scheduled_from_branch ||
      session.scheduled_run_at == null ||
      session.scheduler_init_completed_at ||
      deadline?.version !== 1
    )
      return false;
    const retiredAt = isPostgresDatabase(this.db)
      ? new Date(
          Number(
            (
              await select(this.db, {
                ms: sql`EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000`,
              })
                .from(sessions)
                .where(eq(sessions.session_id, sessionId))
                .one()
            )?.ms
          )
        )
      : now;
    if (!(retiredAt.getTime() >= deadline.closeout_at)) return false;

    await lockRowForUpdate(this.db, this.db, tasks, eq(tasks.session_id, sessionId));
    const rows = (await select(this.db)
      .from(tasks)
      .where(eq(tasks.session_id, sessionId))
      .all()) as TaskRow[];
    if (
      rows.some(
        (task) =>
          task.task_id !== run.initial_task_id ||
          (task.status !== TaskStatus.QUEUED && task.status !== TaskStatus.CREATED) ||
          task.started_at ||
          task.executor_connected_at
      )
    ) {
      return false;
    }
    for (const task of rows) {
      await update(this.db, tasks)
        .set({ status: TaskStatus.STOPPED, queue_position: null, completed_at: retiredAt })
        .where(eq(tasks.task_id, task.task_id))
        .run();
    }
    await update(this.db, sessions)
      .set({
        archived: true,
        scheduled_run_at: null,
        scheduler_init_completed_at: retiredAt,
        updated_at: retiredAt,
      })
      .where(eq(sessions.session_id, sessionId))
      .run();
    return true;
  }

  /**
   * Find schedules visible to a user via branch RBAC.
   *
   * Mirrors `SessionRepository.findAccessibleSessions`: returns schedules
   * whose parent branch the normalized effective policy grants `branch.view`.
   *
   * Backs the always-registered `scopeScheduleQuery` find hook.
   */
  async findAccessibleSchedules(
    userId: UUID,
    filter?: { branch_id?: BranchID; enabled?: boolean; created_by?: UUID }
  ): Promise<Schedule[]> {
    const conditions = [visibleBranchAccessCondition(this.db, userId)];
    if (filter?.branch_id) conditions.push(eq(schedules.branch_id, filter.branch_id));
    if (filter?.enabled !== undefined) conditions.push(eq(schedules.enabled, filter.enabled));
    if (filter?.created_by) conditions.push(eq(schedules.created_by, filter.created_by));

    const results = await select(this.db)
      .from(schedules)
      .innerJoin(branches, eq(schedules.branch_id, branches.branch_id))
      .where(and(...conditions))
      .all();

    const seen = new Set<string>();
    const out: Schedule[] = [];
    for (const r of results as Array<{ schedules: ScheduleRow }>) {
      if (seen.has(r.schedules.schedule_id)) continue;
      seen.add(r.schedules.schedule_id);
      out.push(this.rowToSchedule(r.schedules));
    }
    return out;
  }

  /**
   * Update schedule by ID (atomic with database-level transaction).
   *
   * Mirrors `BranchRepository.update` — read-merge-write inside a single
   * transaction with row-level lock on Postgres to prevent lost updates
   * when two writers race on the same schedule (e.g., scheduler updating
   * `next_run_at` while the user toggles `enabled`).
   */
  async update(id: string, updates: Partial<Schedule>): Promise<Schedule> {
    const fullId = await this.resolveId(id);

    return await this.db.transaction(async (tx) => {
      await lockRowForUpdate(txAsDb(tx), this.db, schedules, eq(schedules.schedule_id, fullId));

      const currentRow = await select(txAsDb(tx))
        .from(schedules)
        .where(eq(schedules.schedule_id, fullId))
        .one();
      if (!currentRow) throw new EntityNotFoundError('Schedule', id);

      const current = this.rowToSchedule(currentRow);
      const merged = deepMerge(current, {
        ...updates,
        schedule_id: current.schedule_id,
        branch_id: current.branch_id, // never reparent
        created_at: current.created_at,
        created_by: current.created_by,
        updated_at: new Date().toISOString(),
      });
      if (updates.agentic_tool_config !== undefined) {
        merged.agentic_tool_config = updates.agentic_tool_config;
      }

      const insertData = this.scheduleToInsert(merged);
      insertData.updated_at = new Date();

      const row = await update(txAsDb(tx), schedules)
        .set(insertData)
        .where(eq(schedules.schedule_id, fullId))
        .returning()
        .one();
      return this.rowToSchedule(row);
    });
  }

  async delete(id: string): Promise<void> {
    const fullId = await this.resolveId(id);
    const result = await deleteFrom(this.db, schedules)
      .where(eq(schedules.schedule_id, fullId))
      .run();
    if (result.rowsAffected === 0) throw new EntityNotFoundError('Schedule', id);
  }

  /**
   * Count schedules (optionally filtered).
   */
  async count(filter?: { branch_id?: BranchID; enabled?: boolean }): Promise<number> {
    const conditions = [];
    if (filter?.branch_id) conditions.push(eq(schedules.branch_id, filter.branch_id));
    if (filter?.enabled !== undefined) conditions.push(eq(schedules.enabled, filter.enabled));

    const query = select(this.db, { count: sql<number>`count(*)` }).from(schedules);
    const row =
      conditions.length > 0 ? await query.where(and(...conditions)).one() : await query.one();
    return Number(row?.count ?? 0);
  }
}
