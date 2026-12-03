import { runWithTenantContext } from '@agor/core/db';
import type { Message, Task, TaskID, User } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { taskStartRetryTaskId } from '../utils/durable-task-id.js';
import { planTaskStartRecovery, recoverPendingTaskStart } from '../utils/task-start-recovery.js';
import { gatewayFailedTurnReply } from './gateway.js';

vi.mock('@agor/core/gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agor/core/gateway')>();
  return { ...actual, getConnector: vi.fn() };
});

import { gatewayTask, harness, tenantId } from './gateway.failed-turn-notice.test-utils.js';

const taskId = gatewayTask().task_id as TaskID;
const promptMessage = {
  message_id: '019fd900-0000-7000-8000-000000000061',
  session_id: gatewayTask().session_id,
  task_id: taskId,
  role: 'user',
  type: 'user',
  index: 70,
  content: 'please make a video for the PR',
} as unknown as Message;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gateway failed-turn notice in chat threads', () => {
  it('announces a post-spawn failure without promising replay or claiming nothing ran', async () => {
    const task = gatewayTask({
      metadata: { ...gatewayTask().metadata, startup_retry_blocked: 'executor_spawn_attempted' },
    });
    const h = harness(task, [promptMessage]);
    await h.flush();
    expect(h.sendMessage).toHaveBeenCalledOnce();
    expect(gatewayFailedTurnReply(task)).not.toContain('Nothing was changed');
  });

  it('tells the Slack thread when the executor heartbeat was lost (e.g. memory limit)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // The shape verified containment settles for cause=heartbeat_lost.
    const task = gatewayTask({
      error_message:
        'Executor heartbeat lost; the executor may have crashed or disconnected. This can happen when the agent hits its memory limit.',
      executor_connected_at: '2026-12-02T23:39:30.000Z',
      termination_request: {
        cause: 'heartbeat_lost',
        requested_at: '2026-12-02T23:45:00.000Z',
      } as never,
    });
    const h = harness(task, [promptMessage]);

    await h.flush();

    expect(h.sendMessage).toHaveBeenCalledOnce();
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('the Agor session stopped with an error'),
      })
    );
  });

  it('tells the Slack thread when the session failed after the agent ran', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const task = gatewayTask({
      error_message: 'SDK error_during_execution',
      executor_connected_at: '2026-12-02T23:39:30.000Z',
    });
    const h = harness(task, [promptMessage]);

    await h.flush();

    expect(h.sendMessage).toHaveBeenCalledOnce();
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'D000-1.1',
        text: expect.stringContaining('the Agor session stopped with an error'),
      })
    );
  });

  it('stays silent while the launch path re-admits a start that lost its connection', async () => {
    const task = gatewayTask();
    task.metadata = { ...task.metadata, startup_retry_pending: true };
    const h = harness(task, [promptMessage]);
    await h.flush();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it('announces the final start failure once, even from concurrent turn-end hooks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const exhausted = gatewayTask({
      metadata: {
        ...gatewayTask().metadata,
        startup_retry: {
          root_task_id: '019fd900-0000-7000-8000-000000000001' as TaskID,
          attempt: 3,
        },
      },
    });
    const h = harness(exhausted, [promptMessage]);

    await Promise.all([h.flush(), h.flush()]);

    expect(h.sendMessage).toHaveBeenCalledOnce();
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'D000-1.1',
        text: expect.stringContaining(
          "I couldn't start this request after 4 attempts because Agor lost its database connection"
        ),
      })
    );
  });

  it('announces a start failure whose re-admission could not be made', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // The incident: the transcript failure row was never written either.
    const h = harness(gatewayTask(), []);

    await h.flush({ ignoreStartRetry: true });
    await h.flush({ ignoreStartRetry: true });

    expect(h.sendMessage).toHaveBeenCalledOnce();
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('mention me again to retry'),
      })
    );
  });

  it('posts nothing at the end of a completed turn, whose reply already streamed', async () => {
    const h = harness(gatewayTask({ status: TaskStatus.COMPLETED, error_message: undefined }), [
      promptMessage,
    ]);
    await h.flush();
    expect(h.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.5:5432'],
    ['EAI_AGAIN', 'getaddrinfo EAI_AGAIN database.internal'],
    ['57P03', 'the database system is shutting down'],
    ['08006', 'connection failure'],
  ])(
    'posts only the persisted retry decision for %s, not a generic failure',
    async (code, message) => {
      const task = gatewayTask({ error_message: message });
      // Exactly the launch-time decision, made from the error object, not text.
      const plan = planTaskStartRecovery(
        task,
        Object.assign(new Error(message), { code, name: 'PostgresError' })
      );
      expect(plan?.kind).toBe('retry');
      task.metadata = { ...task.metadata, startup_retry_pending: plan?.kind === 'retry' };
      const h = harness(task, [promptMessage]);
      await runWithTenantContext(tenantId, () => h.service.notifyTaskStartRetry(task, 1, 3));
      await h.flush();
      expect(h.sendMessage).toHaveBeenCalledOnce();
      expect(h.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Retrying automatically (retry 1 of 3)'),
        })
      );
    }
  );

  it('does not suppress a transient failure without a persisted retry decision', async () => {
    const h = harness(gatewayTask(), [promptMessage]);
    await h.flush();
    expect(h.sendMessage).toHaveBeenCalledOnce();
  });

  it('tells the thread that a failed start is being retried', async () => {
    const task = gatewayTask();
    const h = harness(task);
    await runWithTenantContext(tenantId, () => h.service.notifyTaskStartRetry(task, 1, 3));
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'D000-1.1',
        text: expect.stringContaining('Retrying automatically (retry 1 of 3)'),
      })
    );
  });
});

