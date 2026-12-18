import { createHash } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { generateId } from '../../lib/ids';
import {
  type BoardID,
  BRANCH_ARCHIVE_PRECONDITION_VERSION,
  BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE,
  type BranchArchivePrecondition,
  type BranchArchivePreconditionEvidence,
  type BranchArchiveReceipt,
  type BranchArchiveRejection,
  type BranchID,
  type BranchMaintenanceClaim,
  type BranchMaintenanceExecutionProcess,
  type BranchMaintenanceRoutingRef,
  type BranchWorkspaceOperation,
  type BranchWorkspaceSnapshot,
  isTeammate,
  MANAGED_GIT_CREDENTIAL_RECONCILE,
  type SessionID,
  type TenantID,
  type UserID,
  type UUID,
} from '../../types';
import { hasActiveEnvironmentCommand } from '../../types/environment-command';
import { assertBranchActivityAllowed } from '../branch-admission';
import { lockBranchReferenceMutation } from '../branch-reference-admission';
import type { Database } from '../client';
import {
  executeRaw,
  isPostgresDatabase,
  jsonExtract,
  jsonRemoveProperty,
  lockRowForUpdate,
  rawRows,
  runDatabaseTransaction,
  select,
  update,
} from '../database-wrapper';
import { assertNotPrimaryTeammate } from '../primary-teammate-protection';
import { branches, sessions, tasks, uploads, users } from '../schema';
import { requireCurrentTenantId } from '../tenant-context';
import { assertTenantWritable } from '../tenant-write-gate';
import { EntityNotFoundError, RepositoryError } from './base';
import {
  archiveCheckoutIncarnation,
  BranchArchiveReceiptRepository,
} from './branch-archive-receipts';
import { findOverlappingBranchPath } from './branch-path-overlap';
import {
  destructiveWorkspaceWriterBlocker,
  isDestructiveBranchMaintenance,
} from './branch-workspace-writers';
import { BranchRepository, hasUnsettledBranchProvisioning } from './branches';
import { RepoRepository } from './repos';
import { TaskRepository } from './tasks';

function assertCloneCredentialRepairAllowed(row: typeof branches.$inferSelect): void {
  assertBranchActivityAllowed(row);
  // A completed restore keeps its lineage after archive cleanup. Scrubbing a
  // retained clone does not reopen it for Session or other workspace activity.
  if (
    row.storage_mode !== 'clone' ||
    !['ready', 'preserved', 'cleaned'].includes(row.filesystem_status ?? '') ||
    hasUnsettledBranchProvisioning(row)
  ) {
    throw new RepositoryError('Clone credential repair cannot start in this workspace');
  }
}

interface CheckedArchivePreparation {
  precondition: BranchArchivePrecondition;
  operation: Omit<BranchWorkspaceOperation, 'operation_id'>;
  snapshot: BranchWorkspaceSnapshot;
}

/** Emitted only for a checked admission predicate before any claim or operation is written. */
export class BranchArchiveAdmissionRejectedError extends RepositoryError {
  readonly rejection: BranchArchiveRejection;

  constructor(
    precondition: BranchArchivePrecondition,
    reason: BranchArchiveRejection['reason'],
    message: string,
    conflict?: { operation_id: UUID; generation: number }
  ) {
    super(message);
    this.rejection = {
      request_id: precondition.requestId,
      precondition_sha256: precondition.preconditionSha256,
      reason,
      ...(conflict && {
        conflicting_operation_id: conflict.operation_id,
        conflicting_generation: conflict.generation,
      }),
    };
  }
}

/**
 * One Branch-row owner shared by deletion and cleanup. This is admission and
 * CAS persistence, not another executor supervisor. No leases: time passing
 * cannot establish that an external invocation stopped. Callers authorize
 * before claiming and do external work outside these short transactions.
 */
export class BranchMaintenanceRepository {
  constructor(private readonly db: Database) {}

  private async now(db: Database, branchId: BranchID): Promise<Date> {
    if (!isPostgresDatabase(db)) return new Date();
    const row = await select(db, { now: sql<Date>`clock_timestamp()` })
      .from(branches)
      .where(eq(branches.branch_id, branchId))
      .one();
    if (!row) throw new EntityNotFoundError('Branch', branchId);
    return new Date(row.now);
  }

  private async locked<T>(
    branchId: BranchID,
    work: (db: Database, row: typeof branches.$inferSelect) => Promise<T>,
    write = true
  ) {
    if (write && isPostgresDatabase(this.db))
      await assertTenantWritable(this.db, requireCurrentTenantId());
    return runDatabaseTransaction(
      this.db,
      async (tx) => {
        await lockRowForUpdate(tx, this.db, branches, eq(branches.branch_id, branchId));
        const row = await select(tx).from(branches).where(eq(branches.branch_id, branchId)).one();
        if (!row) throw new EntityNotFoundError('Branch', branchId);
        return work(tx, row);
      },
      { sqliteImmediate: true, sqliteBusyRetries: 9 }
    );
  }

  /** Obtain the complete inventory under the same branch lock used for admission. */
  async getArchivePrecondition(
    branchId: BranchID,
    actor: UserID,
    authorize: (tx: Database) => Promise<void>
  ): Promise<BranchArchivePreconditionEvidence> {
    return this.locked(branchId, async (tx, row) => {
      await authorize(tx);
      return (await this.archivePrecondition(tx, row, actor)).evidence;
    });
  }

