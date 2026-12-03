import type { TenantScopeAwareDatabase } from '@agor/core/db';
import { runWithTenantContext } from '@agor/core/db';
import { getConnector } from '@agor/core/gateway';
import type { GatewayChannel, Message, Task, TaskID, ThreadSessionMap } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { taskStartRetryTaskId } from '../utils/durable-task-id.js';
import { GatewayService, gatewayFailedTurnReply } from './gateway.js';

vi.mock('@agor/core/gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agor/core/gateway')>();
  return { ...actual, getConnector: vi.fn() };
});

const tenantId = 'tenant-slack';
const CONNECTION_CLOSED = 'write CONNECTION_CLOSED agor-db.example.invalid:5432';
const sessionId = '019fd900-0000-7000-8000-000000000021';
const taskId = '019fd900-0000-7000-8000-000000000060' as TaskID;

const slackChannel = {
  id: '019fd900-0000-7000-8000-000000000010',
  name: 'Slack Bot',
  channel_type: 'slack',
  enabled: true,
  config: { bot_token: 'redacted-test-token' },
} as unknown as GatewayChannel;

const mapping = {
  id: '019fd900-0000-7000-8000-000000000020',
  channel_id: slackChannel.id,
  thread_id: 'D000-1.1',
  session_id: sessionId,
  status: 'active',
  metadata: { slack_active_thread_id: 'D000-1.1' },
} as unknown as ThreadSessionMap;

function gatewayTask(overrides: Partial<Task> = {}): Task {
  return {
    task_id: taskId,
    session_id: sessionId,
    status: TaskStatus.FAILED,
    full_prompt: 'please make a video for the PR',
    error_message: CONNECTION_CLOSED,
    metadata: {
      source: 'gateway',
      gateway_task_source: {
        gateway_channel_id: slackChannel.id,
        channel_type: 'slack',
        thread_id: mapping.thread_id,
        thread_session_map_id: mapping.id,
        provider_user_id: 'U000',
      },
    },
    ...overrides,
  } as unknown as Task;
}

function harness(task: Task, messages: Message[] = []) {
  const sendMessage = vi.fn(async () => 'provider-message-id');
  vi.mocked(getConnector).mockReturnValue({ sendMessage } as never);
  const service = new GatewayService(
    { run: vi.fn() } as unknown as TenantScopeAwareDatabase,
    {
      service: () => {
        throw new Error('no app services in this harness');
      },
    } as never
  );
  const rows = [...messages];
  Object.assign(service as unknown as Record<string, unknown>, {
    channelRepo: { findById: vi.fn(async () => slackChannel) },
    threadMapRepo: { findById: vi.fn(async () => mapping) },
    taskRepo: { findById: vi.fn(async (id: string) => (id === task.task_id ? task : null)) },
    messagesRepo: {
      findByTaskId: vi.fn(async (id: string) => rows.filter((row) => row.task_id === id)),
      mutateMetadataLocked: vi.fn(
        async (
          messageId: string,
          mutation: (metadata: Message['metadata']) => Message['metadata'] | null
        ) => {
          const index = rows.findIndex((row) => row.message_id === messageId);
          const metadata = mutation(rows[index]!.metadata);
          if (metadata === null) return { changed: false, message: rows[index] };
          rows[index] = { ...rows[index]!, metadata };
          return { changed: true, message: rows[index] };
        }
      ),
    },
  });
  const flush = (options: { ignoreStartRetry?: boolean } = {}) =>
    runWithTenantContext(tenantId, () =>
      service.flushOutboundBuffer(sessionId, { taskId, ...options })
    );
  return { service, sendMessage, flush };
}

const promptMessage = {
  message_id: '019fd900-0000-7000-8000-000000000061',
  session_id: sessionId,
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
    const h = harness(gatewayTask(), [promptMessage]);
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

describe('gatewayFailedTurnReply', () => {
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
