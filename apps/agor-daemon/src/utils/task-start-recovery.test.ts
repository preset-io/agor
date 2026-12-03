import type { SessionID, Task, TaskID, User, UserID } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import { taskStartRetryTaskId } from './durable-task-id.js';
import {
  failedBeforeExecutorConnected,
  MAX_TASK_START_RETRIES,
  markExecutorSpawnAttempted,
  planTaskStartRecovery,
  submitTaskStartRetry,
  wasExecutorSpawnAttempted,
} from './task-start-recovery.js';

const CONNECTION_CLOSED = 'write CONNECTION_CLOSED agor-db.example.invalid:5432';
const TASK_ID = '01a23920-7bc0-7465-8f1e-9936f22ca528' as TaskID;
const SESSION_ID = '01a238e3-b9da-7b58-ae5b-5d5acff8293a' as SessionID;
const USER_ID = '019fd900-0000-7000-8000-000000000001' as UserID;

const slackSource = {
  gateway_channel_id: '019e6bdd-be01-7978-bb6c-8fb7901c56ab',
  channel_type: 'slack' as const,
  thread_id: 'D000-1.1',
  thread_session_map_id: '01a238e3-c04b-73cb-ad42-47e2f42ceb01',
  provider_user_id: 'U000',
};

/** The Task the incident left behind: a gateway prompt whose launch lost the DB. */
function failedStart(overrides: Partial<Task> = {}): Task {
  return {
    task_id: TASK_ID,
    session_id: SESSION_ID,
    status: TaskStatus.FAILED,
    created_by: USER_ID,
    full_prompt: 'please make a video for the PR',
    error_message: CONNECTION_CLOSED,
    recorded_tool_count: 0,
    metadata: {
      source: 'gateway',
      queued_by_user_id: USER_ID,
      initial_message_id: TASK_ID,
      gateway_inbound_event_id: '01a23920-7bc0-766a-a115-71e10051e08b',
      gateway_task_source: slackSource,
    },
    ...overrides,
  } as unknown as Task;
}

describe('planTaskStartRecovery', () => {
  it('re-admits a gateway prompt whose launch lost its database connection', () => {
    expect(planTaskStartRecovery(failedStart())).toEqual({
      kind: 'retry',
      attempt: 1,
      rootTaskId: TASK_ID,
      retryTaskId: taskStartRetryTaskId(TASK_ID),
      delayMs: 2_000,
    });
  });

  it('counts retries from the root Task and stops after the bound', () => {
    const second = failedStart({
      task_id: taskStartRetryTaskId(TASK_ID),
      metadata: { startup_retry: { root_task_id: TASK_ID, attempt: 1 } },
    });
    expect(planTaskStartRecovery(second)).toMatchObject({
      kind: 'retry',
      attempt: 2,
      rootTaskId: TASK_ID,
      delayMs: 5_000,
    });
    const last = failedStart({
      metadata: { startup_retry: { root_task_id: TASK_ID, attempt: MAX_TASK_START_RETRIES } },
    });
    expect(planTaskStartRecovery(last)).toEqual({
      kind: 'give_up',
      reason: 'retries_exhausted',
      attempts: MAX_TASK_START_RETRIES + 1,
    });
  });

  it('never re-admits after spawn even when the executor has not connected', () => {
    expect(
      planTaskStartRecovery(
        failedStart({
          metadata: { startup_retry_blocked: 'executor_spawn_attempted' },
        })
      )
    ).toBeNull();
  });

  it('uses the launch error when it is more specific than the stored message', () => {
    const wrapped = new Error('launch failed', {
      cause: Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' }),
    });
    expect(
      planTaskStartRecovery(failedStart({ error_message: 'launch failed' }), wrapped)
    ).toMatchObject({ kind: 'retry' });
  });

  it.each([
    [
      'a non-transient launch error',
      { error_message: 'Missing required environment variables: X' },
    ],
    ['a Task whose executor connected', { executor_connected_at: '2026-12-02T23:39:30.000Z' }],
    ['a completed Task', { status: TaskStatus.COMPLETED }],
  ])('leaves %s alone', (_label, overrides) => {
    expect(planTaskStartRecovery(failedStart(overrides as Partial<Task>))).toBeNull();
  });

  it.each([
    [
      'a server-stamped MCP prompt',
      {
        prompt_provenance: { version: 1 } as unknown as NonNullable<
          Task['metadata']
        >['prompt_provenance'],
      },
    ],
    ['a fenced Teams prompt', { gateway_task_source: { ...slackSource, channel_type: 'teams' } }],
  ])('never replays %s', (_label, metadata) => {
    expect(planTaskStartRecovery(failedStart({ metadata: metadata as Task['metadata'] }))).toEqual({
      kind: 'give_up',
      reason: 'not_replayable',
      attempts: 1,
    });
  });
});