  /** Read a checked request even after its workspace notification was dismissed. */
  async getArchiveReceipt(
    branchId: BranchID,
    actor: UserID,
    precondition: BranchArchivePrecondition,
    authorize: (tx: Database) => Promise<void>
  ): Promise<BranchArchiveReceipt> {
    return this.locked(
      branchId,
      async (tx, row) => {
        await authorize(tx);
        const receipts = new BranchArchiveReceiptRepository(tx);
        const receipt = await receipts.find(branchId, precondition.requestId);
        if (
          !receipt ||
          receipt.requested_by !== actor ||
          receipt.precondition_sha256 !== precondition.preconditionSha256
        ) {
          throw new EntityNotFoundError('Checked archive receipt', precondition.requestId);
        }
        const repo = await new RepoRepository(tx).findById(row.repo_id);
        if (!repo) throw new EntityNotFoundError('Branch repository', row.repo_id);
        return receipts.project(receipt, row, archiveCheckoutIncarnation(row, repo.local_path));
      },
      false
    );
  }

  private async archivePrecondition(
    db: Database,
    row: typeof branches.$inferSelect,
    actor: UserID
  ) {
    const branchId = row.branch_id as BranchID;
    const repo = await new RepoRepository(db).findById(row.repo_id);
    if (!repo?.local_path)
      throw new RepositoryError('Authoritative repository location is unavailable');
    // Branch-first admission excludes new sessions and work. The child locks
    // also serialize terminal changes and deletion of rows already present.
    await lockRowForUpdate(db, db, sessions, eq(sessions.branch_id, branchId));
    await lockRowForUpdate(
      db,
      db,
      tasks,
      sql`${tasks.session_id} IN (
      SELECT ${sessions.session_id} FROM ${sessions} WHERE ${sessions.branch_id} = ${branchId}
    )`
    );
    const branchSessions = (await select(db, {
      session_id: sessions.session_id,
      archived: sessions.archived,
    })
      .from(sessions)
      .where(eq(sessions.branch_id, branchId))
      .orderBy(asc(sessions.session_id))
      .all()) as { session_id: SessionID; archived: boolean }[];
    const branchTasks = (await select(db, {
      task_id: tasks.task_id,
      session_id: tasks.session_id,
      status: tasks.status,
    })
      .from(tasks)
      .innerJoin(sessions, eq(tasks.session_id, sessions.session_id))
      .where(eq(sessions.branch_id, branchId))
      .orderBy(asc(tasks.task_id))
      .all()) as BranchArchivePreconditionEvidence['tasks'];
    const cleanupProtected = row.cleanup_protected ?? false;
    const unverifiedTermination = await new TaskRepository(db).hasUnverifiedTerminationForBranch(
      branchId
    );
    const identity = {
      branch_id: branchId,
      repo_id: row.repo_id as UUID,
      board_id: row.board_id as BoardID | null,
      name: row.name,
      pull_request_url: row.data.pull_request_url ?? null,
      primary_owner_user_id: row.primary_owner_user_id as UserID,
      path: row.data.path,
      storage_mode: row.storage_mode,
      created_at: row.created_at.toISOString(),
      provisioning_attempt_id: row.data.provisioning_attempt_id ?? null,
    };
    const environment = row.data.environment_instance;
    const checkoutIncarnation = archiveCheckoutIncarnation(row, repo.local_path);
    const precondition = {
      version: BRANCH_ARCHIVE_PRECONDITION_VERSION,
      tenant: requireCurrentTenantId(),
      actor,
      identity,
      checkoutIncarnation,
      provisioningUnsettled: hasUnsettledBranchProvisioning(row),
      repoPath: repo.local_path,
      filesystemStatus: row.filesystem_status,
      updatedAt: row.updated_at,
      maintenanceGeneration: row.data.maintenance_generation ?? 0,
      workspaceMaterializations: Object.entries(row.data.workspace_materializations ?? {}).sort(
        ([left], [right]) => left.localeCompare(right)
      ),
      workspaceLogsInvocation: row.data.workspace_logs_invocation ?? null,
      cleanupProtected,
      unverifiedTermination,
      environment: {
        generation: row.environment_generation,
        status: environment?.status,
        attemptId: environment?.command_attempt?.id,
        attemptClaimedAt: environment?.command_attempt?.claimed_at,
        attemptFinishedAt: environment?.command_attempt?.finished_at,
        commandStatus: environment?.last_command?.status,
        commandTimestamp: environment?.last_command?.timestamp,
      },
      sessions: branchSessions,
      tasks: branchTasks,
    };
    const evidence: BranchArchivePreconditionEvidence = {
      ...identity,
      contract_version: BRANCH_ARCHIVE_PRECONDITION_VERSION,
      checkout_incarnation: checkoutIncarnation,
      precondition_sha256: createHash('sha256').update(JSON.stringify(precondition)).digest('hex'),
      cleanup_protected: cleanupProtected,
      sessions: branchSessions.map((session) => session.session_id),
      tasks: branchTasks,
    };
    return { evidence, repoPath: repo.local_path, unverifiedTermination };
  }

