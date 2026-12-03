import type { SessionID, Task, TaskID, User, UserID } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import { taskStartRetryTaskId } from './durable-task-id.js';
import {
  failedBeforeExecutorConnected,
  MAX_TASK_START_RETRIES,
  markExecutorSpawnAttempted,
  planTaskStartRecovery,
  recoverPendingTaskStart,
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

describe('durable startup recovery', () => {
  const pending = () =>
    failedStart({
      error_message: 'connection failure',
      metadata: { ...failedStart().metadata, startup_retry_pending: true },
    });
  const dependencies = () => ({
    loadRetryTask: vi.fn<(_taskId: TaskID) => Promise<Task | null>>(async () => null),
    loadUser: vi.fn<(_userId: string) => Promise<User | null>>(
      async () => ({ user_id: USER_ID }) as User
    ),
    submitPrompt: vi.fn(async () => ({ task_id: taskStartRetryTaskId(TASK_ID) }) as Task),
    sleep: vi.fn(async () => undefined),
    notifyRetry: vi.fn(async () => undefined),
    notifyFailure: vi.fn(async () => undefined),
    settle: vi.fn(async () => undefined),
  });

  it('recovers the persisted decision after process loss during backoff', async () => {
    const task = pending();
    const interrupted = dependencies();
    // Model a daemon dying in its sleep: no submit and no settlement occurs.
    interrupted.sleep.mockImplementation(() => new Promise(() => {}));
    void recoverPendingTaskStart(interrupted, task, 'tenant-a');
    await vi.waitFor(() => expect(interrupted.sleep).toHaveBeenCalled());
    expect(interrupted.submitPrompt).not.toHaveBeenCalled();
    expect(interrupted.settle).not.toHaveBeenCalled();

    // New daemon, no process-local state. Only the persisted row is reused.
    const restarted = dependencies();
    await recoverPendingTaskStart(restarted, JSON.parse(JSON.stringify(task)), 'tenant-a');
    expect(restarted.submitPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyTaskId: taskStartRetryTaskId(TASK_ID),
      }),
      expect.objectContaining({ tenant: { tenant_id: 'tenant-a', source: 'explicit' } })
    );
    expect(restarted.settle).toHaveBeenCalledWith(task, true);
    expect(restarted.notifyFailure).not.toHaveBeenCalled();
  });

  it('leaves the plan recoverable when a database actor lookup fails', async () => {
    const task = pending();
    const deps = dependencies();
    deps.loadUser.mockRejectedValueOnce(
      Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' })
    );
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.settle).not.toHaveBeenCalled();
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.submitPrompt).toHaveBeenCalledOnce();
    expect(deps.settle).toHaveBeenCalledWith(task, true);
  });

  it('keeps a failed retry-row read discoverable and reconciles a lost admission acknowledgement', async () => {
    const task = pending();
    const deps = dependencies();
    deps.loadRetryTask.mockRejectedValueOnce(new Error('read failed'));
    await expect(recoverPendingTaskStart(deps, task, 'tenant-a')).rejects.toThrow('read failed');
    expect(deps.settle).not.toHaveBeenCalled();
    deps.loadRetryTask.mockResolvedValue({
      ...task,
      task_id: taskStartRetryTaskId(TASK_ID),
      status: TaskStatus.QUEUED,
    });
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.settle).toHaveBeenCalledWith(task, true);
    // Delivery reconciles the admitted Task's durable notice claim.
    expect(deps.notifyRetry).toHaveBeenCalledWith(task, 1);
    expect(deps.notifyFailure).not.toHaveBeenCalled();
    expect(deps.submitPrompt).not.toHaveBeenCalled();
  });

  it('does not announce a competing admission as a failure after actor revocation', async () => {
    const task = pending();
    const deps = dependencies();
    deps.submitPrompt.mockRejectedValueOnce(new Error('authority revoked'));
    deps.loadRetryTask.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...task,
      task_id: taskStartRetryTaskId(TASK_ID),
      status: TaskStatus.QUEUED,
    });
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.settle).toHaveBeenCalledWith(task, true);
    expect(deps.notifyFailure).not.toHaveBeenCalled();
  });

  it('retains a missing-tenant decision for discovery in its own tenant', async () => {
    const deps = dependencies();
    const task = pending();
    await recoverPendingTaskStart(deps, task, undefined);
    expect(deps.submitPrompt).not.toHaveBeenCalled();
    expect(deps.settle).not.toHaveBeenCalled();
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.submitPrompt).toHaveBeenCalledOnce();
  });

  it('delivers a failure before settling a missing actor, and retains a failed delivery', async () => {
    const deps = dependencies();
    const task = pending();
    deps.loadUser.mockResolvedValue(null);
    deps.notifyFailure.mockRejectedValueOnce(new Error('provider unavailable'));
    await expect(recoverPendingTaskStart(deps, task, 'tenant-a')).rejects.toThrow(
      'provider unavailable'
    );
    expect(deps.settle).not.toHaveBeenCalled();
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.settle).toHaveBeenCalledWith(task, false);
    expect(deps.submitPrompt).not.toHaveBeenCalled();
  });

  it('keeps an admitted retry discoverable when its notice claim fails', async () => {
    const task = pending();
    const deps = dependencies();
    deps.notifyRetry.mockRejectedValueOnce(new Error('notice claim unavailable'));
    await expect(recoverPendingTaskStart(deps, task, 'tenant-a')).rejects.toThrow(
      'notice claim unavailable'
    );
    expect(deps.settle).not.toHaveBeenCalled();
    deps.loadRetryTask.mockResolvedValue({
      ...task,
      task_id: taskStartRetryTaskId(TASK_ID),
      status: TaskStatus.QUEUED,
    });
    await recoverPendingTaskStart(deps, task, 'tenant-a');
    expect(deps.submitPrompt).toHaveBeenCalledOnce();
    expect(deps.notifyRetry).toHaveBeenCalledTimes(2);
    expect(deps.settle).toHaveBeenCalledWith(task, true);
    expect(deps.notifyFailure).not.toHaveBeenCalled();
  });

  it('never announces failure after admission when settlement loses its acknowledgement', async () => {
    const deps = dependencies();
    deps.settle.mockRejectedValueOnce(new Error('settlement failed'));
    await expect(recoverPendingTaskStart(deps, pending(), 'tenant-a')).rejects.toThrow(
      'settlement failed'
    );
    expect(deps.submitPrompt).toHaveBeenCalledOnce();
    expect(deps.notifyFailure).not.toHaveBeenCalled();
  });
});
