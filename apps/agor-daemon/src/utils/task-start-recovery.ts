/**
 * Recovery for Tasks that failed before their executor connected.
 *
 * A dropped database connection during executor launch fails the Task with
 * "write CONNECTION_CLOSED ..." although no agent ran and nothing changed.
 * Terminal Task state is immutable, so recovery re-admits the same prompt as
 * a new queued Task (deterministic ID per failed Task) through the normal
 * prompt route, at most {@link MAX_TASK_START_RETRIES} times per original
 * prompt. The plan is derived only from the persisted Task so every reader
 * (the launch failure path and gateway turn-end delivery) reaches the same
 * decision without coordination.
 */
import { isTransientDbConnectionError } from '@agor/core/db';
import type { MessageSource, Task, TaskID, TaskMetadata, User } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { requiresGatewayAdmissionFence } from '../services/gateway-authority.js';
import { taskStartRetryTaskId } from './durable-task-id.js';
import type { InternalPromptTaskMetadataInput } from './prompt-task-metadata.js';

/** Re-admissions per original prompt; the prompt runs at most this many + 1 times. */
export const MAX_TASK_START_RETRIES = 3;

/** Wait before each re-admission so a connection blip can clear. */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const;

export type TaskStartRecoveryTask = Pick<
  Task,
  'task_id' | 'status' | 'error_message' | 'executor_connected_at' | 'full_prompt' | 'metadata'
>;

export type TaskStartRecoveryPlan =
  | {
      kind: 'retry';
      /** 1-based re-admission number. */
      attempt: number;
      rootTaskId: TaskID;
      retryTaskId: TaskID;
      delayMs: number;
    }
  | {
      kind: 'give_up';
      reason: 'retries_exhausted' | 'not_replayable';
      /** Times the prompt was tried, including this one. */
      attempts: number;
    };

/** Executed attempts so far for this prompt, including `task` itself. */
export function taskStartAttempts(task: Pick<Task, 'metadata'>): number {
  return (task.metadata?.startup_retry?.attempt ?? 0) + 1;
}

/**
 * True when the Task failed before any executor connected (no agent ran).
 * `recorded_tool_count` is no witness here: the launch-failure transcript row
 * written after the terminal patch resets it to unknown.
 */
export function failedBeforeExecutorConnected(
  task: Pick<Task, 'status' | 'executor_connected_at'>
): boolean {
  return task.status === TaskStatus.FAILED && !task.executor_connected_at;
}

/**
 * Decide recovery for a failed Task. Returns `null` when the failure is not a
 * transient start failure (another error, or the agent already ran).
 *
 * Replay must reproduce the original admission exactly, so two kinds of
 * prompt are never re-admitted: server-stamped MCP prompts (their provenance
 * block is only minted by an authenticated MCP request; the MCP caller gets
 * the failure through its completion callback instead) and gateway channels
 * whose admission needs the provider event fence.
 */
export function planTaskStartRecovery(
  task: TaskStartRecoveryTask,
  error: unknown = task.error_message
): TaskStartRecoveryPlan | null {
  if (!failedBeforeExecutorConnected(task) || task.metadata?.startup_retry_blocked) return null;
  if (!isTransientDbConnectionError(error)) return null;
  const attempts = taskStartAttempts(task);
  if (
    !task.full_prompt ||
    task.metadata?.prompt_provenance ||
    requiresGatewayAdmissionFence(task.metadata?.gateway_task_source?.channel_type)
  ) {
    return { kind: 'give_up', reason: 'not_replayable', attempts };
  }
  if (attempts > MAX_TASK_START_RETRIES) {
    return { kind: 'give_up', reason: 'retries_exhausted', attempts };
  }
  return {
    kind: 'retry',
    attempt: attempts,
    rootTaskId: (task.metadata?.startup_retry?.root_task_id ?? task.task_id) as TaskID,
    retryTaskId: taskStartRetryTaskId(task.task_id as TaskID),
    delayMs: RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1],
  };
}

/**
 * Metadata copied onto the re-admitted Task: provenance markers and the
 * gateway reply address. Occurrence identities (`initial_message_id`,
 * `gateway_inbound_event_id`, cursors) and runtime state stay with the
 * failed Task.
 */
export function taskStartRetryMetadata(
  failed: Pick<Task, 'metadata'>,
  plan: Extract<TaskStartRecoveryPlan, { kind: 'retry' }>
): InternalPromptTaskMetadataInput {
  const source: TaskMetadata = failed.metadata ?? {};
  return {
    ...(source.system_authored ? { system_authored: true } : {}),
    ...(source.is_agor_callback ? { is_agor_callback: true } : {}),
    ...(source.child_session_id ? { child_session_id: source.child_session_id } : {}),
    ...(source.child_task_id ? { child_task_id: source.child_task_id } : {}),
    ...(source.widget_id ? { widget_id: source.widget_id } : {}),
    ...(source.widget_resolved_by_user_id
      ? { widget_resolved_by_user_id: source.widget_resolved_by_user_id }
      : {}),
    ...(source.gateway_task_source ? { gateway_task_source: source.gateway_task_source } : {}),
    ...(source.gateway_reply_metadata
      ? { gateway_reply_metadata: source.gateway_reply_metadata }
      : {}),
    startup_retry: { root_task_id: plan.rootTaskId, attempt: plan.attempt },
  };
}

export interface SubmitTaskStartRetryDeps {
  /** Internal (provider-less) call into `/sessions/:id/prompt`. */
  submitPrompt: (
    data: {
      prompt: string;
      messageSource?: MessageSource;
      metadata: InternalPromptTaskMetadataInput;
      idempotencyTaskId: TaskID;
    },
    params: {
      route: { id: string };
      user: User;
      tenant: { tenant_id: string; source: 'explicit' };
      _taskCompletionCallback?: NonNullable<TaskMetadata['completion_callback']>;
    }
  ) => Promise<Task>;
  loadUser: (userId: string) => Promise<User | null>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Re-admit `failed` after the plan's backoff, as the same actor and with the
 * same prompt text. Idempotent: the deterministic Task ID makes a repeated
 * call reconcile to the Task the first call admitted.
 */
export async function submitTaskStartRetry(
  deps: SubmitTaskStartRetryDeps,
  failed: Task,
  plan: Extract<TaskStartRecoveryPlan, { kind: 'retry' }>,
  tenantId: string
): Promise<Task> {
  await (deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(
    plan.delayMs
  );
  const user = await deps.loadUser(failed.created_by);
  if (!user) throw new Error('Task actor no longer exists');
  const source = failed.metadata?.source;
  const completionCallback = failed.metadata?.completion_callback;
  return deps.submitPrompt(
    {
      prompt: failed.full_prompt,
      ...(source === 'gateway' || source === 'agor' ? { messageSource: source } : {}),
      metadata: taskStartRetryMetadata(failed, plan),
      idempotencyTaskId: plan.retryTaskId,
    },
    {
      route: { id: failed.session_id },
      user,
      tenant: { tenant_id: tenantId, source: 'explicit' },
      ...(completionCallback ? { _taskCompletionCallback: completionCallback } : {}),
    }
  );
}

const spawnAttemptedErrors = new WeakSet<object>();

/**
 * Tag an error raised after the executor launch reached process spawn. Such a
 * launch must not be repeated in place: a child may already be running.
 */
export function markExecutorSpawnAttempted(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) spawnAttemptedErrors.add(error);
  return error;
}

export function wasExecutorSpawnAttempted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && spawnAttemptedErrors.has(error);
}
