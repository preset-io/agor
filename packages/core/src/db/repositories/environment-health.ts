import { and, asc, eq, gt, or, sql } from 'drizzle-orm';
import type { DistributedWorkIdentity } from '../../coordination';
import type { BranchEnvironmentInstance, BranchID, TenantID } from '../../types';
import { hasActiveEnvironmentCommand } from '../../types/environment-command';
import type { Database, SystemDatabase } from '../client';
import {
  isPostgresDatabase,
  jsonExtract,
  lockRowForUpdate,
  runDatabaseTransaction,
  select,
  tryLockRowForUpdate,
  update,
} from '../database-wrapper';
import { branches } from '../schema';
import { EntityNotFoundError, RepositoryError } from './base';

const UNCHANGED_HEALTH_RECORD_INTERVAL_MS = 60_000;

export interface EnvironmentHealthRoutingRef {
  branch_id: BranchID;
  tenant_id: TenantID;
}

export interface EnvironmentHealthRoutingCursor {
  tenant_id: TenantID;
  branch_id: BranchID;
}

export interface EnvironmentHealthClaim {
  branch_id: BranchID;
  claim_token: string;
  claim_generation: number;
  environment_generation: number;
  claimed_at: string;
  lease_expires_at: string;
  instance_id: string;
  boot_id: string;
}

export type EnvironmentHealthClaimResult =
  | { outcome: 'claimed'; claim: EnvironmentHealthClaim }
  | { outcome: 'held'; lease_expires_at: string | null }
  | { outcome: 'not_due'; next_observation_at: string }
  | { outcome: 'unavailable' };

export interface EnvironmentHealthObservation {
  status: 'healthy' | 'unhealthy' | 'unknown';
  message: string;
  /** Network failures during startup preserve the historical grace behavior. */
  recordWhileStarting: boolean;
}

export type EnvironmentHealthCommitResult =
  | { outcome: 'stale' }
  | {
      outcome: 'committed';
      mutated: boolean;
      stateChanged: boolean;
      environmentStatus: 'starting' | 'running';
    };

/**
 * System-scope discovery exposes routing metadata only. The RLS capability
 * policy independently limits rows to non-archived active environments.
 */
export class EnvironmentHealthDiscoveryRepository {
  constructor(private readonly db: SystemDatabase) {}

  async findActiveRefs(options: {
    limit: number;
    after?: EnvironmentHealthRoutingCursor;
  }): Promise<EnvironmentHealthRoutingRef[]> {
    if (!isPostgresDatabase(this.db)) {
      throw new RepositoryError('Distributed environment health discovery requires PostgreSQL');
    }
    if (!Number.isInteger(options.limit) || options.limit <= 0 || options.limit > 1_000) {
      throw new RepositoryError('Environment health discovery limit must be between 1 and 1000');
    }
    const tenantColumn = (branches as unknown as { tenant_id?: typeof branches.branch_id })
      .tenant_id;
    if (!tenantColumn) {
      throw new RepositoryError('Environment health discovery requires tenant metadata');
    }
    const status = sql`${jsonExtract(this.db, branches.data, 'environment_instance.status')}`;
    const after = options.after
      ? or(
          gt(tenantColumn, options.after.tenant_id),
          and(
            eq(tenantColumn, options.after.tenant_id),
            gt(branches.branch_id, options.after.branch_id)
          )
        )
      : undefined;
    const rows = await select(this.db, {
      branch_id: branches.branch_id,
      tenant_id: tenantColumn,
    })
      .from(branches)
      .where(
        and(
          eq(branches.archived, false),
          or(eq(status, 'starting'), eq(status, 'running'), eq(status, 'stopping')),
          after
        )
      )
      .orderBy(asc(tenantColumn), asc(branches.branch_id))
      .limit(options.limit)
      .all();

    return rows.map((row: { branch_id: string; tenant_id: string | null }) => {
      if (!row.tenant_id) {
        throw new RepositoryError(
          `Environment health discovery returned branch ${row.branch_id} without tenant metadata`
        );
      }
      return {
        branch_id: row.branch_id as BranchID,
        tenant_id: row.tenant_id as TenantID,
      };
    });
  }
}