  /**
   * Explicit Manager retirement (authorization belongs to validate). Personal
   * routing preferences are not management vetoes. Board primaries still need
   * their board's deliberate reassignment. No files are touched by this method.
   */
  async claimForTeammateRetirement(
    branchId: BranchID,
    requestedBy: UserID,
    validate: (tx: Database) => Promise<void>
  ) {
    return runDatabaseTransaction(
      this.db,
      async (tx) => {
        // Same order as primary designation: tenant references, then Branch.
        await lockBranchReferenceMutation(tx);
        const admission = await new BranchMaintenanceRepository(tx).claim(
          branchId,
          'metadata_archive',
          requestedBy,
          async (locked) => {
            await validate(locked);
            const branch = await new BranchRepository(locked).findById(branchId);
            if (!branch || !isTeammate(branch) || branch.archived)
              throw new RepositoryError('Retirement requires an active teammate');
            await update(locked, users)
              .set({
                updated_at: new Date(),
                data: jsonRemoveProperty(locked, users.data, 'primary_teammate_id'),
              })
              .where(eq(jsonExtract(locked, users.data, 'primary_teammate_id'), branchId))
              .run();
          }
        );
        if (!admission.acquired)
          throw new RepositoryError(
            'Branch maintenance is already active; reconcile before retirement'
          );
        // Atomic with preference removal and the producer fence. A concurrent
        // designation either wins before retirement or sees an archived branch.
        await update(tx, branches)
          .set({ archived: true, archived_at: new Date(), archived_by: requestedBy })
          .where(eq(branches.branch_id, branchId))
          .run();
        return admission;
      },
      { sqliteImmediate: true, sqliteBusyRetries: 9 }
    );
  }

  async claim(
    branchId: BranchID,
    kind: BranchMaintenanceClaim['kind'],
    requestedBy?: UserID,
    validate?: (tx: Database) => Promise<void>,
    checkedArchive?: CheckedArchivePreparation
  ): Promise<{ claim: BranchMaintenanceClaim; acquired: boolean }> {
    const result = await this.locked(branchId, async (tx, row) => {
      await validate?.(tx);
      if (!checkedArchive) return this.claimWithLockedBranch(tx, row, branchId, kind, requestedBy);

      if (
        !requestedBy ||
        kind !== 'cleanup' ||
        checkedArchive.operation.action !== 'archive' ||
        checkedArchive.operation.filesystem_action !== 'deleted' ||
        checkedArchive.operation.requested_by !== requestedBy
      ) {
        throw new RepositoryError(
          'Checked admission is only available for filesystem-delete archive'
        );
      }
      const requested = checkedArchive.precondition;
      const receipts = new BranchArchiveReceiptRepository(tx);
      const prior = await receipts.find(branchId, requested.requestId);
      if (prior) {
        if (
          prior.requested_by !== requestedBy ||
          prior.precondition_sha256 !== requested.preconditionSha256
        )
          throw new RepositoryError(
            'This checked archive request conflicts with an existing request'
          );
        if (prior.outcome !== 'rejected' || !prior.rejection_reason)
          throw new RepositoryError('This archive request already has a workspace operation');
        return new BranchArchiveAdmissionRejectedError(
          requested,
          prior.rejection_reason,
          'This checked archive request was already refused',
          prior.conflicting_operation_id && prior.conflicting_generation
            ? {
                operation_id: prior.conflicting_operation_id as UUID,
                generation: prior.conflicting_generation,
              }
            : undefined
        );
      }
      if (row.data.workspace_operation?.archive_request_id === requested.requestId)
        throw new RepositoryError('This archive request already has a workspace operation');

      const repo = await new RepoRepository(tx).findById(row.repo_id);
      if (!repo) throw new RepositoryError('Authoritative repository location is unavailable');
      const incarnation = archiveCheckoutIncarnation(row, repo.local_path);
      let admission: { claim: BranchMaintenanceClaim; acquired: boolean };
      try {
        admission = await this.claimWithLockedBranch(
          tx,
          row,
          branchId,
          kind,
          requestedBy,
          checkedArchive
        );
      } catch (error) {
        if (!(error instanceof BranchArchiveAdmissionRejectedError)) throw error;
        await receipts.record(branchId, requestedBy, requested, incarnation, {
          outcome: 'rejected',
          rejection_reason: error.rejection.reason,
          conflicting_operation_id: error.rejection.conflicting_operation_id,
          conflicting_generation: error.rejection.conflicting_generation,
        });
        return error;
      }
      if (!admission.acquired)
        throw new RepositoryError('Branch maintenance outcome requires reconciliation');

      await receipts.record(branchId, requestedBy, requested, incarnation, {
        outcome: 'admitted',
        operation_id: admission.claim.operation_id,
      });
      return admission;
    });
    if (result instanceof BranchArchiveAdmissionRejectedError) throw result;
    return result;
  }