describe('failedBeforeExecutorConnected', () => {
  it('trusts the missing connect time even after the transcript reset the tool count', () => {
    expect(failedBeforeExecutorConnected(failedStart({ recorded_tool_count: null }))).toBe(true);
    expect(
      failedBeforeExecutorConnected(failedStart({ executor_connected_at: '2026-12-02T23:39:30Z' }))
    ).toBe(false);
  });
});

describe('submitTaskStartRetry', () => {
  it('re-admits the same prompt as the same actor with a stable ID and the reply address', async () => {
    const failed = failedStart({
      metadata: {
        ...failedStart().metadata,
        gateway_reply_metadata: { processing_comment_id: 7 },
        completion_callback: {
          target_session_id: 'parent' as SessionID,
          requested_from_session_id: 'parent' as SessionID,
          requested_by_user_id: USER_ID,
        },
      },
    });
    const plan = planTaskStartRecovery(failed);
    if (plan?.kind !== 'retry') throw new Error('expected a retry plan');
    const user = { user_id: USER_ID, role: 'member' } as unknown as User;
    const sleep = vi.fn(async () => undefined);
    const submitPrompt = vi.fn(async () => ({ task_id: plan.retryTaskId }) as Task);

    await submitTaskStartRetry(
      { submitPrompt, loadUser: async () => user, sleep },
      failed,
      plan,
      'tenant-a'
    );

    expect(sleep).toHaveBeenCalledWith(2_000);
    expect(submitPrompt).toHaveBeenCalledWith(
      {
        prompt: failed.full_prompt,
        messageSource: 'gateway',
        idempotencyTaskId: taskStartRetryTaskId(TASK_ID),
        metadata: {
          gateway_task_source: slackSource,
          gateway_reply_metadata: { processing_comment_id: 7 },
          startup_retry: { root_task_id: TASK_ID, attempt: 1 },
        },
      },
      {
        route: { id: SESSION_ID },
        user,
        tenant: { tenant_id: 'tenant-a', source: 'explicit' },
        _taskCompletionCallback: failed.metadata?.completion_callback,
      }
    );
    // Occurrence identities stay with the failed Task.
    const [[data]] = submitPrompt.mock.calls as unknown as [[{ metadata: object }]];
    expect(data.metadata).not.toHaveProperty('gateway_inbound_event_id');
    expect(data.metadata).not.toHaveProperty('initial_message_id');
  });

  it('refuses to re-admit for an actor that no longer exists', async () => {
    const failed = failedStart();
    const plan = planTaskStartRecovery(failed);
    if (plan?.kind !== 'retry') throw new Error('expected a retry plan');
    const submitPrompt = vi.fn();
    await expect(
      submitTaskStartRetry(
        { submitPrompt, loadUser: async () => null, sleep: async () => undefined },
        failed,
        plan,
        'tenant-a'
      )
    ).rejects.toThrow(/no longer exists/);
    expect(submitPrompt).not.toHaveBeenCalled();
  });
});

describe('executor spawn marker', () => {
  it('tags only the error raised after spawn', () => {
    const spawned = markExecutorSpawnAttempted(new Error('after spawn'));
    expect(wasExecutorSpawnAttempted(spawned)).toBe(true);
    expect(wasExecutorSpawnAttempted(new Error('before spawn'))).toBe(false);
    expect(wasExecutorSpawnAttempted('string')).toBe(false);
  });
});
