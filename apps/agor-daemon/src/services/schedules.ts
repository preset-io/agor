/**
 * Schedules Service
 *
 * Provides REST + WebSocket API for first-class schedules. Uses the
 * DrizzleService adapter with `ScheduleRepository`. RBAC is wired in
 * `register-hooks.ts`. Every write needs the branch Manager tier because a
 * schedule spawns unattended runs, the same bar as triggering one:
 *   - find:    view (via scopeScheduleQuery)
 *   - get:     view (via loadScheduleAndBranch + ensureBranchPermission)
 *   - create:  all
 *   - patch:   all, and only the creator (or a superadmin) may edit
 *   - remove:  all
 *   - run-now: all, creator only (custom REST verb in register-routes.ts)
 * The scheduler re-checks the creator's Manager access at every fire.
 */

import { materializeAgenticToolConfiguration } from '@agor/agentic-tools/config';
import {
  AgenticConfigurationResolutionError,
  InvalidScheduleAgenticToolConfigError,
  normalizeScheduleAgenticToolConfig,
  PAGINATION,
} from '@agor/core/config';
import {
  MCPServerRepository,
  runWithTenantDatabaseTransaction,
  ScheduleRepository,
  SessionRepository,
  type TenantScopeAwareDatabase,
} from '@agor/core/db';
import { BadRequest, Forbidden, NotFound } from '@agor/core/feathers';
import { isMCPServerUsableBy } from '@agor/core/mcp';
import { isInvalidModelConfigError } from '@agor/core/models';
import type {
  AuthenticatedParams,
  BranchID,
  PersistedScheduleAgenticToolConfig,
  QueryParams,
  Schedule,
  ScheduleAgenticToolConfig,
  ScheduleCreateData,
  SchedulePatchData,
  UserID,
  UUID,
} from '@agor/core/types';
import {
  EXECUTING_SESSION_STATUSES,
  NONTERMINAL_TASK_STATUSES,
  SCHEDULE_CREATE_WRITE_FIELDS,
  SCHEDULE_PATCH_WRITE_FIELDS,
} from '@agor/core/types';
import { getNextRuns } from '@agor/core/utils/cron';
import { DrizzleService } from '../adapters/drizzle';
import {
  materializedAgenticToolConfigurationToScheduleConfig,
  scheduleAgenticToolConfigToSource,
} from '../utils/agentic-configuration-sources.js';
import {
  scheduleCadenceChanged,
  validateScheduleExecutionPolicy,
} from '../utils/schedule-hooks.js';
import { assertServiceWriteFields, pickWriteFields } from '../utils/write-data-boundary.js';

/**
 * Public Schedule transport surface. `update` is deliberately absent so
 * whole-row `PUT` never reaches the inherited DrizzleService implementation.
 */
export const SCHEDULES_SERVICE_TRANSPORT_METHODS = [
  'find',
  'get',
  'create',
  'patch',
  'remove',
] as const;

export type ScheduleParams = QueryParams<{
  branch_id?: BranchID;
  enabled?: boolean;
  created_by?: UUID;
}> &
  AuthenticatedParams & { schedule?: Schedule };

function validateSerialCadence(schedule: ScheduleCreateData | Schedule): void {
  if (schedule.agentic_tool_config?.execution_policy !== 'serial_deadline_v1') return;
  const timezone = schedule.timezone_mode === 'local' ? schedule.timezone : 'UTC';
  let upcoming: number[];
  try {
    upcoming = getNextRuns(schedule.cron_expression, 16, new Date(), timezone);
  } catch {
    throw new BadRequest('Invalid cron expression or timezone for serial execution.');
  }
  // Below five minutes the catch-up cap cannot leave both a useful window
  // and the checkpoint reserve. Very short recurring intervals cannot drain.
  if (upcoming.slice(1).some((tick, i) => tick - upcoming[i] < 5 * 60_000)) {
    throw new BadRequest('Serial deadline schedules need at least five minutes between runs.');
  }
}