  private async claimWithLockedBranch(
    tx: Database,
    row: typeof branches.$inferSelect,
    branchId: BranchID,
    kind: BranchMaintenanceClaim['kind'],
    requestedBy?: UserID,
    checkedArchive?: CheckedArchivePreparation
  ): Promise<{ claim: BranchMaintenanceClaim; acquired: boolean }> {
    const refuse = (
      reason: BranchArchiveRejection['reason'],
      message: string,
      conflict?: BranchMaintenanceClaim
    ): never => {
      if (checkedArchive)
        throw new BranchArchiveAdmissionRejectedError(
          checkedArchive.precondition,
          reason,
          message,
          conflict
        );
      throw new RepositoryError(message);
    };
    if (kind === 'cleanup' || kind === 'delete' || kind === 'metadata_archive')
      await assertNotPrimaryTeammate(tx, branchId);
    const destructive = isDestructiveBranchMaintenance(kind);
    if (!destructive && hasUnsettledBranchProvisioning(row)) {
      refuse(
        'workspace_materializing',
        'Branch filesystem materialization is active or unsettled; wait for verified completion before maintenance'
      );
    }
    if (row.data.maintenance) {
      const prior = row.data.maintenance;
      if (
        checkedArchive &&
        prior.branch_id === branchId &&
        Number.isInteger(prior.generation) &&
        prior.generation > 0 &&
        (prior.kind !== 'cleanup' ||
          row.data.workspace_operation?.operation_id === prior.operation_id)
      ) {
        refuse('competing_maintenance', 'Branch maintenance is already in progress', prior);
      }
      if (prior.kind !== kind)
        throw new RepositoryError('Branch maintenance is already in progress');
      // Failed, never-claimed dispatches are safely replaceable under this
      // same lock: a delayed claim/beginExecution carries the old generation.
      // Missing execution_id alone is NOT evidence about historical effects.
      const unclaimedDeletion =
        kind === 'delete' &&
        row.deletion_status === 'deletion_failed' &&
        prior.execution_id &&
        prior.execution_claimed_at === undefined;
      if (!unclaimedDeletion) return { claim: prior, acquired: false };
    }
    if (row.deletion_status && kind !== 'delete')
      throw new RepositoryError('Branch deletion cannot be cancelled');
    if (checkedArchive && row.cleanup_protected)
      refuse('cleanup_protected', 'Branch cleanup protection is enabled');
    if (destructive) {
      const blocker = destructiveWorkspaceWriterBlocker(row);
      if (blocker) refuse(blocker.reason, blocker.message);
    }
    if (checkedArchive) {
      const { evidence, repoPath, unverifiedTermination } = await this.archivePrecondition(
        tx,
        row,
        checkedArchive.operation.requested_by
      );
      if (
        evidence.precondition_sha256 !== checkedArchive.precondition.preconditionSha256 ||
        checkedArchive.snapshot.repo_path !== repoPath ||
        checkedArchive.snapshot.repo_id !== row.repo_id ||
        checkedArchive.snapshot.path !== row.data.path ||
        checkedArchive.snapshot.storage_mode !== row.storage_mode
      ) {
        refuse(
          'precondition_changed',
          'Archive precondition changed; refresh the branch inventory'
        );
      }
      if (unverifiedTermination)
        refuse('task_termination_unverified', 'Branch has a task whose termination is unverified');
    } else if (
      destructive &&
      (await new TaskRepository(tx).hasUnverifiedTerminationForBranch(branchId))
    ) {
      refuse('task_termination_unverified', 'Branch has a task whose termination is unverified');
    }
    // Status is not proof of absent files: cleaned/failed rows can retain
    // content, and failed siblings can retry under a different row lock.
    // Only a claim that cannot launch a filesystem executor may skip this.
    if (kind !== 'metadata_archive') {
      if (await findOverlappingBranchPath(tx, row.data.path, branchId))
        refuse(
          'overlapping_workspace',
          'Branch storage overlaps another branch; use Archive → Leave untouched, or ask the installation operator to investigate conflicting workspace paths before filesystem maintenance'
        );
    }
    // This same Branch lock excludes new queued work and dispatch claims.
    // Deliberately a known-activity proxy, not proof of detached-process absence.
    if (await new TaskRepository(tx).hasNonterminalForBranch(branchId)) {
      refuse(
        'unfinished_tasks',
        'Branch has unfinished tasks; stop or cancel them before maintenance'
      );
    }
    if (
      await select(tx)
        .from(uploads)
        .where(and(eq(uploads.branch_id, branchId), eq(uploads.status, 'pending')))
        .limit(1)
        .one()
    ) {
      refuse(
        'pending_uploads',
        'Branch upload staging is active or unsettled; reconcile it before maintenance'
      );
    }
    if (
      kind === 'delete' &&
      (await select(tx)
        .from(sessions)
        .where(sql`${sessions.branch_id} = ${branchId}
      AND ${sessions.sdk_home_scope} = 'execution_home' AND (${sessions.data} ->> 'sdk_session_id') IS NOT NULL`)
        .limit(1)
        .one())
    ) {
      throw new RepositoryError(
        'Historical SDK sessions use a shared execution home; reconcile their owned storage before permanent deletion'
      );
    }
    const environment = row.data.environment_instance;
    if (
      !destructive &&
      (hasActiveEnvironmentCommand(environment) ||
        (environment && ['starting', 'running', 'stopping'].includes(environment.status)))
    ) {
      refuse(
        'managed_environment_active',
        'Branch environment is active; stop it before maintenance'
      );
    }
    const claim: BranchMaintenanceClaim = {
      branch_id: branchId,
      operation_id: generateId(),
      generation: (row.data.maintenance_generation ?? 0) + 1,
      kind,
      requested_by: requestedBy,
    };
    await update(tx, branches)
      .set({
        data: {
          ...row.data,
          maintenance: claim,
          maintenance_generation: claim.generation,
          ...(checkedArchive
            ? {
                workspace_operation: {
                  ...checkedArchive.operation,
                  operation_id: claim.operation_id,
                  archive_request_id: checkedArchive.precondition.requestId,
                  archive_precondition_sha256: checkedArchive.precondition.preconditionSha256,
                },
                workspace_snapshot: checkedArchive.snapshot,
              }
            : {}),
        },
        ...(kind === 'delete'
          ? {
              deletion_status: 'deleting' as const,
              deletion_error: null,
              deletion_updated_at: new Date(),
            }
          : {}),
      })
      .where(eq(branches.branch_id, branchId))
      .run();
    return { claim, acquired: true };
  }

