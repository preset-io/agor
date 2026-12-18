/**
 * Session Repository
 *
 * Type-safe CRUD operations for sessions with short ID support.
 */

import type {
  BranchID,
  SchedulerInitializationFailureCode,
  SchedulerInitializationStage,
  Session,
  SessionCount,
  SessionID,
  SessionUpdate,
  UserID,
  UUID,
} from '@agor/core/types';
import { SessionStatus } from '@agor/core/types';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import { getBaseUrl } from '../../config/config-manager';
import { PAGINATION } from '../../config/constants';
import { generateId, shortId } from '../../lib/ids';
import { getSessionUrl } from '../../utils/url';
import { lockBranchForAdmission } from '../branch-admission';
import type { Database } from '../client';
import {
  deleteFrom,
  insert,
  isPostgresDatabase,
  jsonExtract,
  lockRowForUpdate,
  runDatabaseTransaction,
  searchCondition,
  select,
  txAsDb,
  update,
} from '../database-wrapper';
import {
  branches,
  messages,
  type SessionInsert,
  type SessionRow,
  sessions,
  tasks,
} from '../schema';
import { unsettledTaskWorkspaceProducer } from '../task-workspace-liveness';
import { tenantInventoryCondition } from '../tenant-inventory-condition';
import {
  AmbiguousIdError,
  attachHiddenTenant,
  type BaseRepository,
  EntityNotFoundError,
  RESOLVE_SHORT_ID_FETCH_LIMIT,
  RepositoryError,
  resolveByShortIdPrefix,
} from './base';
import { inVisibleBranchSet, visibleBranchReferenceAccessExists } from './branch-access';
import { deepMerge } from './merge-utils';
import {
  extractMessageText,
  findLatestAssistantMessages,
  truncateMessageText,
} from './message-activity';

/**
 * Session with enriched last message
 */
export interface SessionWithLastMessage extends Session {
  last_message?: string;
}

export interface IncompleteScheduledSessionRef {
  session_id: SessionID;
  /**
   * The live FK is nullable because deleting a schedule must not erase the
   * scheduler's ability to finish an occurrence admitted before that delete.
   * Recovery uses the schedule ID snapshotted in custom_context when this is
   * absent; system discovery projects this only as bounded diagnostic context.
   */
  schedule_id?: import('@agor/core/types').ScheduleID;
  scheduled_run_at: number;
  created_at: number;
  tenant_id?: string;
}

export class SessionWorkspaceDeletionConflict extends RepositoryError {}

export const SESSION_WORKSPACE_PRODUCER_ACTIVE = 'SESSION_WORKSPACE_PRODUCER_ACTIVE';

export class SessionWorkspaceProducerConflict extends SessionWorkspaceDeletionConflict {}

export type IncompleteScheduledSessionCursor = Pick<
  IncompleteScheduledSessionRef,
  'created_at' | 'session_id'
>;

type SessionArchiveReason = NonNullable<Session['archived_reason']>;

export type SessionArchiveStateUpdate = {
  id: string;
  archived: boolean;
  archivedReason: SessionArchiveReason | null;
};

/**
 * Patches that only acknowledge UI attention state should not make a session
 * look recently active. Keep this intentionally value-aware: setting
 * ready_for_prompt=true is emitted by task/stop/executor completion paths and
 * is activity; clearing it is the session-open/highlight acknowledgement path.
 *
 * Do not add title/description/model/permission fields here — those are
 * user-visible session metadata changes and should continue to affect recency.
 */
function isSessionTimestampNeutralPatch(updates: SessionUpdate): boolean {
  const keys = Object.keys(updates);
  return keys.length === 1 && keys[0] === 'ready_for_prompt' && updates.ready_for_prompt === false;
}

/** Options for the SQL-backed session list page used by board/branch views. */
export interface SessionPageOptions {
  /** Omit the exact count for bounded consumers that do not need totals. */
  includeTotal?: boolean;
  status?: SessionStatus;
  boardId?: string;
  branchId?: BranchID;
  branchIds?: BranchID[];
  /** Restrict to these session ids (an empty set yields no rows). */
  sessionIds?: SessionID[];
  /** Restrict to sessions created by this user (a filter, never an access grant). */
  createdBy?: UserID;
  /** Restrict to sessions matching this search (`SEARCHABLE_FIELDS.session`). */
  search?: string;
  archived?: boolean;
  sortUpdatedAt?: 1 | -1;
  sortCreatedAt?: 1 | -1;
  limit?: number;
  skip?: number;
  visibleToUserId?: UUID;
}

/**
 * Whether `findPage` probes each candidate's branch instead of first building
 * the caller's visible-branch set. The set has a fixed cost even for a few
 * rows; a probe costs per candidate examined, so it is used only where that
 * count is small:
 * - an exact id list of at most `MAX_ID_LIST` (bounded by its length);
 * - an uncounted, unscoped page of the caller's own sessions with `archived`
 *   set and sorted by `updated_at`, so the `(archived, updated_at)` index
 *   yields rows in order and the scan stops after about `skip + limit` own
 *   rows. A heuristic, not a hard bound: own rows on branches the caller has
 *   since lost still cost a probe each.
 */
function probesVisibilityPerRow(opts: SessionPageOptions): boolean {
  if (opts.sessionIds !== undefined) return opts.sessionIds.length <= PAGINATION.MAX_ID_LIST;
  // Checked here, not assumed from findPage's no-count guard: a missing,
  // fractional or negative window must not pass as a small page.
  const { limit, skip = 0 } = opts;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) return false;
  if (!Number.isInteger(skip) || skip < 0) return false;
  return (
    opts.createdBy !== undefined &&
    opts.createdBy === opts.visibleToUserId &&
    opts.includeTotal === false &&
    opts.archived !== undefined &&
    opts.sortUpdatedAt !== undefined &&
    opts.boardId === undefined &&
    opts.branchId === undefined &&
    opts.branchIds === undefined &&
    limit + skip <= PAGINATION.MAX_ID_LIST
  );
}

/**
 * Session repository implementation
 */
export class SessionRepository implements BaseRepository<Session, Partial<Session>> {
  constructor(private db: Database) {}

  /**
   * Convert database row to Session type.
   *
   * `branchBoardId` is still threaded through because we expose it
   * as `Session.branch_board_id` for clients that want to know
   * without a follow-up branch fetch. URLs are flat (`/s/<short>/`)
   * and resolve to the session's branch's board at click time, so no
   * slug join is needed.
   */
  private rowToSession(row: SessionRow, branchBoardId?: UUID | null, baseUrl?: string): Session {
    const genealogyData = row.data.genealogy || { children: [] };
    // Older rows may still contain the former session-level git_state JSON.
    // Task snapshots are authoritative; do not expose the legacy projection.
    // MCP tokens are minted per caller and never stored; ignore bearers left on older rows.
    const {
      git_state: _legacyGitState,
      mcp_token: _legacyMcpToken,
      ...sessionData
    } = row.data as typeof row.data & { git_state?: unknown; mcp_token?: unknown };
    const sessionId = row.session_id as SessionID;
    const boardId = branchBoardId ?? null;

    // Compute URL only when baseUrl is available AND the session's
    // branch is on a board — without a board the deep link would
    // resolve the session but have nowhere to switch the canvas to.
    const url = baseUrl && boardId ? getSessionUrl(sessionId, baseUrl) : null;

    return attachHiddenTenant(
      {
        session_id: sessionId,
        status: row.status,
        agentic_tool: row.agentic_tool,
        agentic_tool_preset_id:
          (row.agentic_tool_preset_id as Session['agentic_tool_preset_id']) ?? undefined,
        created_at: new Date(row.created_at).toISOString(),
        last_updated: row.updated_at
          ? new Date(row.updated_at).toISOString()
          : new Date(row.created_at).toISOString(),
        created_by: row.created_by,
        unix_username: row.unix_username || null,
        sdk_home_scope: row.sdk_home_scope,
        branch_id: row.branch_id as UUID,
        branch_board_id: boardId,
        url,
        ...sessionData,
        tasks: row.data.tasks.map((id) => id as UUID),
        genealogy: {
          parent_session_id: row.parent_session_id as UUID | undefined,
          forked_from_session_id: row.forked_from_session_id as UUID | undefined,
          fork_point_task_id: genealogyData.fork_point_task_id as UUID | undefined,
          fork_point_message_index: genealogyData.fork_point_message_index,
          spawn_point_task_id: genealogyData.spawn_point_task_id as UUID | undefined,
          spawn_point_message_index: genealogyData.spawn_point_message_index,
          children: genealogyData.children.map((id) => id as UUID),
        },
        permission_config: row.data.permission_config,
        scheduled_run_at: row.scheduled_run_at ?? undefined,
        scheduled_from_branch: row.scheduled_from_branch ?? false,
        schedule_id: (row.schedule_id as UUID | null) ?? undefined,
        scheduler_init_failure_code:
          (row.scheduler_init_failure_code as SchedulerInitializationFailureCode | null) ??
          undefined,
        scheduler_init_failure_stage:
          (row.scheduler_init_failure_stage as SchedulerInitializationStage | null) ?? undefined,
        scheduler_init_attempt_count: row.scheduler_init_attempt_count,
        scheduler_init_retry_at: row.scheduler_init_retry_at?.toISOString(),
        ready_for_prompt: row.ready_for_prompt ?? false,
        archived: Boolean(row.archived), // Convert SQLite integer (0/1) to boolean
        // Active rows have no semantic archive cause. Ignore stale values
        // left by historical callers that cleared `archived` with undefined;
        // the next write of this Session will normalize the column to NULL.
        archived_reason: row.archived ? (row.archived_reason ?? undefined) : undefined,
        current_context_usage: row.data.current_context_usage,
        context_window_limit: row.data.context_window_limit,
        last_context_update_at: row.data.last_context_update_at,
      },
      row
    );
  }

