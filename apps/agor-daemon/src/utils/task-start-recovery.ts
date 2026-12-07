/**
 * Re-admission of a Task whose executor launch lost its database connection.
 *
 * Terminal Task state is immutable, so the same prompt is re-admitted as a new
 * queued Task (deterministic ID per failed Task) through the normal prompt
 * route, at most {@link MAX_TASK_START_RETRIES} times per original prompt. The
 * plan reads only the persisted Task, so the launch path and gateway turn-end
 * delivery reach the same decision.
 */
import type { MessageSource, PermissionMode, Task, TaskID, User } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { requiresGatewayAdmissionFence } from '../services/gateway-authority.js';
import { taskStartRetryTaskId } from './durable-task-id.js';

export const MAX_TASK_START_RETRIES = 3;

export interface TaskStartRetryPlan {
  attempt: number;
  rootTaskId: TaskID;
  retryTaskId: TaskID;
}

/**
 * A retry plan for a Task that failed before any executor connected because
 * the database connection dropped, or null. Server-stamped MCP prompts and
 * fenced Teams prompts cannot be reproduced exactly, so they are never replayed.
 */
export function planTaskStartRetry(
  task: Pick<Task, 'task_id' | 'status' | 'executor_connected_at' | 'error_message' | 'metadata'>
): TaskStartRetryPlan | null {
  const metadata = task.metadata ?? {};
  const attempt = (metadata.startup_retry?.attempt ?? 0) + 1;
  if (
    task.status !== TaskStatus.FAILED ||
    task.executor_connected_at ||
    metadata.startup_recovery?.status !== 'pending' ||
    !metadata.startup_recovery.launch_options ||
    !(Date.parse(metadata.startup_recovery.expires_at) > Date.now()) ||
    metadata.prompt_provenance ||
    metadata.completion_callback ||
    metadata.is_agor_callback ||
    metadata.system_authored ||
    metadata.widget_id ||
    requiresGatewayAdmissionFence(metadata.gateway_task_source?.channel_type) ||
    attempt > MAX_TASK_START_RETRIES
  ) {
    return null;
  }
  return {
    attempt,
    rootTaskId: (metadata.startup_retry?.root_task_id ?? task.task_id) as TaskID,
    retryTaskId: taskStartRetryTaskId(task.task_id as TaskID),
  };
}

export type SubmitPrompt = (
  data: {
    prompt: string;
    permissionMode?: PermissionMode;
    stream?: boolean;
    messageSource?: MessageSource;
    metadata: Record<string, unknown>;
    idempotencyTaskId: TaskID;
  },
  params: {
    route: { id: string };
    user: User;
    tenant: { tenant_id: string; source: 'explicit' };
  }
) => Promise<Task>;

/** Re-admit `failed` as its own actor, keeping its gateway reply address. */
export async function submitTaskStartRetry(
  submitPrompt: SubmitPrompt,
  user: User,
  failed: Task,
  plan: TaskStartRetryPlan,
  tenantId: string
): Promise<Task> {
  const { source, gateway_task_source, gateway_reply_metadata } = failed.metadata ?? {};
  return submitPrompt(
    {
      prompt: failed.full_prompt,
      ...failed.metadata?.startup_recovery?.launch_options,
      ...(source === 'gateway' || source === 'agor' ? { messageSource: source } : {}),
      metadata: {
        ...(gateway_task_source ? { gateway_task_source } : {}),
        ...(gateway_reply_metadata ? { gateway_reply_metadata } : {}),
        startup_retry: {
          root_task_id: plan.rootTaskId,
          attempt: plan.attempt,
          previous_task_id: failed.task_id,
        },
      },
      idempotencyTaskId: plan.retryTaskId,
    },
    {
      route: { id: failed.session_id },
      user,
      tenant: { tenant_id: tenantId, source: 'explicit' },
    }
  );
}

const spawnAttemptedErrors = new WeakSet<object>();

/** Tag an error raised once launch reached process spawn: it must not be repeated in place. */
export function markExecutorSpawnAttempted(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) spawnAttemptedErrors.add(error);
  return error;
}

export function wasExecutorSpawnAttempted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && spawnAttemptedErrors.has(error);
}
