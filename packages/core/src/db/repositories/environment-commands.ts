import { eq, sql } from 'drizzle-orm';
import {
  type Branch,
  type BranchEnvironmentInstance,
  type BranchID,
  ENVIRONMENT_COMMAND_BUDGET as BUDGET,
  type EnvironmentCommandAction,
  type EnvironmentCommandAttempt,
  type EnvironmentCommandReport,
  EXECUTOR_LAUNCH_REFUSED_MESSAGE,
  environmentStartConfirmation,
  hasActiveEnvironmentCommand,
  type UserID,
  unverifiedEnvironmentWriters,
} from '../../types';
import { assertBranchActivityAllowed } from '../branch-admission';
import type { Database } from '../client';
import {
  isPostgresDatabase,
  lockRowForUpdate,
  runDatabaseTransaction,
  select,
  update,
} from '../database-wrapper';
import { branches } from '../schema';
import { EntityNotFoundError, RepositoryError } from './base';

type Environment = BranchEnvironmentInstance;

/**
 * A report (claim/output/result) that cannot be applied to the live attempt — it
 * was superseded, archived, expired, already settled, already claimed, not yet
 * claimed, or sent by a different actor. Every case is a permanent client
 * condition (map to 409 Conflict), never a server fault: the executor must stop
 * retrying rather than storm the daemon, and an uncoded throw must never read as a
 * 5xx that pages on-call.
 */
export class EnvironmentCommandConflictError extends RepositoryError {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentCommandConflictError';
  }
}

/** All transitions serialize on the existing tenant-owned branch row. No provider work here. */
export class EnvironmentCommandRepository {
  constructor(private readonly db: Database) {}

  private async mutate<T>(
    id: BranchID,
    work: (
      environment: Environment,
      now: Date,
      row: typeof branches.$inferSelect
    ) => { value: T; environment?: Environment }
  ): Promise<T> {
    return runDatabaseTransaction(
      this.db,
      async (tx) => {
        await lockRowForUpdate(tx, this.db, branches, eq(branches.branch_id, id));
        const row = await select(tx).from(branches).where(eq(branches.branch_id, id)).one();
        if (!row) throw new EntityNotFoundError('Branch', id);
        const nowRow = isPostgresDatabase(this.db)
          ? await select(tx, { now: sql<Date>`clock_timestamp()` })
              .from(branches)
              .where(eq(branches.branch_id, id))
              .one()
          : undefined;
        const now = nowRow ? new Date(nowRow.now) : new Date();
        const data = row.data as { environment_instance?: Environment };
        const result = work(data.environment_instance ?? { status: 'stopped' }, now, row);
        if (result.environment) {
          await update(tx, branches)
            .set({
              data: { ...row.data, environment_instance: result.environment },
              updated_at: now,
              environment_generation: sql`${branches.environment_generation} + 1`,
              environment_health_claim_token: null,
              environment_health_claim_expires_at: null,
              environment_health_next_observation_at: null,
            })
            .where(eq(branches.branch_id, id))
            .run();
        }
        return result.value;
      },
      { sqliteImmediate: true, sqliteBusyRetries: 9 }
    );
  }

  async admit(input: {
    branch: Branch;
    action: EnvironmentCommandAction;
    attemptId: string;
    userId: UserID;
    executionKind?: EnvironmentCommandAttempt['execution_kind'];
    commandBudgetMs?: number;
    confirmationOf?: string;
  }): Promise<Environment> {
    return this.mutate(input.branch.branch_id, (previous, now, row) => {
      assertBranchActivityAllowed(row, { requireRecoveryReady: true });
      if (row.archived || (row.filesystem_status && row.filesystem_status !== 'ready')) {
        throw new RepositoryError('Environment commands require a ready, non-archived branch');
      }
      for (const field of [
        'start_command',
        'stop_command',
        'nuke_command',
        'health_check_url',
        'app_url',
        'path',
      ] as const) {
        if (
          ((field === 'path' ? row.data.path : row[field]) ?? undefined) !== input.branch[field]
        ) {
          throw new RepositoryError('Environment configuration changed; refresh before retrying');
        }
      }
      const environment = expireEnvironmentCommand(previous, now);
      if (hasActiveEnvironmentCommand(environment)) {
        throw new RepositoryError(
          'An environment command is still active; wait for its result or deadline'
        );
      }
      const confirmation = environmentStartConfirmation(environment);
      if (input.action === 'start') {
        if (environment.status === 'running' || environment.status === 'starting') {
          throw new RepositoryError(
            'Environment is already running or waiting for health; Stop it first'
          );
        }
        if (
          (confirmation && confirmation !== input.confirmationOf) ||
          (input.confirmationOf && input.confirmationOf !== confirmation)
        ) {
          throw new RepositoryError(
            'Previous environment cleanup is unconfirmed. Refresh and explicitly confirm Start anyway for the current attempt.'
          );
        }
      } else if (input.confirmationOf) {
        throw new RepositoryError('Start confirmation is only valid for Start');
      }
      const commandBudgetMs = input.commandBudgetMs ?? BUDGET.commandMs;
      if (
        !Number.isSafeInteger(commandBudgetMs) ||
        commandBudgetMs < 1 ||
        commandBudgetMs > BUDGET.standaloneCommandMs
      ) {
        throw new RepositoryError('Invalid environment command budget');
      }
      const commandDeadline = now.getTime() + BUDGET.claimMs + commandBudgetMs;
      const unverifiedWriters = unverifiedEnvironmentWriters(environment);
      const next: Environment = {
        ...environment,
        ...(unverifiedWriters.length > 0 ? { unverified_command_writers: unverifiedWriters } : {}),
        status: input.action === 'start' ? 'starting' : 'stopping',
        command_attempt: {
          id: input.attemptId,
          action: input.action,
          requested_by: input.userId,
          requested_at: now.toISOString(),
          ...(input.executionKind ? { execution_kind: input.executionKind } : {}),
          command_budget_ms: commandBudgetMs,
          claim_deadline: new Date(now.getTime() + BUDGET.claimMs).toISOString(),
          command_deadline: new Date(commandDeadline).toISOString(),
          result_deadline: new Date(
            commandDeadline + BUDGET.cleanupMs + BUDGET.reportMs
          ).toISOString(),
          ...(input.confirmationOf ? { confirmation_of: input.confirmationOf } : {}),
        },
        command_history: [
          ...(environment.command_history ?? []),
          ...(environment.command_attempt
            ? [{ attempt: environment.command_attempt, result: environment.last_command }]
            : []),
        ].slice(-BUDGET.history),
      };
      delete next.last_health_check;
      delete next.last_command;
      delete next.last_error;
      if (input.action === 'start') {
        delete next.health_url;
        next.access_urls = row.app_url ? [{ name: 'App', url: row.app_url }] : [];
      }
      return { value: next, environment: next };
    });
  }