interface ClaimGateRow {
  archived: boolean;
  environment_health_claim_token: string | null;
  environment_health_claim_expires_at: Date | string | number | null;
  environment_health_next_observation_at: Date | string | number | null;
}

/** Why a claim must not be taken now, or null when the branch is claimable. */
function claimGateRefusal(
  row: ClaimGateRow,
  status: string | null | undefined,
  now: Date,
  ignoreCooldown: boolean
): EnvironmentHealthClaimResult | null {
  if (row.archived || (status !== 'starting' && status !== 'running')) {
    return { outcome: 'unavailable' };
  }
  if (
    row.environment_health_claim_token &&
    row.environment_health_claim_expires_at &&
    new Date(row.environment_health_claim_expires_at).getTime() > now.getTime()
  ) {
    return {
      outcome: 'held',
      lease_expires_at: new Date(row.environment_health_claim_expires_at).toISOString(),
    };
  }
  // A cleared token means the previous observation completed and set a
  // fleet-wide cooldown. An expired token means its owner died, so
  // takeover is admitted after lease expiry regardless of the cooldown.
  if (
    !ignoreCooldown &&
    !row.environment_health_claim_token &&
    row.environment_health_next_observation_at &&
    new Date(row.environment_health_next_observation_at).getTime() > now.getTime()
  ) {
    return {
      outcome: 'not_due',
      next_observation_at: new Date(row.environment_health_next_observation_at).toISOString(),
    };
  }
  return null;
}

/** Thin, tenant-scoped coordination and fenced-result API. */
export class EnvironmentHealthRepository {
  constructor(private readonly db: Database) {}