  /** Validate exact ownership in the same short transaction as each DB chunk. */
  async withClaim<T>(
    claim: BranchMaintenanceClaim,
    work: (db: Database, row: typeof branches.$inferSelect) => Promise<T>
  ): Promise<T> {
    return this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.execution_id)
        throw new RepositoryError('Executor outcome must settle before database cleanup');
      return work(tx, row);
    });
  }

  private assertClaim(row: typeof branches.$inferSelect, claim: BranchMaintenanceClaim) {
    const current = row.data.maintenance;
    if (
      !current ||
      current.operation_id !== claim.operation_id ||
      current.generation !== claim.generation ||
      current.kind !== claim.kind
    ) {
      throw new RepositoryError('Branch maintenance ownership changed');
    }
    return current;
  }

  /**
   * Executor-driven database steps run behind the daemon's authenticated API.
   * Validate the invocation and apply one bounded DB-only step under the same
   * Branch lock. Unlike withClaim, the execution must still be active here.
   * Never await filesystem or provider work inside this callback.
   */
  async withExecution<T>(
    claim: BranchMaintenanceClaim,
    executionId: UUID,
    work: (db: Database, row: typeof branches.$inferSelect) => Promise<T>
  ): Promise<T> {
    return this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.execution_id !== executionId) {
        throw new RepositoryError('Executor invocation changed');
      }
      if (!current.execution_claimed_at)
        throw new RepositoryError('Executor invocation is not claimed');
      return work(tx, row);
    });
  }

  /** Persist before dispatch; an unresolved invocation cannot be dispatched again. */
  async beginExecution(claim: BranchMaintenanceClaim): Promise<UUID> {
    return this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.kind === 'metadata_archive')
        throw new RepositoryError('Metadata-only archival cannot launch a filesystem executor');
      if (current.kind === 'workspace_write' && hasUnsettledBranchProvisioning(row))
        throw new RepositoryError('Branch filesystem materialization is active or unsettled');
      if (current.execution_id)
        throw new RepositoryError('Prior executor outcome requires containment reconciliation');
      const executionId = generateId();
      const requestedAt = (await this.now(tx, claim.branch_id)).toISOString();
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            maintenance: {
              ...current,
              execution_id: executionId,
              execution_requested_at: requestedAt,
              execution_claimed_at: undefined,
              execution_heartbeat_at: undefined,
            },
          },
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
      return executionId;
    });
  }

  /** One durable winner before any external work, even if dispatch is delivered twice. */
  async claimExecution(
    claim: BranchMaintenanceClaim,
    executionId: UUID,
    validate?: (tx: Database) => Promise<void>
  ): Promise<void> {
    await this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.execution_id !== executionId)
        throw new RepositoryError('Executor invocation changed');
      if (current.execution_claimed_at)
        throw new RepositoryError('Executor invocation already claimed');
      if (isDestructiveBranchMaintenance(current.kind)) {
        const blocker = destructiveWorkspaceWriterBlocker(row);
        if (blocker) throw new RepositoryError(blocker.message);
        const tasks = new TaskRepository(tx);
        if (await tasks.hasUnverifiedTerminationForBranch(claim.branch_id))
          throw new RepositoryError('Branch has a task whose termination is unverified');
        if (await tasks.hasNonterminalForBranch(claim.branch_id))
          throw new RepositoryError(
            'Branch has unfinished tasks; stop or cancel them before maintenance'
          );
      }
      await validate?.(tx);
      // Reconciliation may have fenced an unacknowledged dispatch. Do not start it late.
      if (row.deletion_status === 'deletion_failed')
        throw new RepositoryError('Deletion dispatch is no longer active');
      const now = (await this.now(tx, claim.branch_id)).toISOString();
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            maintenance: {
              ...current,
              execution_claimed_at: now,
              execution_heartbeat_at: now,
            },
          },
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
    });
  }

  /** Authenticated invocation heartbeat; never reopens failed deletion or releases ownership. */
  async heartbeatExecution(claim: BranchMaintenanceClaim, executionId: UUID): Promise<void> {
    await this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.execution_id !== executionId || !current.execution_claimed_at)
        throw new RepositoryError('Executor invocation is not claimed');
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            maintenance: {
              ...current,
              execution_heartbeat_at: (await this.now(tx, claim.branch_id)).toISOString(),
            },
          },
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
    });
  }

  /**
   * Observation only. A stale heartbeat is not containment evidence and must
   * never release this invocation or authorize a replacement executor.
   * Recheck under the Branch lock so a concurrent heartbeat wins correctly.
   */
  async markStaleDeletion(claim: BranchMaintenanceClaim, staleAfterMs: number): Promise<boolean> {
    if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0)
      throw new RepositoryError('Invalid heartbeat threshold');
    return this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.kind !== 'delete' || row.deletion_status !== 'deleting') return false;
      const last =
        current.execution_heartbeat_at ??
        current.execution_requested_at ??
        row.deletion_updated_at?.toISOString();
      const now = await this.now(tx, claim.branch_id);
      if (
        last &&
        Number.isFinite(Date.parse(last)) &&
        now.getTime() - Date.parse(last) < staleAfterMs
      )
        return false;
      await update(tx, branches)
        .set({
          deletion_status: 'deletion_failed',
          deletion_error: current.execution_id
            ? current.execution_claimed_at
              ? current.execution_process
                ? 'Deletion executor stopped reporting. Retry unlocks once a daemon on the executor host verifies its process group has exited.'
                : 'Deletion executor stopped reporting without a settlement acknowledgement. Retry is blocked: process exit and heartbeat age do not prove storage requests stopped. See the branch deletion recovery guide.'
              : 'Deletion dispatch was never claimed. Retry permanent deletion to fence the old dispatch and start a new invocation.'
            : 'Deletion was interrupted before executor admission. Retry permanent deletion to continue.',
          // No invocation was ever admitted: there can be no late claimant.
          ...(!current.execution_id ? { data: { ...row.data, maintenance: undefined } } : {}),
          deletion_updated_at: now,
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
      return true;
    });
  }

  /**
   * Persist the local executor identity before its payload is delivered, so a
   * replacement daemon on the same host can later verify absence. Returns
   * false when the invocation already changed; the caller must not deliver.
   */
  async recordExecutionProcess(
    claim: BranchMaintenanceClaim,
    executionId: UUID,
    executionProcess: BranchMaintenanceExecutionProcess
  ): Promise<boolean> {
    return this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.execution_id !== executionId || current.execution_claimed_at) return false;
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            maintenance: { ...current, execution_process: executionProcess },
          },
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
      return true;
    });
  }

  /**
   * Settle a deletion invocation whose local executor process group the caller
   * verified absent. Every worker-owned filesystem/Git effect lived in that
   * group, so nothing it started can still mutate storage. This Branch lock is
   * the same DB-request barrier as failSettled: an admitted DB step commits or
   * rolls back first, and a delayed one fails exact-invocation validation. A
   * daemon-side upload RPC may still finish; upload deletes are keyed by
   * immutable ref and idempotent, so a retry re-running them is safe.
   */
  async releaseVerifiedExitedDeletion(
    branchId: BranchID,
    executionId: UUID,
    safeSummary: string
  ): Promise<boolean> {
    try {
      return await this.locked(branchId, async (tx, row) => {
        const current = row.data.maintenance;
        if (
          current?.kind !== 'delete' ||
          current.execution_id !== executionId ||
          !row.deletion_status
        )
          return false;
        await update(tx, branches)
          .set({
            data: { ...row.data, maintenance: undefined },
            deletion_status: 'deletion_failed',
            deletion_error: safeSummary.slice(0, 500),
            deletion_updated_at: await this.now(tx, branchId),
          })
          .where(eq(branches.branch_id, branchId))
          .run();
        return true;
      });
    } catch (error) {
      // Successful finalize already removed the row.
      if (error instanceof EntityNotFoundError) return false;
      throw error;
    }
  }

  /**
   * Administrator override for a fenced failure that has no containment
   * evidence (legacy claims, templated/remote executors). It discards the old
   * invocation; the caller authorizes, audits and owns the containment risk.
   * The caller probes any same-host process outside the transaction and refuses
   * release unless it is absent. Recheck that exact invocation and process
   * identity under the lock, including an identity recorded after the read.
   */
  async forceReleaseFailedDeletion(
    branchId: BranchID,
    safeSummary: string,
    expected: Pick<BranchMaintenanceClaim, 'execution_id' | 'execution_process'>
  ): Promise<BranchMaintenanceClaim> {
    return this.locked(branchId, async (tx, row) => {
      const current = row.data.maintenance;
      if (
        row.deletion_status !== 'deletion_failed' ||
        current?.kind !== 'delete' ||
        !current.execution_id
      )
        throw new RepositoryError('Only a fenced failed deletion can be force-released');
      if (
        current.execution_id !== expected.execution_id ||
        current.execution_process?.pid !== expected.execution_process?.pid ||
        current.execution_process?.boot_id !== expected.execution_process?.boot_id ||
        current.execution_process?.pid_namespace !== expected.execution_process?.pid_namespace
      )
        throw new RepositoryError('Deletion invocation changed before administrator release');
      await update(tx, branches)
        .set({
          data: { ...row.data, maintenance: undefined },
          deletion_error: safeSummary.slice(0, 500),
          deletion_updated_at: await this.now(tx, branchId),
        })
        .where(eq(branches.branch_id, branchId))
        .run();
      return current;
    });
  }

  /**
   * Standalone startup only, before accepting requests, in the trusted tenant
   * scope. Never run this on a shared replica: another daemon may own a live
   * metadata archive. Only this kind provably cannot launch an executor; other
   * maintenance and every deletion fence must retain their ownership.
   */
  async reconcileInterruptedMetadataArchives(): Promise<{ scanned: number; released: number }> {
    const summary = { scanned: 0, released: 0 };
    let after = '';
    for (;;) {
      const candidates = await select(this.db)
        .from(branches)
        .where(sql`${branches.branch_id} > ${after}
          AND ${branches.data} -> 'maintenance' ->> 'kind' = 'metadata_archive'`)
        .orderBy(branches.branch_id)
        .limit(BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE)
        .all();
      for (const candidate of candidates) {
        summary.scanned++;
        const released = await this.locked(candidate.branch_id, async (tx, row) => {
          const claim = row.data.maintenance;
          if (
            claim?.kind !== 'metadata_archive' ||
            claim.execution_id ||
            row.deletion_status ||
            claim.operation_id !== candidate.data.maintenance?.operation_id ||
            claim.generation !== candidate.data.maintenance?.generation
          )
            return false;
          await update(tx, branches)
            .set({ data: { ...row.data, maintenance: undefined } })
            .where(eq(branches.branch_id, row.branch_id))
            .run();
          return true;
        });
        if (released) summary.released++;
      }
      if (candidates.length < BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE) return summary;
      after = candidates[candidates.length - 1].branch_id;
    }
  }

  /** Only the contained-executor owner may call this after verified settlement. */
  async settleExecution(claim: BranchMaintenanceClaim, executionId: UUID): Promise<void> {
    await this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (current.execution_id !== executionId)
        throw new RepositoryError('Executor invocation changed');
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            maintenance: {
              ...current,
              execution_id: undefined,
              execution_requested_at: undefined,
              execution_claimed_at: undefined,
              execution_heartbeat_at: undefined,
            },
          },
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
    });
  }

  /** Non-deletion maintenance releases only after its executor has settled. */
  async release(claim: BranchMaintenanceClaim): Promise<void> {
    await this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      if (claim.kind === 'delete' || row.deletion_status) {
        throw new RepositoryError('Branch deletion cannot be cancelled');
      }
      if (current.execution_id) {
        throw new RepositoryError(
          'Executor containment must be verified before releasing maintenance'
        );
      }
      await update(tx, branches)
        .set({ data: { ...row.data, maintenance: undefined } })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
    });
  }

  /** Safe summaries only. Unknown effects retain ownership; settled failures can retry. */
  async fail(claim: BranchMaintenanceClaim, safeSummary: string): Promise<void> {
    await this.locked(claim.branch_id, async (tx, row) => {
      const current = this.assertClaim(row, claim);
      await update(tx, branches)
        .set({
          data: { ...row.data, maintenance: current.execution_id ? current : undefined },
          ...(claim.kind === 'delete'
            ? {
                deletion_status: 'deletion_failed' as const,
                deletion_error: safeSummary.slice(0, 500),
                deletion_updated_at: new Date(),
              }
            : {}),
        })
        .where(eq(branches.branch_id, claim.branch_id))
        .run();
    });
  }
  /** Persist ownership before a daemon launches a shell logs command in the checkout. */
  async reserveWorkspaceLogsInvocation(branchId: BranchID, observedPath: string): Promise<string> {
    return this.locked(branchId, async (tx, row) => {
      assertBranchActivityAllowed(row, { requireRecoveryReady: true });
      if (row.data.path !== observedPath || row.filesystem_status === 'deleted')
        throw new RepositoryError('Branch workspace changed before shell logs execution');
      if (row.data.workspace_logs_invocation)
        throw new RepositoryError('Branch shell logs execution is active or unverified');
      const invocation = generateId();
      await update(tx, branches)
        .set({ data: { ...row.data, workspace_logs_invocation: invocation } })
        .where(eq(branches.branch_id, branchId))
        .run();
      return invocation;
    });
  }

  /** Ambiguous termination leaves the existing invocation as a durable fence. */
  async finishWorkspaceLogsInvocation(branchId: BranchID, invocation: string): Promise<void> {
    await this.locked(branchId, async (tx, row) => {
      if (row.data.workspace_logs_invocation !== invocation)
        throw new RepositoryError('Branch shell logs execution ownership changed');
      await update(tx, branches)
        .set({ data: { ...row.data, workspace_logs_invocation: undefined } })
        .where(eq(branches.branch_id, branchId))
        .run();
    });
  }

  /** Register managed workspace writes before an executor can see the request. */
  async reserveWorkspaceMaterialization(
    branchId: BranchID,
    observedPath: string,
    command: string
  ): Promise<string> {
    return this.locked(branchId, async (tx, row) => {
      if (command === MANAGED_GIT_CREDENTIAL_RECONCILE) assertCloneCredentialRepairAllowed(row);
      else assertBranchActivityAllowed(row, { requireRecoveryReady: true });
      if (row.data.path !== observedPath || row.filesystem_status === 'deleted')
        throw new RepositoryError('Branch workspace changed before materialization');
      if (
        command === MANAGED_GIT_CREDENTIAL_RECONCILE &&
        Object.values(row.data.workspace_materializations ?? {}).some(
          (owner) => owner === command || owner === `${command}:claimed`
        )
      )
        throw new RepositoryError('Clone credential repair cannot start in this workspace');
      const invocation = generateId();
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            workspace_materializations: {
              ...row.data.workspace_materializations,
              [invocation]: command,
            },
          },
        })
        .where(eq(branches.branch_id, branchId))
        .run();
      return invocation;
    });
  }

  async claimCloneCredentialRepair(branchId: BranchID, invocation: string, observedPath: string) {
    return this.locked(branchId, async (tx, row) => {
      assertCloneCredentialRepairAllowed(row);
      const materializations = { ...row.data.workspace_materializations };
      const repo = await new RepoRepository(tx).findById(row.repo_id);
      if (
        repo?.repo_type !== 'remote' ||
        row.data.path !== observedPath ||
        materializations[invocation] !== MANAGED_GIT_CREDENTIAL_RECONCILE
      ) {
        throw new RepositoryError('Clone credential repair admission is no longer exact');
      }
      materializations[invocation] = `${MANAGED_GIT_CREDENTIAL_RECONCILE}:claimed`;
      await update(tx, branches)
        .set({ data: { ...row.data, workspace_materializations: materializations } })
        .where(eq(branches.branch_id, branchId))
        .run();
    });
  }

  async finishWorkspaceMaterialization(
    branchId: BranchID,
    invocation: string,
    command: string,
    options?: { credentialClaimed: boolean }
  ): Promise<void> {
    const expected = options?.credentialClaimed ? `${command}:claimed` : command;
    if (
      (command === MANAGED_GIT_CREDENTIAL_RECONCILE) !== (options !== undefined) ||
      !(await this.releaseWorkspaceMaterialization(branchId, invocation, expected))
    )
      throw new RepositoryError('Branch materialization ownership changed');
  }

  /** A worker may fail to observe a committed claim. Compare its original reservation under the Branch lock. */
  async releaseUnclaimedCloneCredentialRepair(
    branchId: BranchID,
    invocation: string
  ): Promise<boolean> {
    return this.releaseWorkspaceMaterialization(
      branchId,
      invocation,
      MANAGED_GIT_CREDENTIAL_RECONCILE
    );
  }

  private async releaseWorkspaceMaterialization(
    branchId: BranchID,
    invocation: string,
    expected: string
  ): Promise<boolean> {
    return this.locked(branchId, async (tx, row) => {
      const materializations = { ...row.data.workspace_materializations };
      if (materializations[invocation] !== expected) return false;
      delete materializations[invocation];
      await update(tx, branches)
        .set({
          data: {
            ...row.data,
            workspace_materializations: Object.keys(materializations).length
              ? materializations
              : undefined,
          },
        })
        .where(eq(branches.branch_id, branchId))
        .run();
      return true;
    });
  }
}