  async report(
    report: EnvironmentCommandReport,
    options?: { expectedRequester?: UserID }
  ): Promise<Environment> {
    return this.mutate(report.branch_id, (environment, now, row) => {
      if (report.kind === 'containment') {
        if (!options?.expectedRequester) {
          throw new EnvironmentCommandConflictError('Stale environment command containment report');
        }
        const next = recordEnvironmentCommandContainment(
          expireEnvironmentCommand(environment, now),
          report,
          options.expectedRequester
        );
        return { value: next, environment: next };
      }
      const attempt = environment.command_attempt;
      if (
        row.archived ||
        !attempt ||
        attempt.id !== report.attempt_id ||
        attempt.action !== report.action
      ) {
        throw new EnvironmentCommandConflictError('Stale environment command report');
      }
      if (options?.expectedRequester && attempt.requested_by !== options.expectedRequester) {
        throw new EnvironmentCommandConflictError('Environment command actor changed');
      }
      if (report.kind === 'result' && attempt.finished_at) {
        // Keep display settlement immutable. Ask a late executor with a known
        // result to use the containment path for the exact claimed writer.
        if (environment.last_command?.status === 'unknown' && report.outcome !== 'unknown') {
          throw new EnvironmentCommandConflictError(
            'Environment command result is already unknown'
          );
        }
        return { value: environment };
      }
      if (attempt.finished_at || expireEnvironmentCommand(environment, now) !== environment) {
        throw new EnvironmentCommandConflictError(
          'Environment command attempt expired or already completed'
        );
      }
      const next: Environment = { ...environment, command_attempt: { ...attempt } };
      if (report.kind === 'claim') {
        if (attempt.claimed_at)
          throw new EnvironmentCommandConflictError('Environment command already claimed');
        next.command_attempt!.claimed_at = now.toISOString();
        // The command receives a full budget from claim, never past the hard admission deadline.
        next.command_attempt!.command_deadline = new Date(
          Math.min(
            Date.parse(attempt.command_deadline),
            now.getTime() + (attempt.command_budget_ms ?? BUDGET.commandMs)
          )
        ).toISOString();
      } else {
        if (!attempt.claimed_at)
          throw new EnvironmentCommandConflictError('Environment command must be claimed first');
        if (report.kind === 'output') {
          if (report.sequence <= (attempt.output_sequence ?? 0)) return { value: environment };
          next.command_attempt!.output = report.output;
          next.command_attempt!.output_truncated = report.truncated;
          next.command_attempt!.output_sequence = report.sequence;
        } else {
          const settled = settleEnvironmentCommand(
            next,
            report.outcome,
            report.message,
            now,
            report.output,
            report.truncated
          );
          if (report.outcome === 'succeeded' && report.action === 'start') {
            const effectiveHealthUrl = report.lifecycle_result?.health ?? row.health_check_url;
            settled.status = effectiveHealthUrl ? 'starting' : 'running';
            settled.last_health_check = {
              timestamp: now.toISOString(),
              status: 'unknown',
              message: effectiveHealthUrl
                ? 'Start command succeeded; waiting for health observation'
                : 'Start command reported success; no health check configured',
            };
            if (report.lifecycle_result?.health) {
              settled.health_url = report.lifecycle_result.health;
            } else {
              delete settled.health_url;
            }
            settled.access_urls = report.lifecycle_result?.app
              ? [{ name: 'App', url: report.lifecycle_result.app }]
              : row.app_url
                ? [{ name: 'App', url: row.app_url }]
                : [];
          } else if (report.outcome === 'succeeded') {
            delete settled.health_url;
            settled.access_urls = row.app_url ? [{ name: 'App', url: row.app_url }] : [];
          }
          return { value: settled, environment: settled };
        }
      }
      return { value: next, environment: next };
    });
  }

