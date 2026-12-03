import type { TenantScopeAwareDatabase } from '@agor/core/db';
import { runWithTenantContext } from '@agor/core/db';
import { getConnector } from '@agor/core/gateway';
import type { Message, Task } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import { GatewayService } from './gateway.js';

vi.mock('@agor/core/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agor/core/gateway')>()),
  getConnector: vi.fn(),
}));

const sessionId = '019fd900-0000-7000-8000-000000000021';
const mapping = {
  id: '019fd900-0000-7000-8000-000000000020',
  channel_id: '019fd900-0000-7000-8000-000000000010',
  thread_id: 'D000-1.1',
  session_id: sessionId,
  metadata: {},
};

function flushFor(task: Task) {
  const sendMessage = vi.fn(async () => 'provider-message-id');
  vi.mocked(getConnector).mockReturnValue({ sendMessage } as never);
  const service = new GatewayService({} as TenantScopeAwareDatabase, {} as never);
  const rows: Message[] = [
    { message_id: 'm-1', session_id: sessionId, task_id: task.task_id, role: 'user' } as Message,
  ];
  Object.assign(service as unknown as Record<string, unknown>, {
    channelRepo: {
      findById: async () => ({
        id: mapping.channel_id,
        channel_type: 'slack',
        enabled: true,
        config: {},
      }),
    },
    threadMapRepo: { findById: async () => mapping },
    taskRepo: { findById: async () => task },
    messagesRepo: {
      findByTaskId: async () => rows,
      mutateMetadataLocked: async (_id: string, mutate: (m: Message['metadata']) => unknown) => {
        const next = mutate(rows[0]!.metadata);
        if (next === null) return { changed: false };
        rows[0] = { ...rows[0]!, metadata: next as Message['metadata'] };
        return { changed: true };
      },
    },
  });
  const flush = () =>
    runWithTenantContext('tenant-slack', () =>
      service.flushOutboundBuffer(sessionId, { taskId: task.task_id as never })
    );
  return { sendMessage, flush };
}

const failedTask = (overrides: Partial<Task>) =>
  ({
    task_id: '019fd900-0000-7000-8000-000000000060',
    session_id: sessionId,
    status: TaskStatus.FAILED,
    metadata: {
      gateway_task_source: {
        gateway_channel_id: mapping.channel_id,
        channel_type: 'slack',
        thread_id: mapping.thread_id,
        thread_session_map_id: mapping.id,
        provider_user_id: 'U000',
      },
    },
    ...overrides,
  }) as unknown as Task;

describe('gateway failure notice in a Slack thread', () => {
  it('tells the thread once that the turn failed, even from concurrent turn-end hooks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sendMessage, flush } = flushFor(
      failedTask({
        error_message: 'Executor heartbeat lost',
        executor_connected_at: '2026-12-02T23:39:30Z',
      })
    );
    await Promise.all([flush(), flush()]);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'D000-1.1',
        text: expect.stringContaining('the Agor session stopped with an error'),
      })
    );
  });

  it('stays silent while the launch path re-admits a start that lost its connection', async () => {
    const { sendMessage, flush } = flushFor(
      failedTask({ error_message: 'write CONNECTION_CLOSED agor-db.example.invalid:5432' })
    );
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