/** Routing-only queries; caller supplies tenant scope or the narrow system discovery capability. */
export class BranchMaintenanceDiscoveryRepository {
  constructor(private readonly db: Database) {}

  async findDeletingRefs(options: {
    tenantId?: string;
    after?: BranchMaintenanceRoutingRef;
  }): Promise<BranchMaintenanceRoutingRef[]> {
    if (!options.tenantId && !isPostgresDatabase(this.db)) {
      throw new RepositoryError('Cross-tenant maintenance discovery requires PostgreSQL');
    }
    const after = options.after;
    const rows = rawRows(
      await executeRaw(
        this.db,
        options.tenantId
          ? sql`SELECT branch_id, ${options.tenantId} AS tenant_id FROM branches
          WHERE deletion_status = 'deleting' AND branch_id > ${after?.branch_id ?? ''}
          ORDER BY branch_id LIMIT ${BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE}`
          : sql`SELECT branch_id, tenant_id FROM branches WHERE deletion_status = 'deleting'
          AND (tenant_id, branch_id) > (${after?.tenant_id ?? ''}, ${after?.branch_id ?? ''})
          ORDER BY tenant_id, branch_id LIMIT ${BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE}`
      )
    );
    return rows.map((row) => ({
      tenant_id: String(row.tenant_id) as TenantID,
      branch_id: String(row.branch_id) as BranchID,
    }));
  }