  /** Discovery and admission call this independently; no initiating result waiter. */
  async expire(branchId: BranchID): Promise<boolean> {
    return this.mutate(branchId, (environment, now) => {
      const next = expireEnvironmentCommand(environment, now);
      return {
        value: next !== environment,
        ...(next !== environment ? { environment: next } : {}),
      };
    });
  }

  /**
   * `launch_refused`: an opted-in launcher refused admission before creating
   * anything, so the unclaimed attempt failed rather than ended unknown.
   */
  async dispatchFailed(
    branchId: BranchID,
    attemptId: string,
    cause: 'unknown' | 'launch_refused' = 'unknown'
  ): Promise<void> {
    return this.mutate(branchId, (environment, now) => {
      const attempt = environment.command_attempt;
      // A lost launcher response is not evidence against a claimed runner.
      if (!attempt || attempt.id !== attemptId || attempt.claimed_at || attempt.finished_at)
        return { value: undefined };
      return {
        value: undefined,
        environment:
          cause === 'launch_refused'
            ? settleEnvironmentCommand(environment, 'failed', EXECUTOR_LAUNCH_REFUSED_MESSAGE, now)
            : settleEnvironmentCommand(
                environment,
                'unknown',
                'Launch handoff failed or timed out. Remote outcome is unknown; output may be missing. No automatic retry.',
                now
              ),
      };
    });
  }
}

function recordEnvironmentCommandContainment(
  environment: Environment,
  report: Extract<EnvironmentCommandReport, { kind: 'containment' }>,
  requester: UserID
): Environment {
  const writers = unverifiedEnvironmentWriters(environment);
  const attempt = [
    ...writers,
    environment.command_attempt,
    ...(environment.command_history ?? []).map((item) => item.attempt),
  ].find((candidate) => candidate?.id === report.attempt_id);
  if (
    !attempt?.claimed_at ||
    ('execution_kind' in attempt && attempt.execution_kind === 'webhook') ||
    attempt.action !== report.action ||
    attempt.requested_by !== requester
  ) {
    throw new EnvironmentCommandConflictError('Stale environment command containment report');
  }
  const next: Environment = { ...environment };
  const remaining = writers.filter((candidate) => candidate.id !== attempt.id);
  if (remaining.length > 0) next.unverified_command_writers = remaining;
  else delete next.unverified_command_writers;
  if (next.command_attempt?.id === attempt.id) {
    next.command_attempt = { ...next.command_attempt, workspace_writer_contained: true };
  }
  if (next.command_history) {
    next.command_history = next.command_history.map((item) =>
      item.attempt.id === attempt.id
        ? { ...item, attempt: { ...item.attempt, workspace_writer_contained: true } }
        : item
    );
  }
  return next;
}

function settleEnvironmentCommand(
  environment: Environment,
  outcome: 'succeeded' | 'failed' | 'unknown',
  message: string,
  now: Date,
  output?: string,
  truncated?: boolean
): Environment {
  const attempt = environment.command_attempt!;
  const next: Environment = {
    ...environment,
    status:
      outcome === 'succeeded' ? (attempt.action === 'start' ? 'starting' : 'stopped') : 'error',
    command_attempt: {
      ...attempt,
      finished_at: now.toISOString(),
      output: output ?? attempt.output,
      output_truncated: truncated ?? attempt.output_truncated,
    },
    last_command: {
      action: attempt.action,
      attempt_id: attempt.id,
      status: outcome,
      timestamp: now.toISOString(),
      message,
      output: output ?? attempt.output,
      output_truncated: truncated ?? attempt.output_truncated,
    },
  };
  delete next.process;
  delete next.last_health_check;
  if (outcome !== 'succeeded') next.last_error = message;
  if (
    outcome === 'unknown' &&
    attempt.claimed_at &&
    attempt.execution_kind !== 'webhook' &&
    !attempt.workspace_writer_contained
  ) {
    next.unverified_command_writers = unverifiedEnvironmentWriters(next);
  }
  return next;
}

function expireEnvironmentCommand(environment: Environment, now: Date): Environment {
  const attempt = environment.command_attempt;
  if (!attempt || attempt.finished_at) return environment;
  const deadline = attempt.claimed_at ? attempt.result_deadline : attempt.claim_deadline;
  if (Date.parse(deadline) > now.getTime()) return environment;
  return settleEnvironmentCommand(
    environment,
    'unknown',
    attempt.claimed_at
      ? 'Command result deadline expired. Remote outcome is unknown; available output may be incomplete.'
      : 'Executor did not claim the command before its deadline. Remote outcome is unknown; output may be missing.',
    now
  );
}
