import type { EnvironmentLifecycleResult } from '../environment/lifecycle-result';
import type { BranchEnvironmentInstance } from './branch';
import type { BranchID, UserID } from './id';

/** One bounded command, not a remote-resource ownership or readiness guarantee. */
export const ENVIRONMENT_COMMAND_ACTIONS = ['start', 'stop', 'nuke'] as const;
export type EnvironmentCommandAction = (typeof ENVIRONMENT_COMMAND_ACTIONS)[number];
export const ENVIRONMENT_COMMAND_REPORT_SERVICE = 'environment-command-reports';
export const ENVIRONMENT_COMMAND_BUDGET = {
  /** Admission only: the launcher must not wait for the executor to start. */
  launchMs: 30_000,
  /** Includes admission overhead, cold-node scheduling, and image pulls. */
  claimMs: 180_000,
  /** External/HA jobs keep their existing short execution envelope. */
  commandMs: 300_000,
  /** Standalone commands historically had no cap; bound them without breaking slow cold starts. */
  standaloneCommandMs: 25 * 60_000,
  cleanupMs: 5_000,
  reportMs: 30_000,
  containmentReportMs: 30_000,
  outputBytes: 32_768,
  history: 3,
} as const;

export function environmentCommandCredentialLifetimeMs(commandBudgetMs: number): number {
  return (
    ENVIRONMENT_COMMAND_BUDGET.launchMs +
    ENVIRONMENT_COMMAND_BUDGET.claimMs +
    commandBudgetMs +
    ENVIRONMENT_COMMAND_BUDGET.cleanupMs +
    ENVIRONMENT_COMMAND_BUDGET.reportMs +
    ENVIRONMENT_COMMAND_BUDGET.containmentReportMs
  );
}

export interface EnvironmentCommandAttempt {
  id: string;
  action: EnvironmentCommandAction;
  requested_by: UserID;
  requested_at: string;
  /** Set by the daemon at admission; older attempts have no execution kind. */
  execution_kind?: 'command' | 'webhook';
  /** Persisted so every replica and executor uses the admitted command budget. */
  command_budget_ms?: number;
  claim_deadline: string;
  command_deadline: string;
  result_deadline: string;
  claimed_at?: string;
  finished_at?: string;
  workspace_writer_contained?: true;
  /** Exact failed/uncertain attempt the operator explicitly accepted. */
  confirmation_of?: string;
  output?: string;
  output_truncated?: boolean;
  output_sequence?: number;
}

export type UnverifiedEnvironmentWriter = Pick<
  EnvironmentCommandAttempt,
  'id' | 'action' | 'requested_by'
> & { claimed_at: string };

export type EnvironmentCommandReport = {
  branch_id: BranchID;
  attempt_id: string;
  action: EnvironmentCommandAction;
} & (
  | { kind: 'claim' }
  | { kind: 'output'; sequence: number; output: string; truncated: boolean }
  | { kind: 'containment' }
  | {
      kind: 'result';
      outcome: 'succeeded' | 'failed' | 'unknown';
      output?: string;
      truncated?: boolean;
      message: string;
      lifecycle_result?: EnvironmentLifecycleResult;
    }
);

export function environmentCommandTokenId(action: EnvironmentCommandAction, attemptId: string) {
  return `environment.${action}:${encodeURIComponent(attemptId)}`;
}

export function hasActiveEnvironmentCommand(environment?: BranchEnvironmentInstance): boolean {
  return !!environment?.command_attempt && !environment.command_attempt.finished_at;
}

/** Read legacy history while it is available and retain future unknown writers separately. */
export function unverifiedEnvironmentWriters(
  environment?: BranchEnvironmentInstance
): UnverifiedEnvironmentWriter[] {
  if (!environment) return [];
  const writers = new Map(
    environment.unverified_command_writers?.map((writer) => [writer.id, writer])
  );
  const consider = (
    attempt?: EnvironmentCommandAttempt,
    result?: BranchEnvironmentInstance['last_command']
  ) => {
    if (
      attempt?.claimed_at &&
      attempt.execution_kind !== 'webhook' &&
      !attempt.workspace_writer_contained &&
      result?.status === 'unknown' &&
      (result.attempt_id === undefined || result.attempt_id === attempt.id)
    ) {
      const { id, action, requested_by, claimed_at } = attempt;
      writers.set(id, { id, action, requested_by, claimed_at });
    }
  };
  consider(environment.command_attempt, environment.last_command);
  for (const item of environment.command_history ?? []) consider(item.attempt, item.result);
  return [...writers.values()];
}

export function hasUnverifiedEnvironmentWriter(environment?: BranchEnvironmentInstance): boolean {
  if (unverifiedEnvironmentWriters(environment).length > 0) return true;
  const result = environment?.last_command;
  if (result?.status !== 'unknown') return false;
  const attempt = environment?.command_attempt;
  return !(
    attempt?.finished_at &&
    result.attempt_id === attempt.id &&
    result.action === attempt.action &&
    (!attempt.claimed_at ||
      attempt.execution_kind === 'webhook' ||
      attempt.workspace_writer_contained)
  );
}

export function environmentStartConfirmation(environment?: BranchEnvironmentInstance) {
  return environment?.command_attempt?.finished_at &&
    environment.last_command?.status !== 'succeeded'
    ? environment.command_attempt.id
    : undefined;
}
