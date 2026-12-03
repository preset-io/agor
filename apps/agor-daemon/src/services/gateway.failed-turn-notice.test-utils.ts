import type { TenantScopeAwareDatabase } from '@agor/core/db';
import { runWithTenantContext } from '@agor/core/db';
import { getConnector } from '@agor/core/gateway';
import type { GatewayChannel, Message, Task, TaskID, ThreadSessionMap } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { vi } from 'vitest';
import { taskStartRetryTaskId } from '../utils/durable-task-id.js';
import { GatewayService } from './gateway.js';

export const tenantId = 'tenant-slack';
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

export function gatewayTask(overrides: Partial<Task> = {}): Task {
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

export function harness(
  task: Task,
  messages: Message[] = [],
  retry: Task = {
    ...task,
    task_id: taskStartRetryTaskId(task.task_id),
    metadata: { startup_retry: { root_task_id: task.task_id, attempt: 1 } },
  }
) {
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
    threadMapRepo: { findById: vi.fn(async () => ({ ...mapping, session_id: task.session_id })) },
    taskRepo: {
      findById: vi.fn(async (id: string) =>
        id === task.task_id ? task : id === retry.task_id ? retry : null
      ),
      claimTaskStartRetryNotice: vi.fn(async () => {
        if (retry.metadata?.startup_retry_notice_claimed) return false;
        retry.metadata = { ...retry.metadata, startup_retry_notice_claimed: true };
        return true;
      }),
    },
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
      service.flushOutboundBuffer(task.session_id, { taskId: task.task_id, ...options })
    );
  return { service, sendMessage, flush };
}