  private validateClaimInput(input: {
    claimToken: string;
    leaseDurationMs: number;
    identity: DistributedWorkIdentity;
  }): void {
    if (!input.claimToken.trim())
      throw new RepositoryError('Environment health claim token required');
    if (!input.identity.instanceId.trim() || !input.identity.bootId.trim()) {
      throw new RepositoryError('Environment health diagnostic identity required');
    }
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) {
      throw new RepositoryError('Environment health claim lease must be a positive integer');
    }
  }

  private async mutationNow(txDb: Database, branchId: BranchID): Promise<Date> {
    if (!isPostgresDatabase(this.db)) return new Date();
    // CURRENT_TIMESTAMP is fixed at transaction start in PostgreSQL. These
    // transactions may wait on the branch row lock, so use wall-clock database
    // time after lock acquisition for lease/cooldown fencing.
    const row = await select(txDb, { value: sql<Date>`clock_timestamp()` })
      .from(branches)
      .where(eq(branches.branch_id, branchId))
      .one();
    if (!row) throw new EntityNotFoundError('Branch', branchId);
    return row.value instanceof Date ? row.value : new Date(row.value);
  }

  /**
   * Lock-free read of the claim gate. Most scans find a live owner or a
   * cooldown; answering those without the row lock keeps replicas from queuing
   * behind each other. A stale read can only defer an observation to the next
   * scan, never admit one: a branch that looks claimable re-validates under the
   * lock.
   */
  async peekClaimRefusal(
    branchId: BranchID,
    options: { ignoreCooldown?: boolean; admitCommandAttempts?: boolean } = {}
  ): Promise<EnvironmentHealthClaimResult | null> {
    const row = await select(this.db, {
      archived: branches.archived,
      command_attempt_id: sql<
        string | null
      >`${jsonExtract(this.db, branches.data, 'environment_instance.command_attempt.id')}`,
      command_attempt_finished_at: sql<
        string | null
      >`${jsonExtract(this.db, branches.data, 'environment_instance.command_attempt.finished_at')}`,
      status: sql<
        string | null
      >`${jsonExtract(this.db, branches.data, 'environment_instance.status')}`,
      environment_health_claim_token: branches.environment_health_claim_token,
      environment_health_claim_expires_at: branches.environment_health_claim_expires_at,
      environment_health_next_observation_at: branches.environment_health_next_observation_at,
      now: isPostgresDatabase(this.db)
        ? sql<Date | null>`clock_timestamp()`
        : sql<Date | null>`NULL`,
    })
      .from(branches)
      .where(eq(branches.branch_id, branchId))
      .one();
    if (!row) return { outcome: 'unavailable' };
    // An unfinished lifecycle command may need expiring, which the caller does
    // after loading the branch; never let a claim gate hide it.
    if (
      options.admitCommandAttempts &&
      row.command_attempt_id != null &&
      row.command_attempt_finished_at == null
    ) {
      return null;
    }
    const now = row.now ? new Date(row.now) : new Date();
    return claimGateRefusal(row, row.status, now, !!options.ignoreCooldown);
  }

  async claim(input: {
    branchId: BranchID;
    claimToken: string;
    leaseDurationMs: number;
    identity: DistributedWorkIdentity;
    /** Explicit user probes may bypass cadence cooldown, never a live owner. */
    ignoreCooldown?: boolean;
  }): Promise<EnvironmentHealthClaimResult> {
    this.validateClaimInput(input);
    const refusal = await this.peekClaimRefusal(input.branchId, {
      ignoreCooldown: !!input.ignoreCooldown,
    });
    if (refusal) return refusal;
    return runDatabaseTransaction(
      this.db,
      async (txDb): Promise<EnvironmentHealthClaimResult> => {
        // Replicas that pass the peek together race for one due branch; the
        // losers skip it rather than queue behind the winner's transaction.
        if (
          !(await tryLockRowForUpdate(
            txDb,
            this.db,
            branches,
            eq(branches.branch_id, input.branchId)
          ))
        ) {
          return { outcome: 'held', lease_expires_at: null };
        }
        const row = await select(txDb)
          .from(branches)
          .where(eq(branches.branch_id, input.branchId))
          .one();
        if (!row) return { outcome: 'unavailable' };
        const environment = (
          row.data as { environment_instance?: BranchEnvironmentInstance } | undefined
        )?.environment_instance;
        const status = environment?.status;
        const now = await this.mutationNow(txDb, input.branchId);
        const lockedRefusal = claimGateRefusal(row, status, now, !!input.ignoreCooldown);
        if (lockedRefusal?.outcome === 'unavailable') return lockedRefusal;
        const syncAttempt = environment?.source_sync?.active_attempt;
        if (
          syncAttempt &&
          syncAttempt.environment_generation === row.environment_generation &&
          Date.parse(syncAttempt.lease_expires_at) > now.getTime()
        ) {
          return { outcome: 'not_due', next_observation_at: syncAttempt.lease_expires_at };
        }
        if (lockedRefusal) return lockedRefusal;

        const claimGeneration = row.environment_health_claim_generation + 1;
        const expiresAt = new Date(now.getTime() + input.leaseDurationMs);
        await update(txDb, branches)
          .set({
            environment_health_claim_token: input.claimToken,
            environment_health_claimed_at: now,
            environment_health_claim_expires_at: expiresAt,
            environment_health_claim_instance_id: input.identity.instanceId,
            environment_health_claim_boot_id: input.identity.bootId,
            environment_health_claim_generation: claimGeneration,
          })
          .where(eq(branches.branch_id, input.branchId))
          .run();
        return {
          outcome: 'claimed',
          claim: {
            branch_id: input.branchId,
            claim_token: input.claimToken,
            claim_generation: claimGeneration,
            environment_generation: row.environment_generation,
            claimed_at: now.toISOString(),
            lease_expires_at: expiresAt.toISOString(),
            instance_id: input.identity.instanceId,
            boot_id: input.identity.bootId,
          },
        };
      },
      { sqliteImmediate: true }
    );
  }

  /** Renew only a live token bound to the same active lifecycle generation. */
  async renew(input: {
    branchId: BranchID;
    claimToken: string;
    environmentGeneration: number;
    leaseDurationMs: number;
  }): Promise<EnvironmentHealthClaim | null> {
    if (
      !input.claimToken.trim() ||
      !Number.isSafeInteger(input.leaseDurationMs) ||
      input.leaseDurationMs <= 0
    ) {
      throw new RepositoryError('Valid environment health renewal token and duration required');
    }
    return runDatabaseTransaction(
      this.db,
      async (txDb) => {
        await lockRowForUpdate(txDb, this.db, branches, eq(branches.branch_id, input.branchId));
        const row = await select(txDb)
          .from(branches)
          .where(eq(branches.branch_id, input.branchId))
          .one();
        const status = (
          row?.data as { environment_instance?: BranchEnvironmentInstance } | undefined
        )?.environment_instance?.status;
        if (
          !row ||
          row.archived ||
          (status !== 'starting' && status !== 'running') ||
          row.environment_generation !== input.environmentGeneration ||
          row.environment_health_claim_token !== input.claimToken
        ) {
          return null;
        }
        const now = await this.mutationNow(txDb, input.branchId);
        if (
          !row.environment_health_claim_expires_at ||
          new Date(row.environment_health_claim_expires_at).getTime() <= now.getTime()
        ) {
          return null;
        }
        const expiresAt = new Date(now.getTime() + input.leaseDurationMs);
        await update(txDb, branches)
          .set({ environment_health_claim_expires_at: expiresAt })
          .where(
            and(
              eq(branches.branch_id, input.branchId),
              eq(branches.environment_health_claim_token, input.claimToken)
            )
          )
          .run();
        return {
          branch_id: input.branchId,
          claim_token: input.claimToken,
          claim_generation: row.environment_health_claim_generation,
          environment_generation: row.environment_generation,
          claimed_at: new Date(row.environment_health_claimed_at ?? now).toISOString(),
          lease_expires_at: expiresAt.toISOString(),
          instance_id: row.environment_health_claim_instance_id ?? 'unknown',
          boot_id: row.environment_health_claim_boot_id ?? 'unknown',
        };
      },
      { sqliteImmediate: true }
    );
  }

  async claimIsCurrent(input: {
    branchId: BranchID;
    claimToken: string;
    environmentGeneration: number;
  }): Promise<boolean> {
    const expiry = isPostgresDatabase(this.db)
      ? sql`${branches.environment_health_claim_expires_at} > CURRENT_TIMESTAMP`
      : gt(branches.environment_health_claim_expires_at, new Date());
    const status = sql`${jsonExtract(this.db, branches.data, 'environment_instance.status')}`;
    const row = await select(this.db, { branch_id: branches.branch_id })
      .from(branches)
      .where(
        and(
          eq(branches.branch_id, input.branchId),
          eq(branches.archived, false),
          or(eq(status, 'starting'), eq(status, 'running')),
          eq(branches.environment_generation, input.environmentGeneration),
          eq(branches.environment_health_claim_token, input.claimToken),
          expiry
        )
      )
      .one();
    return !!row;
  }

  /**
   * Revalidates status, lifecycle generation, token, and DB-time expiry while
   * holding the row lock, then writes the observation. The worker releases the
   * one-observation claim into a durable cooldown; lifecycle updates revoke it.
   */
  async commit(input: {
    branchId: BranchID;
    claimToken: string;
    environmentGeneration: number;
    observation: EnvironmentHealthObservation;
    /** Explicit probes always record their own observation time. */
    forceRecord?: boolean;
  }): Promise<EnvironmentHealthCommitResult> {
    return runDatabaseTransaction(
      this.db,
      async (txDb) => {
        await lockRowForUpdate(txDb, this.db, branches, eq(branches.branch_id, input.branchId));
        const row = await select(txDb)
          .from(branches)
          .where(eq(branches.branch_id, input.branchId))
          .one();
        const data = row?.data as
          | { environment_instance?: BranchEnvironmentInstance; [key: string]: unknown }
          | undefined;
        const environment = data?.environment_instance;
        const status = environment?.status;
        const now = row ? await this.mutationNow(txDb, input.branchId) : new Date();
        if (
          !row ||
          row.archived ||
          (status !== 'starting' && status !== 'running') ||
          row.environment_generation !== input.environmentGeneration ||
          row.environment_health_claim_token !== input.claimToken ||
          !row.environment_health_claim_expires_at ||
          new Date(row.environment_health_claim_expires_at).getTime() <= now.getTime()
        ) {
          return { outcome: 'stale' };
        }
        const activeEnvironment = environment as BranchEnvironmentInstance;
        const syncAttempt = activeEnvironment.source_sync?.active_attempt;
        if (
          input.observation.status === 'unhealthy' &&
          syncAttempt &&
          syncAttempt.environment_generation === row.environment_generation &&
          Date.parse(syncAttempt.lease_expires_at) > now.getTime()
        ) {
          // Sync can restart the app. Do not turn expected downtime into a
          // persistent red health observation while its lease remains valid.
          return {
            outcome: 'committed',
            environmentStatus: status,
            stateChanged: false,
            mutated: false,
          };
        }

        const shouldRecord =
          status === 'running' ||
          input.observation.status === 'healthy' ||
          input.observation.recordWhileStarting;
        const nextStatus =
          status === 'starting' &&
          input.observation.status === 'healthy' &&
          !hasActiveEnvironmentCommand(activeEnvironment)
            ? 'running'
            : status;
        const previousHealth = activeEnvironment.last_health_check;
        const stateChanged =
          shouldRecord &&
          (nextStatus !== status ||
            previousHealth?.status !== input.observation.status ||
            previousHealth?.message !== input.observation.message);
        // Recording rewrites the whole branch `data` document, so an unchanged
        // result only refreshes its timestamp once per interval.
        const recordedRecently =
          !!previousHealth?.timestamp &&
          now.getTime() - new Date(previousHealth.timestamp).getTime() <
            UNCHANGED_HEALTH_RECORD_INTERVAL_MS;
        const shouldWrite =
          shouldRecord && (stateChanged || !recordedRecently || !!input.forceRecord);
        const nextEnvironment: BranchEnvironmentInstance = shouldRecord
          ? {
              ...activeEnvironment,
              status: nextStatus,
              last_health_check: {
                timestamp: now.toISOString(),
                status: input.observation.status,
                message: input.observation.message,
              },
            }
          : activeEnvironment;
        // A network failure while an environment is still starting is a
        // legitimate, deliberately unrecorded observation: startup grace
        // keeps the prior durable state until a recordable result arrives.
        // The row lock and fences above still authorize it as a completed
        // observation, but there are no branch columns to mutate. Do not hand
        // an empty update to Drizzle, whose dialect-independent set mapper
        // rejects it with "No values to set".
        if (shouldWrite) {
          await update(txDb, branches)
            .set({
              data: { ...data, environment_instance: nextEnvironment },
              ...(stateChanged ? { updated_at: now } : {}),
            })
            .where(
              and(
                eq(branches.branch_id, input.branchId),
                eq(branches.environment_health_claim_token, input.claimToken)
              )
            )
            .run();
        }
        return {
          outcome: 'committed',
          mutated: shouldWrite,
          stateChanged,
          environmentStatus: nextStatus,
        };
      },
      { sqliteImmediate: true }
    );
  }

  async release(
    branchId: BranchID,
    claimToken: string,
    nextObservationDelayMs?: number
  ): Promise<boolean> {
    if (
      nextObservationDelayMs !== undefined &&
      (!Number.isSafeInteger(nextObservationDelayMs) || nextObservationDelayMs <= 0)
    ) {
      throw new RepositoryError('Environment health observation cooldown must be positive');
    }
    return runDatabaseTransaction(
      this.db,
      async (txDb) => {
        await lockRowForUpdate(txDb, this.db, branches, eq(branches.branch_id, branchId));
        const row = await select(txDb).from(branches).where(eq(branches.branch_id, branchId)).one();
        if (!row || row.environment_health_claim_token !== claimToken) return false;
        const now =
          nextObservationDelayMs === undefined ? undefined : await this.mutationNow(txDb, branchId);
        const result = await update(txDb, branches)
          .set({
            environment_health_claim_token: null,
            environment_health_claimed_at: null,
            environment_health_claim_expires_at: null,
            environment_health_claim_instance_id: null,
            environment_health_claim_boot_id: null,
            ...(now && nextObservationDelayMs
              ? {
                  environment_health_next_observation_at: new Date(
                    now.getTime() + nextObservationDelayMs
                  ),
                }
              : {}),
          })
          .where(
            and(
              eq(branches.branch_id, branchId),
              eq(branches.environment_health_claim_token, claimToken)
            )
          )
          .run();
        return result.rowsAffected > 0;
      },
      { sqliteImmediate: true }
    );
  }
}