type PersistedScheduleCreateData = Omit<ScheduleCreateData, 'agentic_tool_config'> & {
  agentic_tool_config?: PersistedScheduleAgenticToolConfig;
  created_by?: Schedule['created_by'];
  next_run_at?: Schedule['next_run_at'];
};

type PersistedSchedulePatchData = Omit<SchedulePatchData, 'agentic_tool_config'> & {
  agentic_tool_config?: PersistedScheduleAgenticToolConfig;
  next_run_at?: Schedule['next_run_at'];
};

type PersistedScheduleWriteData = PersistedScheduleCreateData | PersistedSchedulePatchData;

export class SchedulesService extends DrizzleService<
  Schedule,
  PersistedScheduleWriteData,
  ScheduleParams
> {
  private db: TenantScopeAwareDatabase;

  constructor(db: TenantScopeAwareDatabase) {
    const repo = new ScheduleRepository(db);
    super(repo, {
      id: 'schedule_id',
      resourceType: 'Schedule',
      paginate: {
        default: PAGINATION.DEFAULT_LIMIT,
        max: PAGINATION.MAX_LIMIT,
      },
    });
    this.db = db;
  }

  private async validateConfig(
    config: ScheduleAgenticToolConfig,
    userId?: UserID
  ): Promise<PersistedScheduleAgenticToolConfig> {
    try {
      const materialized = await materializeAgenticToolConfiguration(this.db, {
        tool: config.agentic_tool,
        source: scheduleAgenticToolConfigToSource(config),
        executionOwnerId: userId,
      });
      return materializedAgenticToolConfigurationToScheduleConfig(config, materialized);
    } catch (error) {
      if (error instanceof AgenticConfigurationResolutionError) {
        throw new BadRequest('Selected agentic configuration is not available');
      }
      if (isInvalidModelConfigError(error)) throw new BadRequest(error.message);
      throw error;
    }
  }

  /** Runs attach servers as the creator: reject unusable ones on save; missing ones are skipped at run time. */
  private async validateMcpServers(serverIds: string[], runAsUserId?: UserID): Promise<void> {
    const repo = new MCPServerRepository(this.db);
    for (const serverId of serverIds) {
      const server = await repo.getWriteAuthorityProjection(serverId);
      if (server && !isMCPServerUsableBy(server, runAsUserId)) {
        throw new Forbidden(
          `MCP server ${serverId} is private to another user. Schedules run as their creator, so only shared servers or servers the creator owns can be attached.`
        );
      }
    }
  }

  private normalizeConfig(config: PersistedScheduleAgenticToolConfig): ScheduleAgenticToolConfig {
    try {
      return normalizeScheduleAgenticToolConfig(config);
    } catch (error) {
      if (error instanceof InvalidScheduleAgenticToolConfigError) {
        throw new BadRequest(error.message);
      }
      throw error;
    }
  }

  async create(data: ScheduleCreateData, params?: ScheduleParams) {
    const rawData = data as unknown as Record<string, unknown>;
    const prepared = assertServiceWriteFields(
      'Schedule',
      rawData,
      SCHEDULE_CREATE_WRITE_FIELDS,
      params,
      ['created_by', 'next_run_at']
    );
    data = pickWriteFields<ScheduleCreateData>(rawData, SCHEDULE_CREATE_WRITE_FIELDS);

    validateScheduleExecutionPolicy(data);
    validateSerialCadence(data);
    const creatorId = params?.user?.user_id as UserID | undefined;
    const agenticToolConfig = data.agentic_tool_config
      ? await this.validateConfig(this.normalizeConfig(data.agentic_tool_config), creatorId)
      : undefined;
    const trustedCreatedBy =
      creatorId ?? (prepared ? (rawData.created_by as UserID | undefined) : undefined);
    if (data.mcp_server_ids?.length) {
      await this.validateMcpServers(data.mcp_server_ids, trustedCreatedBy);
    }
    const trustedData: PersistedScheduleCreateData = {
      ...data,
      ...(agenticToolConfig ? { agentic_tool_config: agenticToolConfig } : {}),
      ...(trustedCreatedBy ? { created_by: trustedCreatedBy } : {}),
      ...(prepared && typeof rawData.next_run_at === 'number'
        ? { next_run_at: rawData.next_run_at }
        : {}),
    };
    return super.create(trustedData, params);
  }

  async patch(id: string | null, data: SchedulePatchData, params?: ScheduleParams) {
    const rawData = data as Record<string, unknown>;
    const prepared = assertServiceWriteFields(
      'Schedule',
      rawData,
      SCHEDULE_PATCH_WRITE_FIELDS,
      params,
      ['next_run_at']
    );
    data = pickWriteFields<SchedulePatchData>(rawData, SCHEDULE_PATCH_WRITE_FIELDS);

    if (id === null) throw new BadRequest('Schedule configuration cannot be multi-patched');
    const current = await this.get(id, params);

    let agenticToolConfig: PersistedScheduleAgenticToolConfig | undefined;
    if (data.agentic_tool_config || data.mcp_server_ids?.length) {
      if (data.agentic_tool_config) {
        agenticToolConfig = await this.validateConfig(
          this.normalizeConfig(data.agentic_tool_config),
          current.created_by as UserID
        );
      }
      if (data.mcp_server_ids?.length) {
        await this.validateMcpServers(data.mcp_server_ids, current.created_by as UserID);
      }
    }
    const trustedData: PersistedSchedulePatchData = {
      ...data,
      ...(agenticToolConfig ? { agentic_tool_config: agenticToolConfig } : {}),
      ...(prepared && typeof rawData.next_run_at === 'number'
        ? { next_run_at: rawData.next_run_at }
        : {}),
    };
    return runWithTenantDatabaseTransaction(this.db, undefined, async (db) => {
      const schedules = new ScheduleRepository(db);
      await schedules.lockForRunAdmission(current.schedule_id);
      const locked = await schedules.findById(current.schedule_id);
      if (!locked) throw new NotFound('Schedule not found');
      if (
        trustedData.agentic_tool_config &&
        trustedData.agentic_tool_config.execution_policy === undefined &&
        locked.agentic_tool_config.execution_policy !== undefined
      ) {
        trustedData.agentic_tool_config.execution_policy =
          locked.agentic_tool_config.execution_policy;
      }
      const merged = {
        ...locked,
        ...Object.fromEntries(
          Object.entries(trustedData).filter(([, value]) => value !== undefined)
        ),
      };
      validateScheduleExecutionPolicy(merged);
      const oldPolicy = locked.agentic_tool_config.execution_policy;
      const newPolicy = merged.agentic_tool_config.execution_policy;
      if (oldPolicy === 'serial_deadline_v1' || newPolicy === 'serial_deadline_v1') {
        const cadenceChanged = scheduleCadenceChanged(locked, data);
        if (oldPolicy !== newPolicy || cadenceChanged) {
          validateSerialCadence(merged);
          if (
            (locked.next_run_at !== undefined && locked.next_run_at <= Date.now()) ||
            (await new SessionRepository(db).existsActiveOrInitializingInSchedule(
              locked.schedule_id,
              EXECUTING_SESSION_STATUSES,
              NONTERMINAL_TASK_STATUSES
            )) ||
            (await schedules.findSerialAdmissionHold(locked.schedule_id)) !== null
          ) {
            throw new BadRequest(
              'Schedule must be quiescent before changing serial deadline policy or cadence. Drain active and unapplied work first.'
            );
          }
        }
        // A before-hook may have inspected a stale legacy row while another
        // request enabled serial execution. Preserve the locked cursor on no-op edits.
        if (!cadenceChanged && locked.next_run_at !== undefined) delete trustedData.next_run_at;
      }
      return schedules.update(locked.schedule_id, trustedData);
    });
  }
}

export function createSchedulesService(db: TenantScopeAwareDatabase): SchedulesService {
  return new SchedulesService(db);
}