describe('durable retry notices', () => {
  it.each(['concurrent sweep', 'restart during backoff'])(
    'announces one retry decision after %s',
    async (mode) => {
      const task = gatewayTask({
        metadata: { ...gatewayTask().metadata, startup_retry_pending: true },
      });
      const retry = {
        ...task,
        task_id: taskStartRetryTaskId(taskId),
        status: TaskStatus.QUEUED,
        metadata: { startup_retry: { root_task_id: taskId, attempt: 1 } },
      };
      const h = harness(task, [], retry);
      let admitted: Task | null = null;
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const deps = () => ({
        loadRetryTask: async () => admitted,
        loadUser: async () => ({ user_id: task.created_by }) as User,
        submitPrompt: async () => {
          admitted = retry;
          return retry;
        },
        sleep: vi.fn(async () => undefined),
        notifyRetry: async () =>
          runWithTenantContext(tenantId, () => h.service.notifyTaskStartRetry(task, 1, 3)),
        notifyFailure: vi.fn(async () => undefined),
        settle: vi.fn(async () => undefined),
      });
      const first = deps();
      first.sleep.mockImplementation(() => waiting);
      const firstPass = recoverPendingTaskStart(first, task, tenantId);
      await vi.waitFor(() => expect(first.sleep).toHaveBeenCalledOnce());
      const next = deps();
      await recoverPendingTaskStart(next, JSON.parse(JSON.stringify(task)), tenantId);
      release();
      await firstPass;
      // A replacement daemon after admission sees only the persisted retry row.
      if (mode === 'restart during backoff') {
        await recoverPendingTaskStart(deps(), JSON.parse(JSON.stringify(task)), tenantId);
      }
      expect(h.sendMessage).toHaveBeenCalledOnce();
      expect(h.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Retrying automatically (retry 1 of 3)'),
        })
      );
    }
  );
});

describe('gatewayFailedTurnReply', () => {
  it('uses the persisted wrapped ECONNRESET decision after retries are exhausted', async () => {
    const task = gatewayTask({
      error_message: 'Failed query: select task',
      metadata: { ...gatewayTask().metadata, startup_retry: { root_task_id: taskId, attempt: 3 } },
    });
    Object.assign(task.metadata!, { startup_failure_kind: 'transient_database_connection' });
    const h = harness(task, [promptMessage]);
    await h.flush();
    expect(h.sendMessage).toHaveBeenCalledOnce();
    expect(h.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('after 4 attempts because Agor lost its database connection'),
      })
    );
  });

  it('keeps the generic reply for a run that failed after the agent started', () => {
    expect(
      gatewayFailedTurnReply(gatewayTask({ executor_connected_at: '2026-12-02T23:39:30Z' }))
    ).toContain('the Agor session stopped with an error');
  });

  it('says nothing ran when the database dropped before the agent started', () => {
    expect(
      gatewayFailedTurnReply(
        gatewayTask({
          task_id: taskStartRetryTaskId(taskId),
          metadata: { startup_retry: { root_task_id: taskId, attempt: 1 } },
        })
      )
    ).toBe(
      "I couldn't start this request after 2 attempts because Agor lost its database connection before the agent ran. Nothing was changed. The session is still available: mention me again to retry."
    );
  });
});