  /**
   * Convert Session to database insert format
   */
  private sessionToInsert(session: Partial<Session>): SessionInsert {
    const now = Date.now();
    const createdAt = new Date(session.created_at ?? now);
    const sessionId = session.session_id ?? generateId();

    if (!session.branch_id) {
      throw new RepositoryError('Session must have a branch_id');
    }
    if (!session.created_by) {
      throw new RepositoryError('Session must have a created_by');
    }

    return {
      session_id: sessionId,
      created_at: createdAt,
      updated_at: session.last_updated ? new Date(session.last_updated) : createdAt,
      status: session.status ?? SessionStatus.IDLE,
      agentic_tool: session.agentic_tool ?? 'claude-code',
      agentic_tool_preset_id: session.agentic_tool_preset_id ?? null,
      created_by: session.created_by,
      unix_username: session.unix_username ?? null, // Immutable execution-home stamp set at creation
      // Direct repository callers intentionally retain the legacy-safe
      // default. The Sessions service is the policy boundary that opts a new
      // session into branch-owned SDK state.
      sdk_home_scope: session.sdk_home_scope ?? 'execution_home',
      board_id: null, // Board ID tracked separately in boards.sessions array
      parent_session_id: session.genealogy?.parent_session_id ?? null,
      forked_from_session_id: session.genealogy?.forked_from_session_id ?? null,
      branch_id: session.branch_id,
      scheduled_run_at: session.scheduled_run_at ?? null,
      scheduled_from_branch: session.scheduled_from_branch ?? false,
      schedule_id: session.schedule_id ?? null,
      scheduler_init_failure_code: session.scheduler_init_failure_code ?? null,
      scheduler_init_failure_stage: session.scheduler_init_failure_stage ?? null,
      scheduler_init_attempt_count: session.scheduler_init_attempt_count ?? 0,
      scheduler_init_retry_at: session.scheduler_init_retry_at
        ? new Date(session.scheduler_init_retry_at)
        : null,
      ready_for_prompt: session.ready_for_prompt ?? false,
      archived: session.archived ?? false, // Default false for new sessions
      archived_reason: session.archived_reason ?? null,
      data: {
        agentic_tool_version: session.agentic_tool_version,
        ...(session.sdk_session_id !== undefined ? { sdk_session_id: session.sdk_session_id } : {}),
        mcp_selection_explicit: session.mcp_selection_explicit,
        title: session.title,
        description: session.description,
        genealogy: session.genealogy ?? {
          children: [],
        },
        contextFiles: session.contextFiles ?? [],
        tasks: session.tasks ?? [],
        permission_config: session.permission_config,
        model_config: session.model_config ?? undefined,
        callback_config: session.callback_config,
        fork_origin: session.fork_origin,
        custom_context: session.custom_context,
        current_context_usage: session.current_context_usage,
        context_window_limit: session.context_window_limit,
        last_context_update_at: session.last_context_update_at,
        // Preserve read-only metadata on historical rows. No runtime consumes
        // these fields, but omitting them here would silently erase history
        // during unrelated session patches.
        cli_state: session.cli_state,
        billing_mode: session.billing_mode,
      },
    };
  }

  /**
   * Resolve short ID to full ID via the centralized helper.
   */
  private async resolveId(id: string): Promise<string> {
    return resolveByShortIdPrefix(id, 'Session', async (pattern) => {
      const rows = await select(this.db)
        .from(sessions)
        .where(like(sessions.session_id, pattern))
        .limit(RESOLVE_SHORT_ID_FETCH_LIMIT)
        .all();
      return rows.map((r: { session_id: string }) => r.session_id);
    });
  }