  /**
   * Deletion invocations with a recorded local executor identity, including
   * stale-fenced failures. Another replica may mark a row failed before a
   * daemon in the executor's namespace can verify absence. The discovery RLS
   * policy keeps these recorded invocations visible until they are released.
   */
  async findExecutionProcessRefs(options: {
    tenantId?: string;
    after?: BranchMaintenanceRoutingRef;
  }): Promise<BranchMaintenanceRoutingRef[]> {
    if (!options.tenantId && !isPostgresDatabase(this.db)) {
      throw new RepositoryError('Cross-tenant maintenance discovery requires PostgreSQL');
    }
    const after = options.after;
    const recorded = sql`${branches.deletion_status} IN ('deleting', 'deletion_failed')
      AND ${branches.data} -> 'maintenance' ->> 'kind' = 'delete'
      AND ${branches.data} -> 'maintenance' ->> 'execution_id' IS NOT NULL
      AND ${branches.data} -> 'maintenance' ->> 'execution_process' IS NOT NULL`;
    const rows = rawRows(
      await executeRaw(
        this.db,
        options.tenantId
          ? sql`SELECT branch_id, ${options.tenantId} AS tenant_id FROM branches
          WHERE ${recorded} AND branch_id > ${after?.branch_id ?? ''}
          ORDER BY branch_id LIMIT ${BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE}`
          : sql`SELECT branch_id, tenant_id FROM branches WHERE ${recorded}
          AND (tenant_id, branch_id) > (${after?.tenant_id ?? ''}, ${after?.branch_id ?? ''})
          ORDER BY tenant_id, branch_id LIMIT ${BRANCH_MAINTENANCE_DISCOVERY_PAGE_SIZE}`
      )
    );
    return rows.map((row) => ({
      tenant_id: String(row.tenant_id) as TenantID,
      branch_id: String(row.branch_id) as BranchID,
    }));
  }
}