  /**
   * Create a new session
   */
  async create(data: Partial<Session>): Promise<Session> {
    try {
      const insertData = this.sessionToInsert(data);
      await runDatabaseTransaction(
        this.db,
        async (tx) => {
          await lockBranchForAdmission(tx, insertData.branch_id);
          // Genealogy columns are not foreign keys. Lock existing parents so
          // tree removal can close the child-admission window.
          const parents = new Set([
            insertData.parent_session_id,
            insertData.forked_from_session_id,
          ]);
          for (const parent of [...parents].sort()) {
            if (!parent) continue;
            await lockRowForUpdate(tx, this.db, sessions, eq(sessions.session_id, parent));
            if (
              !(await select(tx, { id: sessions.session_id })
                .from(sessions)
                .where(eq(sessions.session_id, parent))
                .one())
            ) {
              throw new EntityNotFoundError('Session', parent);
            }
          }
          await insert(tx, sessions).values(insertData).run();
        },
        { sqliteImmediate: true, sqliteBusyRetries: 9 }
      );

      const baseUrl = await getBaseUrl(this.db);

      // LEFT JOIN with branches and boards to get board_id and slug
      const result = await select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(eq(sessions.session_id, insertData.session_id))
        .one();

      if (!result) {
        throw new RepositoryError('Failed to retrieve created session');
      }

      const sessionRow = result.sessions;
      const boardId = (result.branches?.board_id ?? null) as UUID | null;

      return this.rowToSession(sessionRow, boardId, baseUrl);
    } catch (error) {
      if (error instanceof RepositoryError) throw error;
      throw new RepositoryError(
        `Failed to create session: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find session by ID (supports short ID)
   *
   * Automatically LEFT JOINs with branches table to populate branch_board_id and url.
   * This avoids N+1 queries when URL generation is needed.
   */
  async findById(id: string): Promise<Session | null> {
    try {
      const fullId = await this.resolveId(id);
      const baseUrl = await getBaseUrl(this.db);

      // LEFT JOIN with branches and boards to get board_id and slug in a single query
      const result = await select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(eq(sessions.session_id, fullId))
        .one();

      if (!result) {
        return null;
      }

      // Extract session row, board_id, and slug from JOIN result
      const sessionRow = result.sessions;
      const boardId = (result.branches?.board_id ?? null) as UUID | null;

      return this.rowToSession(sessionRow, boardId, baseUrl);
    } catch (error) {
      if (error instanceof EntityNotFoundError) return null;
      if (error instanceof AmbiguousIdError) throw error;
      throw new RepositoryError(
        `Failed to find session: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find only the branch ID for a session. Used by realtime routing hot paths
   * to avoid loading/enriching the full session row.
   */
  async findBranchIdBySessionId(id: string): Promise<BranchID | null> {
    try {
      const fullId = await this.resolveId(id);
      const row = await select(this.db, { branch_id: sessions.branch_id })
        .from(sessions)
        .where(eq(sessions.session_id, fullId))
        .one();
      return (row?.branch_id as BranchID | undefined) ?? null;
    } catch (error) {
      if (error instanceof EntityNotFoundError) return null;
      if (error instanceof AmbiguousIdError) throw error;
      throw new RepositoryError(
        `Failed to find session branch: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Resolve the owning user id for a session without hydrating the full row.
   * Used by realtime delivery to offer streaming events to the session
   * creator's own connections as a fallback, so their open tabs keep updating
   * even before they subscribe to the per-session stream channel.
   */
  async findCreatedByBySessionId(id: string): Promise<UUID | null> {
    try {
      const fullId = await this.resolveId(id);
      const row = await select(this.db, { created_by: sessions.created_by })
        .from(sessions)
        .where(eq(sessions.session_id, fullId))
        .one();
      return (row?.created_by as UUID | undefined) ?? null;
    } catch (error) {
      if (error instanceof EntityNotFoundError) return null;
      if (error instanceof AmbiguousIdError) throw error;
      throw new RepositoryError(
        `Failed to find session owner: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find all sessions
   *
   * LEFT JOINs with branches to populate board_id and url in a single query.
   */
  async findAll(filter?: {
    visibleToUserId?: UUID;
    branchId?: BranchID;
    branchIds?: BranchID[];
    archived?: boolean;
  }): Promise<Session[]> {
    if (filter?.branchIds?.length === 0) return [];
    try {
      const baseUrl = await getBaseUrl(this.db);

      const conditions = [];
      if (filter?.branchId) conditions.push(eq(sessions.branch_id, filter.branchId));
      if (filter?.branchIds) conditions.push(inArray(sessions.branch_id, filter.branchIds));
      if (filter?.archived !== undefined) {
        conditions.push(eq(sessions.archived, filter.archived));
      }
      if (filter?.visibleToUserId) {
        conditions.push(
          inVisibleBranchSet(this.db, filter.visibleToUserId, sessions.branch_id, filter)
        );
      }

      // biome-ignore lint/suspicious/noExplicitAny: Conditional query builder shape differs with the RBAC join
      const query: any = filter?.visibleToUserId
        ? select(this.db)
            .from(sessions)
            .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        : select(this.db)
            .from(sessions)
            .leftJoin(branches, eq(sessions.branch_id, branches.branch_id));

      const results =
        conditions.length > 0 ? await query.where(and(...conditions)).all() : await query.all();

      return results.map(
        (result: {
          sessions: SessionRow;
          branches?: { board_id?: string } | null;
          boards?: { slug?: string | null } | null;
        }) => {
          const sessionRow = result.sessions;
          const boardId = (result.branches?.board_id ?? null) as UUID | null;
          return this.rowToSession(sessionRow, boardId, baseUrl);
        }
      );
    } catch (error) {
      throw new RepositoryError(
        `Failed to find all sessions: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find sessions by status
   *
   * LEFT JOINs with branches to populate board_id and url.
   */
  async findByStatus(status: Session['status']): Promise<Session[]> {
    try {
      const baseUrl = await getBaseUrl(this.db);

      const results = await select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(eq(sessions.status, status))
        .all();

      return results.map(
        (result: {
          sessions: SessionRow;
          branches?: { board_id?: string } | null;
          boards?: { slug?: string | null } | null;
        }) => {
          const sessionRow = result.sessions;
          const boardId = (result.branches?.board_id ?? null) as UUID | null;
          return this.rowToSession(sessionRow, boardId, baseUrl);
        }
      );
    } catch (error) {
      throw new RepositoryError(
        `Failed to find sessions by status: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find sessions by board ID
   *
   * A session relates to a board through its branch (session.branch_id →
   * branch.board_id), so we filter on the JOINed `branches.board_id`. The
   * `sessions.board_id` column is intentionally never populated (see
   * `sessionToInsert`), so filtering on it would always return zero rows —
   * the branch join is the authoritative source. This still pushes the
   * filter down to SQL (one indexed JOIN), not an in-memory scan.
   */
  async findByBoard(boardId: string, filter?: { visibleToUserId?: UUID }): Promise<Session[]> {
    try {
      const baseUrl = await getBaseUrl(this.db);

      const conditions = [eq(branches.board_id, boardId)];
      if (filter?.visibleToUserId) {
        conditions.push(
          inVisibleBranchSet(this.db, filter.visibleToUserId, sessions.branch_id, { boardId })
        );
      }

      // Filter on the branch's board_id via the JOIN (sessions.board_id is dead).
      // biome-ignore lint/suspicious/noExplicitAny: Conditional query builder shape differs with the RBAC join
      const query: any = filter?.visibleToUserId
        ? select(this.db)
            .from(sessions)
            .innerJoin(branches, eq(sessions.branch_id, branches.branch_id))
        : select(this.db)
            .from(sessions)
            .innerJoin(branches, eq(sessions.branch_id, branches.branch_id));
      const results = await query.where(and(...conditions)).all();

      return results.map(
        (result: {
          sessions: SessionRow;
          branches?: { board_id?: string } | null;
          boards?: { slug?: string | null } | null;
        }) => {
          const sessionRow = result.sessions;
          // We know board_id from the filter, but still get it from JOIN for consistency
          const board_id = (result.branches?.board_id ?? null) as UUID | null;
          return this.rowToSession(sessionRow, board_id, baseUrl);
        }
      );
    } catch (error) {
      throw new RepositoryError(
        `Failed to find sessions by board: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Paginated session listing with SQL-side filtering, recency sort, and
   * limit/offset. Powers the bounded first-paint slices (recent-N and the
   * board-scoped set) so the cap, the recency ordering, and the board filter all
   * run in SQL.
   *
   * Why SQL and not the generic in-memory path: the Session object exposes its
   * last-updated time as `last_updated`, but callers sort by the DB column name
   * `updated_at`. `DrizzleService.sortData` / `paginateClientSide` would look up
   * `item.updated_at` (undefined) and no-op the sort, then slice an arbitrary
   * page. Ordering here on the real `sessions.updated_at` column makes the
   * recent-N slice actually recent. board_id is matched via the branches JOIN
   * (`sessions.board_id` is never populated — see `sessionToInsert`).
   *
   * @returns `{ data, total }` where `total` is the full match count (so Feathers
   *          pagination and the client `findAll` loop behave correctly).
   */
  async findPage(
    opts: SessionPageOptions & { includeTotal: false }
  ): Promise<{ data: Session[]; total?: never }>;
  async findPage(
    opts: SessionPageOptions & { includeTotal?: true }
  ): Promise<{ data: Session[]; total: number }>;
  async findPage(opts: SessionPageOptions): Promise<{ data: Session[]; total?: number }>;
  async findPage(opts: SessionPageOptions): Promise<{ data: Session[]; total?: number }> {
    try {
      if (opts.includeTotal === false && (!Number.isInteger(opts.limit) || opts.limit! < 0)) {
        throw new Error('No-count session queries require a non-negative integer limit');
      }
      const tenantCondition = tenantInventoryCondition(this.db, sessions);
      if (opts.branchIds?.length === 0 || opts.sessionIds?.length === 0)
        return opts.includeTotal === false ? { data: [] } : { data: [], total: 0 };
      const baseUrl = await getBaseUrl(this.db);

      const conditions = [];
      if (tenantCondition) conditions.push(tenantCondition);
      if (opts.status !== undefined) conditions.push(eq(sessions.status, opts.status));
      if (opts.boardId !== undefined) conditions.push(eq(branches.board_id, opts.boardId));
      if (opts.branchId !== undefined) conditions.push(eq(sessions.branch_id, opts.branchId));
      if (opts.branchIds !== undefined)
        conditions.push(inArray(sessions.branch_id, opts.branchIds));
      if (opts.sessionIds !== undefined)
        conditions.push(inArray(sessions.session_id, opts.sessionIds));
      if (opts.createdBy !== undefined) conditions.push(eq(sessions.created_by, opts.createdBy));
      if (opts.archived !== undefined) conditions.push(eq(sessions.archived, opts.archived));
      if (opts.visibleToUserId) {
        // Same branch.view policy either way; only the evaluation shape differs.
        // Outer board/branch filters already pin the branch, so the probe
        // needs no scope. Parity: sessions.visibility-parity-test-helpers.ts.
        conditions.push(
          probesVisibilityPerRow(opts)
            ? visibleBranchReferenceAccessExists(this.db, opts.visibleToUserId, sessions.branch_id)
            : inVisibleBranchSet(this.db, opts.visibleToUserId, sessions.branch_id, opts)
        );
      }
      let whereClause = conditions.length > 0 ? and(...conditions) : undefined;
      if (opts.search !== undefined) {
        // Over the rows every other condition (visibility included) admits.
        whereClause = searchCondition(this.db, {
          id: sessions.session_id,
          from: sql`${sessions} left join ${branches} on ${sessions.branch_id} = ${branches.branch_id}`,
          scope: whereClause,
          search: opts.search,
          fields: [
            jsonExtract(this.db, sessions.data, 'title'),
            jsonExtract(this.db, sessions.data, 'description'),
            sessions.agentic_tool,
          ],
        });
      }

      // Exact totals remain the default for existing Feathers/findAll callers.
      let total: number | undefined;
      if (opts.includeTotal !== false) {
        // biome-ignore lint/suspicious/noExplicitAny: Conditional query builder shape differs with the RBAC join
        const countQuery: any = select(this.db, { count: sql<number>`count(*)` })
          .from(sessions)
          .leftJoin(branches, eq(sessions.branch_id, branches.branch_id));
        const countRow = await (whereClause ? countQuery.where(whereClause) : countQuery).one();
        total = Number(countRow?.count ?? 0);
      }
      if (opts.limit === 0) return { data: [], ...(total === undefined ? {} : { total }) };

      // Page of rows, recency-sorted in SQL on the real `updated_at` column.
      // biome-ignore lint/suspicious/noExplicitAny: Conditional query builder shape differs with the RBAC join
      let dataQuery: any = select(this.db, { sessions, branches: { board_id: branches.board_id } })
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id));
      if (whereClause) dataQuery = dataQuery.where(whereClause);
      if (opts.sortUpdatedAt !== undefined) {
        dataQuery = dataQuery.orderBy(
          opts.sortUpdatedAt === -1 ? desc(sessions.updated_at) : asc(sessions.updated_at),
          asc(sessions.session_id)
        );
      } else if (opts.sortCreatedAt !== undefined) {
        dataQuery = dataQuery.orderBy(
          opts.sortCreatedAt === -1 ? desc(sessions.created_at) : asc(sessions.created_at),
          asc(sessions.session_id)
        );
      } else {
        // Always provide a stable order for offset pagination, even when the
        // caller only scopes by board/branch. The ID tie-breaker prevents
        // equal timestamps (and backend physical row order) from duplicating
        // or omitting rows across continuation pages.
        dataQuery = dataQuery.orderBy(asc(sessions.created_at), asc(sessions.session_id));
      }
      if (opts.limit !== undefined) dataQuery = dataQuery.limit(opts.limit);
      if (opts.skip) dataQuery = dataQuery.offset(opts.skip);

      const results = await dataQuery.all();
      const data = results.map(
        (result: { sessions: SessionRow; branches?: { board_id?: string } | null }) => {
          const boardId = (result.branches?.board_id ?? null) as UUID | null;
          return this.rowToSession(result.sessions, boardId, baseUrl);
        }
      );

      return { data, ...(total === undefined ? {} : { total }) };
    } catch (error) {
      throw new RepositoryError(
        `Failed to find sessions page: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Count active (non-archived) sessions per branch or per board (the
   * session's branch's board), for settings tables. With `visibleToUserId`,
   * only sessions on branches the caller can view count, the same visibility
   * as `findPage`; tenancy comes from the tenant condition and RLS.
   */
  async countActive(opts: {
    groupBy: 'branch_id' | 'board_id';
    visibleToUserId?: UUID;
  }): Promise<SessionCount[]> {
    const key = opts.groupBy === 'board_id' ? branches.board_id : sessions.branch_id;
    const conditions = [eq(sessions.archived, false), isNotNull(key)];
    const tenantCondition = tenantInventoryCondition(this.db, sessions);
    if (tenantCondition) conditions.push(tenantCondition);
    if (opts.visibleToUserId) {
      conditions.push(inVisibleBranchSet(this.db, opts.visibleToUserId, sessions.branch_id));
    }
    const rows = await select(this.db, { id: key, session_count: sql<number>`count(*)` })
      .from(sessions)
      .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
      .where(and(...conditions))
      .groupBy(key)
      .all();
    return (rows as Array<{ id: string; session_count: number | string }>).map((row) => ({
      id: row.id,
      session_count: Number(row.session_count),
    }));
  }

  /**
   * Find child sessions (forked or spawned from this session)
   *
   * LEFT JOINs with branches to populate board_id and url.
   */
  async findChildren(sessionId: string): Promise<Session[]> {
    try {
      const fullId = await this.resolveId(sessionId);
      const baseUrl = await getBaseUrl(this.db);

      const results = await select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(
          or(eq(sessions.parent_session_id, fullId), eq(sessions.forked_from_session_id, fullId))
        )
        .all();

      return results.map(
        (result: {
          sessions: SessionRow;
          branches?: { board_id?: string } | null;
          boards?: { slug?: string | null } | null;
        }) => {
          const sessionRow = result.sessions;
          const boardId = (result.branches?.board_id ?? null) as UUID | null;
          return this.rowToSession(sessionRow, boardId, baseUrl);
        }
      );
    } catch (error) {
      throw new RepositoryError(
        `Failed to find child sessions: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find all branch-local descendants for a session with one branch-scoped read.
   *
   * Archive cascades can touch large trees; building the descendant set in
   * memory avoids one child lookup per visited node and relies on the
   * materialized genealogy columns rather than JSON extraction.
   */
  async findBranchLocalDescendants(sessionId: string, branchId: BranchID): Promise<Session[]> {
    const descendantsByRoot = await this.findBranchLocalDescendantsForRoots([sessionId], branchId);
    return descendantsByRoot.get(sessionId) ?? [];
  }

  /**
   * Find the branch-local descendant closure for multiple roots with one read.
   *
   * The returned map is keyed by the caller-provided root ID. Archive callers
   * use this to plan overlapping trees without repeating a full branch read.
   */
  async findBranchLocalDescendantsForRoots(
    sessionIds: string[],
    branchId: BranchID
  ): Promise<Map<string, Session[]>> {
    if (sessionIds.length === 0) return new Map();

    try {
      const resolvedRoots = await Promise.all(
        sessionIds.map(async (sessionId) => ({
          requestedId: sessionId,
          fullId: await this.resolveId(sessionId),
        }))
      );
      const baseUrl = await getBaseUrl(this.db);
      const results = await select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(eq(sessions.branch_id, branchId))
        .all();

      const sessionById = new Map<string, Session>();
      const childrenByParent = new Map<string, Session[]>();
      for (const result of results as Array<{
        sessions: SessionRow;
        branches?: { board_id?: string } | null;
      }>) {
        const boardId = (result.branches?.board_id ?? null) as UUID | null;
        const session = this.rowToSession(result.sessions, boardId, baseUrl);
        sessionById.set(session.session_id, session);

        const parentIds = [
          session.genealogy?.parent_session_id,
          session.genealogy?.forked_from_session_id,
        ].filter((id): id is SessionID => typeof id === 'string' && id.length > 0);
        for (const parentId of parentIds) {
          const siblings = childrenByParent.get(parentId) ?? [];
          siblings.push(session);
          childrenByParent.set(parentId, siblings);
        }
      }

      const descendantsByRoot = new Map<string, Session[]>();
      for (const { requestedId, fullId } of resolvedRoots) {
        const descendants: Session[] = [];
        const visited = new Set<string>([fullId]);
        const queue = [...(childrenByParent.get(fullId) ?? [])];
        for (let index = 0; index < queue.length; index++) {
          const child = queue[index];
          if (!child || visited.has(child.session_id)) continue;
          visited.add(child.session_id);
          descendants.push(child);
          queue.push(...(childrenByParent.get(child.session_id) ?? []));
        }
        descendantsByRoot.set(
          requestedId,
          descendants.filter((session) => sessionById.has(session.session_id))
        );
      }

      return descendantsByRoot;
    } catch (error) {
      throw new RepositoryError(
        `Failed to find branch-local descendants for roots: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find ancestor sessions (parent chain)
   *
   * OPTIMIZED: Uses indexed parent_session_id lookups instead of iterating with findById.
   * Each parent lookup is O(log n) on indexed column instead of potentially O(1) hash on ID.
   * Total still O(n) but with dramatically lower constant factor due to schema optimization.
   */
  async findAncestors(sessionId: string): Promise<Session[]> {
    try {
      const fullId = await this.resolveId(sessionId);
      const ancestors: Session[] = [];
      const visited = new Set<string>();

      let currentSessionId: string | undefined = fullId;
      let depth = 0;
      const MAX_DEPTH = 100; // Prevent infinite loops

      while (currentSessionId && depth < MAX_DEPTH) {
        // Get current session to find parent
        const current = await this.findById(currentSessionId);
        if (!current) break;

        const parentId =
          current.genealogy?.parent_session_id || current.genealogy?.forked_from_session_id;

        if (!parentId || visited.has(parentId)) break;

        // Use indexed parent lookup (faster than looping through all sessions)
        const parent = await this.findById(parentId);
        if (!parent) break;

        ancestors.push(parent);
        visited.add(parentId);
        currentSessionId = parentId;
        depth++;
      }

      return ancestors;
    } catch (error) {
      throw new RepositoryError(
        `Failed to find ancestor sessions: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Update session by ID (atomic with database-level transaction)
   *
   * Uses a transaction to ensure read-merge-write is atomic, preventing race conditions
   * when multiple updates happen concurrently (e.g., user changes settings while permission
   * hook is saving allowedTools).
   */
  async update(
    id: string,
    updates: SessionUpdate,
    options: { replaceAgenticConfig?: boolean } = {}
  ): Promise<Session> {
    try {
      if (Object.hasOwn(updates, 'sdk_home_scope')) {
        throw new RepositoryError('Session sdk_home_scope is immutable after creation');
      }
      const fullId = await this.resolveId(id);
      const baseUrl = await getBaseUrl(this.db);

      const statusInfo = updates.status
        ? ` (status: ${updates.status}, ready_for_prompt: ${updates.ready_for_prompt})`
        : '';
      console.debug(`🔄 [SessionRepo] Updating session ${shortId(fullId)}${statusInfo}`);

      // Use transaction to make read-merge-write atomic
      // This prevents race conditions where another update happens between read and write
      const updateSession = async (tx: Database) => {
        // Relocation can bring existing producers into or out of a checkout.
        // Lock both branches before the session to share maintenance ordering.
        let originalBranch: string | undefined;
        const targetBranch = updates.branch_id;
        if (targetBranch !== undefined) {
          const binding = await select(tx, { branch_id: sessions.branch_id })
            .from(sessions)
            .where(eq(sessions.session_id, fullId))
            .one();
          if (!binding) throw new EntityNotFoundError('Session', id);
          originalBranch = binding.branch_id;
          if (targetBranch !== binding.branch_id) {
            for (const branchId of [binding.branch_id, targetBranch].sort()) {
              await lockBranchForAdmission(tx, branchId, { requireRecoveryReady: true });
            }
          }
        }
        // STEP 0: Acquire row-level lock on PostgreSQL to prevent lost updates.
        // Without FOR UPDATE, two concurrent patches can both read the same state,
        // then the last writer silently overwrites the first writer's changes.

        await lockRowForUpdate(txAsDb(tx), this.db, sessions, eq(sessions.session_id, fullId));

        // STEP 1: Read current session with branch and board JOINs (within transaction)
        const currentResult = await select(txAsDb(tx))
          .from(sessions)
          .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
          .where(eq(sessions.session_id, fullId))
          .one();

        if (!currentResult) {
          throw new EntityNotFoundError('Session', id);
        }

        const currentRow = currentResult.sessions;
        if (originalBranch !== undefined && currentRow.branch_id !== originalBranch) {
          throw new RepositoryError('Session branch changed during admission');
        }
        if (targetBranch !== undefined && targetBranch !== currentRow.branch_id) {
          // An executor keeps its original working directory after dispatch.
          // Inspect the current child rows under the branch and session locks.
          await lockRowForUpdate(tx, this.db, tasks, eq(tasks.session_id, fullId));
          const unsettled = await select(tx, { id: tasks.task_id })
            .from(tasks)
            .where(and(eq(tasks.session_id, fullId), unsettledTaskWorkspaceProducer(tx)))
            .limit(1)
            .one();
          if (unsettled) {
            throw new RepositoryError('Session has unfinished tasks or unverified termination');
          }
        }
        const boardId = (currentResult.branches?.board_id ?? null) as UUID | null;
        const current = this.rowToSession(currentRow, boardId, baseUrl);

        // STEP 2: Deep merge updates into current session (in memory)
        // IMPORTANT: Receiver-side merge for nested objects (permission_config, model_config, etc.)
        // This prevents partial updates from losing existing nested fields.
        // Strategy: Objects = deep merge, Arrays = replace, Primitives = replace
        // `read_shape` is a lean-list read marker, never a stored field: drop it
        // so the merged (returned) session cannot be mistaken for a lean row.
        const {
          sdk_session_id: sdkSessionIdUpdate,
          read_shape: _readShape,
          mcp_token: _mcpToken,
          ...genericUpdates
        } = updates as Partial<Session> & { read_shape?: unknown };
        const merged = deepMerge(current, genericUpdates);
        if (sdkSessionIdUpdate === null) {
          delete merged.sdk_session_id;
        } else if (sdkSessionIdUpdate !== undefined) {
          merged.sdk_session_id = sdkSessionIdUpdate;
        }
        if (options.replaceAgenticConfig) {
          if (Object.hasOwn(updates, 'model_config')) {
            merged.model_config = updates.model_config;
          }
          if (Object.hasOwn(updates, 'permission_config')) {
            merged.permission_config = updates.permission_config;
          }
        }

        const insertData = this.sessionToInsert(merged);
        if (
          insertData.parent_session_id !== currentRow.parent_session_id ||
          insertData.forked_from_session_id !== currentRow.forked_from_session_id
        ) {
          throw new RepositoryError('Session parentage is immutable after creation');
        }

        // STEP 3: Write merged session (within same transaction)
        // Pass all columns via insertData (matches branch repo pattern).
        // Previously used an explicit column allowlist that silently dropped
        // columns like archived/archived_reason, causing data to revert on reload.
        // Refresh updated_at for meaningful updates. sessionToInsert() preserves
        // the old timestamp from the merged session, so timestamp-neutral UI
        // acknowledgements (currently only ready_for_prompt:false) can keep
        // recency ordering stable. Meaningful activity/settings/status patches
        // still advance it; without that, the staleness check in query-builder.ts
        // (hoursSinceUpdate > 24) would erroneously clear sdk_session_id and
        // disconnect agents from their history.
        const shouldRefreshLastUpdated = !isSessionTimestampNeutralPatch(updates);
        if (shouldRefreshLastUpdated) {
          insertData.updated_at = new Date();
        }

        await update(txAsDb(tx), sessions)
          .set(insertData)
          .where(eq(sessions.session_id, fullId))
          .run();

        if (!insertData.updated_at) {
          throw new RepositoryError('Session update did not produce an updated_at timestamp');
        }

        // Return merged session with the persisted timestamp and hidden tenant
        // metadata preserved from the tenant-owned row. The in-memory merge uses
        // object spread, so it intentionally does not carry non-enumerable
        // properties from rowToSession(currentRow).
        merged.last_updated = insertData.updated_at.toISOString();
        if (insertData.archived_reason === null) {
          merged.archived_reason = undefined;
        }
        return attachHiddenTenant(merged, currentRow);
      };
      const result = await runDatabaseTransaction(this.db, updateSession, {
        sqliteImmediate: true,
        sqliteBusyRetries: 9,
      });

      return result;
    } catch (error) {
      if (error instanceof RepositoryError) throw error;
      if (error instanceof EntityNotFoundError) throw error;
      throw new RepositoryError(
        `Failed to update session: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Atomically update archive state for a known set of sessions.
   *
   * This is used by manual archive/unarchive cascades so either the whole
   * branch-local tree flips state or none of it does.
   */
  async updateArchiveStateForIds(
    ids: string[],
    archived: boolean,
    archivedReason: SessionArchiveReason | null
  ): Promise<Session[]> {
    return this.updateArchiveStateForTargets(
      ids.map((id) => ({
        id,
        archived,
        archivedReason,
      }))
    );
  }

  /**
   * Atomically update archive state for known sessions that may need distinct
   * archive reasons.
   */
  async updateArchiveStateForTargets(targets: SessionArchiveStateUpdate[]): Promise<Session[]> {
    if (targets.length === 0) return [];

    try {
      const ids = targets.map((target) => target.id);
      const fullIds = await Promise.all(ids.map((id) => this.resolveId(id)));
      const updates = targets.map((target, index) => ({
        ...target,
        id: fullIds[index],
      }));
      const baseUrl = await getBaseUrl(this.db);
      const now = new Date();
      const result = await this.db.transaction(async (tx) => {
        const groups = new Map<string, SessionArchiveStateUpdate[]>();
        for (const updateTarget of updates) {
          const key = `${updateTarget.archived}:${updateTarget.archivedReason ?? ''}`;
          const group = groups.get(key) ?? [];
          group.push(updateTarget);
          groups.set(key, group);
        }

        for (const group of groups.values()) {
          const [first] = group;
          if (!first) continue;
          await update(txAsDb(tx), sessions)
            .set({
              archived: first.archived,
              archived_reason: first.archivedReason,
              updated_at: now,
            })
            .where(
              inArray(
                sessions.session_id,
                group.map((target) => target.id)
              )
            )
            .run();
        }

        const rows = await select(txAsDb(tx))
          .from(sessions)
          .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
          .where(inArray(sessions.session_id, fullIds))
          .all();

        if (rows.length !== fullIds.length) {
          throw new EntityNotFoundError('Session', ids[0]);
        }

        const byId = new Map<string, Session>();
        for (const row of rows as Array<{
          sessions: SessionRow;
          branches?: { board_id?: string } | null;
        }>) {
          const boardId = (row.branches?.board_id ?? null) as UUID | null;
          byId.set(row.sessions.session_id, this.rowToSession(row.sessions, boardId, baseUrl));
        }

        return fullIds.map((id) => {
          const session = byId.get(id);
          if (!session) throw new EntityNotFoundError('Session', id);
          return session;
        });
      });

      return result;
    } catch (error) {
      if (error instanceof RepositoryError) throw error;
      if (error instanceof EntityNotFoundError) throw error;
      throw new RepositoryError(
        `Failed to update session archive state: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Count messages for a session (live query, no caching)
   */
  async countMessages(sessionId: string): Promise<number> {
    const fullId = await this.resolveId(sessionId);
    const result = await select(this.db, {
      count: sql<number>`count(*)`,
    })
      .from(messages)
      .where(eq(messages.session_id, fullId))
      .one();
    return Number(result?.count ?? 0);
  }

  /** Delete only this session, with the same producer fence as tree removal. */
  async delete(id: string): Promise<void> {
    await this.deleteWithExecutionFence([id], false);
  }

  /** Remove the complete requested tree atomically, returning descendants for events. */
  async deleteTree(ids: readonly string[], requireEmptyRoots = false): Promise<Session[]> {
    return this.deleteWithExecutionFence(ids, true, requireEmptyRoots);
  }

  private async deleteWithExecutionFence(
    ids: readonly string[],
    includeChildren: boolean,
    requireEmptyRoots = false
  ): Promise<Session[]> {
    if (!ids.length) return [];
    const roots = [...new Set(await Promise.all(ids.map((id) => this.resolveId(id))))];
    const baseUrl = await getBaseUrl(this.db);
    return runDatabaseTransaction(
      this.db,
      async (tx) => {
        const collect = async () => {
          const rows = new Map<string, SessionRow>();
          let frontier: SessionRow[] = await select(tx)
            .from(sessions)
            .where(inArray(sessions.session_id, roots))
            .all();
          if (frontier.length !== roots.length) throw new EntityNotFoundError('Session', ids[0]!);
          while (frontier.length) {
            const newRows = frontier.filter((row) => !rows.has(row.session_id));
            for (const row of newRows) rows.set(row.session_id, row);
            if (!includeChildren || !newRows.length) break;
            const parents = newRows.map((row) => row.session_id);
            frontier = await select(tx)
              .from(sessions)
              .where(
                or(
                  inArray(sessions.parent_session_id, parents),
                  inArray(sessions.forked_from_session_id, parents)
                )
              )
              .all();
          }
          return rows;
        };
        const snapshot = await collect();
        const branchesToLock = [
          ...new Set([...snapshot.values()].map((row) => row.branch_id)),
        ].sort();
        const boards = new Map<string, UUID | null>();
        for (const branchId of branchesToLock) {
          const branch = await lockBranchForAdmission(tx, branchId);
          boards.set(branchId, (branch.board_id ?? null) as UUID | null);
        }
        const targets = [...snapshot.keys()].sort();
        for (const id of targets) {
          await lockRowForUpdate(tx, this.db, sessions, eq(sessions.session_id, id));
        }
        const locked = await collect();
        if (
          snapshot.size !== locked.size ||
          targets.some((id) => locked.get(id)?.branch_id !== snapshot.get(id)?.branch_id)
        ) {
          throw new SessionWorkspaceDeletionConflict(
            'Session tree changed during deletion. Refresh and try again.'
          );
        }
        await lockRowForUpdate(tx, this.db, tasks, inArray(tasks.session_id, targets));
        if (
          requireEmptyRoots &&
          (await select(tx, { id: tasks.task_id })
            .from(tasks)
            .where(inArray(tasks.session_id, roots))
            .limit(1)
            .one())
        ) {
          throw new SessionWorkspaceDeletionConflict(
            'Cannot complete tool switch: the session has gained tasks. Refresh and try again — the in-flight work has not been touched.'
          );
        }
        if (
          await select(tx, { id: tasks.task_id })
            .from(tasks)
            .where(and(inArray(tasks.session_id, targets), unsettledTaskWorkspaceProducer(tx)))
            .limit(1)
            .one()
        ) {
          throw new SessionWorkspaceProducerConflict(
            'Cannot delete the session tree while it has unfinished tasks or unverified termination.'
          );
        }
        await deleteFrom(tx, sessions).where(inArray(sessions.session_id, targets)).run();
        return [...locked.values()].map((row) =>
          this.rowToSession(row, boards.get(row.branch_id) ?? null, baseUrl)
        );
      },
      { sqliteImmediate: true, sqliteBusyRetries: 9 }
    );
  }

  /**
   * Find sessions with running tasks
   */
  async findRunning(): Promise<Session[]> {
    return this.findByStatus(SessionStatus.RUNNING);
  }

  /**
   * Count total sessions
   */
  async count(): Promise<number> {
    try {
      const result = await select(this.db, { count: sql<number>`count(*)` }).from(sessions).one();

      return result?.count ?? 0;
    } catch (error) {
      throw new RepositoryError(
        `Failed to count sessions: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find the session that corresponds to one specific scheduled run.
   *
   * Used by the scheduler to dedup: "is there already a session for
   * (schedule_id, scheduled_run_at)?". PostgreSQL uses the tenant-aware
   * covering index `sessions_schedule_run_unique
   * (tenant_id, schedule_id, scheduled_run_at)`; SQLite uses the standalone
   * two-column equivalent. The lookup is O(log n), not a full table scan.
   *
   * Returns the matching session (with branch_board_id + url populated
   * like the other readers in this repo) or null if no match.
   */
  async findScheduleRun(
    scheduleId: import('@agor/core/types').ScheduleID,
    scheduledRunAt: number
  ): Promise<Session | null> {
    try {
      const baseUrl = await getBaseUrl(this.db);
      const result = await select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(
          and(eq(sessions.schedule_id, scheduleId), eq(sessions.scheduled_run_at, scheduledRunAt))
        )
        .one();
      if (!result) return null;
      const r = result as {
        sessions: SessionRow;
        branches?: { board_id?: string } | null;
      };
      const boardId = (r.branches?.board_id ?? null) as UUID | null;
      return this.rowToSession(r.sessions, boardId, baseUrl);
    } catch (error) {
      throw new RepositoryError(
        `Failed to find scheduled run: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /** Bounded routing-only discovery for recoverable scheduler initialization. */
  async findIncompleteScheduledRefs(
    limit = 25,
    after?: IncompleteScheduledSessionCursor,
    options?: { eligibleAt?: number }
  ): Promise<IncompleteScheduledSessionRef[]> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1_000) {
      throw new RepositoryError('Incomplete scheduled Session limit must be between 1 and 1000');
    }
    const tenantColumn = (sessions as unknown as { tenant_id?: unknown }).tenant_id;
    const columns = {
      session_id: sessions.session_id,
      schedule_id: sessions.schedule_id,
      scheduled_run_at: sessions.scheduled_run_at,
      created_at: sessions.created_at,
      ...(isPostgresDatabase(this.db) && tenantColumn ? { tenant_id: tenantColumn } : {}),
    };
    const afterCondition = after
      ? or(
          gt(sessions.created_at, new Date(after.created_at)),
          and(
            eq(sessions.created_at, new Date(after.created_at)),
            gt(sessions.session_id, after.session_id)
          )
        )
      : undefined;
    // Production retry eligibility uses the same database clock that authors
    // retry deadlines. eligibleAt exists only for deterministic repository tests.
    const retryEligibilityTime =
      options?.eligibleAt !== undefined
        ? new Date(options.eligibleAt)
        : isPostgresDatabase(this.db)
          ? sql`CURRENT_TIMESTAMP`
          : sql`CAST(strftime('%s', 'now') AS integer) * 1000`;
    const rows = await select(this.db, columns)
      .from(sessions)
      .where(
        and(
          eq(sessions.scheduled_from_branch, true),
          isNotNull(sessions.scheduled_run_at),
          isNull(sessions.scheduler_init_completed_at),
          or(
            isNull(sessions.scheduler_init_failure_code),
            and(
              isNotNull(sessions.scheduler_init_retry_at),
              lte(sessions.scheduler_init_retry_at, retryEligibilityTime)
            )
          ),
          afterCondition
        )
      )
      .orderBy(asc(sessions.created_at), asc(sessions.session_id))
      .limit(limit)
      .all();
    return (rows as Array<Record<string, unknown>>).map((row) => ({
      session_id: row.session_id as SessionID,
      ...(typeof row.schedule_id === 'string'
        ? { schedule_id: row.schedule_id as import('@agor/core/types').ScheduleID }
        : {}),
      scheduled_run_at: Number(row.scheduled_run_at),
      created_at:
        row.created_at instanceof Date
          ? row.created_at.getTime()
          : new Date(row.created_at as string | number).getTime(),
      ...(typeof row.tenant_id === 'string' ? { tenant_id: row.tenant_id } : {}),
    }));
  }

  async isScheduledInitializationComplete(sessionId: SessionID): Promise<boolean> {
    const row = await select(this.db, { completedAt: sessions.scheduler_init_completed_at })
      .from(sessions)
      .where(eq(sessions.session_id, sessionId))
      .one();
    return row?.completedAt != null;
  }

  /** Conditional/idempotent completion marker written after schedule finalization. */
  async markScheduledInitializationComplete(sessionId: SessionID): Promise<boolean> {
    const result = await update(this.db, sessions)
      .set({
        scheduler_init_completed_at: new Date(),
        scheduler_init_failure_code: null,
        scheduler_init_failure_stage: null,
        scheduler_init_retry_at: null,
      })
      .where(
        and(
          eq(sessions.session_id, sessionId),
          eq(sessions.scheduled_from_branch, true),
          isNull(sessions.scheduler_init_completed_at),
          or(
            isNull(sessions.scheduler_init_failure_code),
            isNotNull(sessions.scheduler_init_retry_at)
          )
        )
      )
      .run();
    return result.rowsAffected === 1;
  }

  /** Persist a sanitized retry diagnosis without reviving a completed occurrence. */
  async markScheduledInitializationRetry(input: {
    sessionId: SessionID;
    code: 'initialization_transient';
    stage: SchedulerInitializationStage;
  }): Promise<{ recorded: boolean; attempt: number; retryAt: number }> {
    return runDatabaseTransaction(this.db, async (txDb) => {
      await lockRowForUpdate(txDb, this.db, sessions, eq(sessions.session_id, input.sessionId));
      const current = await select(txDb)
        .from(sessions)
        .where(eq(sessions.session_id, input.sessionId))
        .one();
      const attempt = (current?.scheduler_init_attempt_count ?? 0) + 1;
      const delayMs = Math.min(15 * 60_000, 5_000 * 2 ** Math.min(attempt - 1, 8));
      const databaseNowRow = await select(txDb, {
        now: isPostgresDatabase(this.db)
          ? sql<number>`EXTRACT(EPOCH FROM CURRENT_TIMESTAMP) * 1000`
          : sql<number>`CAST(strftime('%s', 'now') AS integer) * 1000`,
      })
        .from(sessions)
        .where(eq(sessions.session_id, input.sessionId))
        .one();
      const databaseNow = Number(databaseNowRow?.now ?? Date.now());
      const retryAt = databaseNow + delayMs;
      if (!current) return { recorded: false, attempt, retryAt };
      if (
        !current.scheduled_from_branch ||
        current.scheduler_init_completed_at ||
        (current.scheduler_init_failure_code && !current.scheduler_init_retry_at)
      ) {
        return { recorded: false, attempt, retryAt };
      }
      const result = await update(txDb, sessions)
        .set({
          scheduler_init_failure_code: input.code,
          scheduler_init_failure_stage: input.stage,
          scheduler_init_attempt_count: attempt,
          scheduler_init_retry_at: new Date(retryAt),
        })
        .where(eq(sessions.session_id, input.sessionId))
        .run();
      return { recorded: result.rowsAffected === 1, attempt, retryAt };
    });
  }

  /** Permanently diagnose an occurrence while retaining its incomplete marker. */
  async markScheduledInitializationPermanentFailure(input: {
    sessionId: SessionID;
    code: Exclude<SchedulerInitializationFailureCode, 'initialization_transient'>;
    stage: SchedulerInitializationStage;
  }): Promise<'recorded' | 'task_exists' | 'settled'> {
    return runDatabaseTransaction(this.db, async (txDb) => {
      // Prompt admission takes this same row lock before inserting the stable
      // Task. Whichever transition wins is therefore visible to the loser.
      await lockRowForUpdate(txDb, this.db, sessions, eq(sessions.session_id, input.sessionId));
      const current = await select(txDb)
        .from(sessions)
        .where(eq(sessions.session_id, input.sessionId))
        .one();
      if (!current) return 'settled';
      if (
        !current.scheduled_from_branch ||
        current.scheduler_init_completed_at ||
        (current.scheduler_init_failure_code && !current.scheduler_init_retry_at)
      ) {
        return 'settled';
      }
      const durableTask = await select(txDb, { one: sql<number>`1` })
        .from(tasks)
        .where(eq(tasks.session_id, input.sessionId))
        .limit(1)
        .one();
      if (durableTask) return 'task_exists';
      await update(txDb, sessions)
        .set({
          status: SessionStatus.FAILED,
          scheduler_init_failure_code: input.code,
          scheduler_init_failure_stage: input.stage,
          scheduler_init_attempt_count: current.scheduler_init_attempt_count + 1,
          scheduler_init_retry_at: null,
        })
        .where(eq(sessions.session_id, input.sessionId))
        .run();
      return 'recorded';
    });
  }

  /**
   * Find all sessions for a schedule, optionally ordered by scheduled_run_at.
   *
   * Used by the scheduler for retention enforcement (`desc` to keep the
   * newest N) and the run-index count. Uses the same
   * `sessions_schedule_run_unique` as `findScheduleRun`.
   */
  async findByScheduleId(
    scheduleId: import('@agor/core/types').ScheduleID,
    opts: { orderByScheduledRunAt?: 'asc' | 'desc' } = {}
  ): Promise<Session[]> {
    try {
      const baseUrl = await getBaseUrl(this.db);
      let query = select(this.db)
        .from(sessions)
        .leftJoin(branches, eq(sessions.branch_id, branches.branch_id))
        .where(eq(sessions.schedule_id, scheduleId));
      if (opts.orderByScheduledRunAt === 'desc') {
        query = query.orderBy(desc(sessions.scheduled_run_at));
      } else if (opts.orderByScheduledRunAt === 'asc') {
        query = query.orderBy(sessions.scheduled_run_at);
      }
      const results = await query.all();
      return results.map(
        (result: { sessions: SessionRow; branches?: { board_id?: string } | null }) => {
          const boardId = (result.branches?.board_id ?? null) as UUID | null;
          return this.rowToSession(result.sessions, boardId, baseUrl);
        }
      );
    } catch (error) {
      throw new RepositoryError(
        `Failed to find sessions by schedule: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Count sessions linked to a schedule. Used by the scheduler to
   * compute the `run_index` ('this is the Nth run of schedule X') for
   * the spawned session's `custom_context.scheduled_run`.
   */
  async countByScheduleId(scheduleId: import('@agor/core/types').ScheduleID): Promise<number> {
    try {
      const result = await select(this.db, { count: sql<number>`count(*)` })
        .from(sessions)
        .where(eq(sessions.schedule_id, scheduleId))
        .one();
      return Number(result?.count ?? 0);
    } catch (error) {
      throw new RepositoryError(
        `Failed to count sessions by schedule: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * True iff at least one session in this branch has a status in the
   * given set. Generic primitive — the caller owns the policy and selects
   * the appropriate canonical lifecycle set from `@agor/core/types`.
   *
   * Implemented as an existence probe (`SELECT 1 ... LIMIT 1`) rather
   * than a COUNT so busy branches don't pay the cost of counting every
   * matching row.
   */
  async existsInBranchWithStatuses(
    branchId: import('@agor/core/types').BranchID,
    statuses: ReadonlyArray<Session['status']>
  ): Promise<boolean> {
    if (statuses.length === 0) return false;
    try {
      const row = await select(this.db, { one: sql<number>`1` })
        .from(sessions)
        .where(and(eq(sessions.branch_id, branchId), inArray(sessions.status, [...statuses])))
        .limit(1)
        .one();
      return row != null;
    } catch (error) {
      throw new RepositoryError(
        `Failed to probe sessions in branch: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * True iff at least one session for this schedule has a status in the
   * given set. Used by the scheduler's per-schedule concurrency guard.
   */
  async existsInScheduleWithStatuses(
    scheduleId: import('@agor/core/types').ScheduleID,
    statuses: ReadonlyArray<Session['status']>
  ): Promise<boolean> {
    if (statuses.length === 0) return false;
    try {
      const row = await select(this.db, { one: sql<number>`1` })
        .from(sessions)
        .where(and(eq(sessions.schedule_id, scheduleId), inArray(sessions.status, [...statuses])))
        .limit(1)
        .one();
      return row != null;
    } catch (error) {
      throw new RepositoryError(
        `Failed to probe sessions in schedule: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Scheduler admission probe covering both an active Session and the narrow
   * initialization window before its first Task reaches DISPATCHING. A
   * completed scheduled session is IDLE with only terminal tasks and does not
   * block the next occurrence.
   */
  async existsActiveOrInitializingInSchedule(
    scheduleId: import('@agor/core/types').ScheduleID,
    activeSessionStatuses: ReadonlySet<Session['status']>,
    activeTaskStatuses: ReadonlySet<import('@agor/core/types').Task['status']>
  ): Promise<boolean> {
    const activeSession =
      activeSessionStatuses.size > 0
        ? inArray(sessions.status, [...activeSessionStatuses])
        : sql`false`;
    const taskIsActive =
      activeTaskStatuses.size > 0 ? inArray(tasks.status, [...activeTaskStatuses]) : sql`false`;
    try {
      const row = await select(this.db, { one: sql<number>`1` })
        .from(sessions)
        .where(
          and(
            eq(sessions.schedule_id, scheduleId),
            or(
              activeSession,
              // New scheduled Sessions remain initialization-active until the
              // scheduler writes its internal completion marker. Migrations
              // backfill historical Sessions so old no-Task rows do not block
              // a schedule forever.
              and(
                isNull(sessions.scheduler_init_completed_at),
                or(
                  isNull(sessions.scheduler_init_failure_code),
                  isNotNull(sessions.scheduler_init_retry_at)
                )
              ),
              sql`EXISTS (SELECT 1 FROM ${tasks} WHERE ${tasks.session_id} = ${sessions.session_id} AND ${taskIsActive})`
            )
          )
        )
        .limit(1)
        .one();
      return row != null;
    } catch (error) {
      throw new RepositoryError(
        `Failed to probe active or initializing scheduled sessions: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }

  /**
   * Find all sessions in branches accessible to a user (optimized RBAC query)
   *
   * Uses the normalized branch-access predicate in one joined query instead
   * of N+1 point checks. Its direct-entry, additive-group, and unmatched-Others
   * precedence is shared with branch inventory and point authorization.
   *
   * Also populates board_id and url via the branches JOIN.
   *
   * @param userId - User ID to check access for
   * @param boardId - Optional board filter, pushed down to SQL via the branch
   *                  join (session → branch → board). Lets callers scope to a
   *                  single board without an in-memory pass.
   * @returns Array of accessible sessions with urls populated
   */
  async findAccessibleSessions(userId: UUID, boardId?: UUID): Promise<Session[]> {
    const baseUrl = await getBaseUrl(this.db);

    // Join branches for board_id (exposed as Session.branch_board_id).
    // No boards join needed — flat `/s/<short>/` URLs don't carry a slug.
    const accessCondition = inVisibleBranchSet(this.db, userId, sessions.branch_id, { boardId });
    const whereCondition = boardId
      ? and(accessCondition, eq(branches.board_id, boardId))
      : accessCondition;
    const results = await select(this.db)
      .from(sessions)
      .innerJoin(branches, eq(sessions.branch_id, branches.branch_id))
      .where(whereCondition)
      .all();

    const seen = new Set<string>();
    const sessionsOut: Session[] = [];
    for (const result of results as Array<{
      sessions: SessionRow;
      branches?: { board_id?: string } | null;
      boards?: { slug?: string | null } | null;
    }>) {
      if (seen.has(result.sessions.session_id)) continue;
      seen.add(result.sessions.session_id);
      const boardId = (result.branches?.board_id ?? null) as UUID | null;
      sessionsOut.push(this.rowToSession(result.sessions, boardId, baseUrl));
    }
    return sessionsOut;
  }

  /**
   * Enrich a single session with last assistant message
   *
   * @param session - Session to enrich
   * @param truncationLength - Maximum length for last_message (default: 500)
   * @returns Session with last_message added
   */
  async enrichWithLastMessage(
    session: Session,
    truncationLength = 500
  ): Promise<SessionWithLastMessage> {
    const enriched = await this.enrichManyWithLastMessage([session], truncationLength);
    return enriched[0] || session;
  }

  /**
   * Enrich multiple sessions with last assistant message (batch operation)
   *
   * Fetches the most recent assistant message for each session.
   *
   * @param sessions - Array of sessions to enrich
   * @param truncationLength - Maximum length for last_message (default: 500)
   * @returns Array of sessions with last_message added
   */
  async enrichManyWithLastMessage(
    sessions: Session[],
    truncationLength = 500
  ): Promise<SessionWithLastMessage[]> {
    // Quick path: if no sessions, return empty array
    if (sessions.length === 0) {
      return [];
    }

    try {
      const sessionIds = sessions.map((s) => s.session_id);

      const lastMessageBySession = new Map<string, string>();
      const lastMessages = await findLatestAssistantMessages(this.db, sessionIds);
      for (const lastMessage of lastMessages) {
        lastMessageBySession.set(
          lastMessage.session_id,
          truncateMessageText(extractMessageText(lastMessage.data), truncationLength)
        );
      }

      // Enrich sessions with last message
      return sessions.map((session) => {
        const lastMessage = lastMessageBySession.get(session.session_id) || '';
        return {
          ...session,
          last_message: lastMessage,
        };
      });
    } catch (error) {
      console.warn(
        'Failed to enrich sessions with last message:',
        error instanceof Error ? error.message : String(error)
      );
      // Return sessions without last message on error
      return sessions.map((session) => ({ ...session, last_message: '' }));
    }
  }

  /**
   * Check whether a session with the given id exists. Used by the MCP-token
   * validation path to reject tokens whose session has been deleted.
   */
  async exists(sessionId: string): Promise<boolean> {
    try {
      const row = (await select(this.db)
        .from(sessions)
        .where(eq(sessions.session_id, sessionId))
        .one()) as { session_id?: string } | null | undefined;
      return row != null;
    } catch (error) {
      throw new RepositoryError(
        `Failed to check session existence: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}
