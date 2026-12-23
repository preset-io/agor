import {
  BranchRepository,
  createTenantScopedDatabaseProxy,
  GatewayChannelRepository,
  generateId,
  RepoRepository,
  runWithTenantContext,
  SessionRepository,
  TaskRepository,
  ThreadSessionMapRepository,
} from '@agor/core/db';
import { getConnector } from '@agor/core/gateway';
import { TaskStatus, type UserID } from '@agor/core/types';
import { expect, vi } from 'vitest';
import { ownedDbTest as test } from '../../../../packages/core/src/db/test-helpers';
import { GatewayService } from './gateway.js';

vi.mock('@agor/core/gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agor/core/gateway')>()),
  getConnector: vi.fn(),
}));

async function seed(db: Parameters<typeof test>[0]['db'], pending: boolean) {
  const owner = 'test-user' as UserID;
  const repo = await new RepoRepository(db).create({
    slug: generateId(),
    name: 'Notice fixture',
    repo_type: 'local',
    local_path: '/disposable/notice',
    default_branch: 'main',
  });
  const branch = await new BranchRepository(db).create({
    repo_id: repo.repo_id,
    name: 'notice-fixture',
    ref: 'main',
    branch_unique_id: 1,
    path: '/disposable/notice/branch',
    created_by: owner,
  });
  const session = await new SessionRepository(db).create({
    branch_id: branch.branch_id,
    agentic_tool: 'codex',
    created_by: owner,
  });
  const channel = await new GatewayChannelRepository(db).create({
    name: 'Notice destination',
    channel_type: 'slack',
    enabled: true,
    target_branch_id: branch.branch_id,
    created_by: owner,
    config: { bot_token: 'test-bot-token', app_token: 'test-app-token' },
  });
  const mapping = await new ThreadSessionMapRepository(db).create({
    channel_id: channel.id,
    session_id: session.session_id,
    branch_id: branch.branch_id,
    thread_id: 'C000-1.1',
  });
  const tasks = new TaskRepository(db);
  const task = await tasks.create({
    session_id: session.session_id,
    created_by: owner,
    full_prompt: 'UI prompt',
    status: TaskStatus.FAILED,
    message_range: { start_index: 0, end_index: 0, start_timestamp: new Date().toISOString() },
    git_state: { ref_at_start: 'main', sha_at_start: 'unknown' },
    metadata: {
      source: 'agor',
      ...(pending
        ? {
            startup_recovery: {
              status: 'pending' as const,
              expires_at: new Date(Date.now() + 60_000).toISOString(),
              launch_options: { permissionMode: 'default' as const, stream: true },
            },
          }
        : {}),
    },
  });
  const guarded = createTenantScopedDatabaseProxy(db, { requireScope: true });
  const makeService = () => new GatewayService(guarded, {} as never);
  const sendMessage = vi.fn(async () => 'provider-message-id');
  vi.mocked(getConnector).mockReturnValue({ sendMessage } as never);
  const inTenant = <T>(run: () => T) => runWithTenantContext('notice-tenant', run);
  return { tasks, task, mapping, makeService, sendMessage, inTenant };
}

test('repairs UI launch notice after restart', async ({ db }) => {
  const { tasks, task, mapping, makeService, sendMessage, inTenant } = await seed(db, true);
  vi.useFakeTimers();
  const original = makeService();
  const replacement = makeService();
  try {
    await inTenant(() => original.flushOutboundBuffer(task.session_id, { taskId: task.task_id }));
    expect(sendMessage).not.toHaveBeenCalled();
    await original.stopListeners();
    // The replacement has no Task event or in-memory retry to replay.
    await inTenant(() => replacement.refreshChannelState());
    await vi.advanceTimersByTimeAsync(1);
    expect(sendMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: mapping.thread_id })
    );
    await vi.waitFor(async () =>
      expect((await tasks.findById(task.task_id))?.metadata?.gateway_failure_notice).toBeDefined()
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendMessage).toHaveBeenCalledOnce();
  } finally {
    await original.stopListeners();
    await replacement.stopListeners();
    vi.useRealTimers();
  }
});

test('retries UI failure notice from due sweep', async ({ db }) => {
  const { tasks, task, makeService, sendMessage, inTenant } = await seed(db, false);
  vi.useFakeTimers();
  const original = makeService();
  const replacement = makeService();
  try {
    sendMessage.mockRejectedValueOnce(new Error('provider unavailable'));
    await inTenant(() => original.flushOutboundBuffer(task.session_id, { taskId: task.task_id }));
    expect(sendMessage).toHaveBeenCalledOnce();
    const failed = await tasks.findById(task.task_id);
    expect(failed?.metadata?.gateway_failure_notice).toBeUndefined();
    expect(failed?.metadata?.gateway_failure_notice_due_at).toBeDefined();
    await original.stopListeners();
    await inTenant(() => replacement.refreshChannelState());
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect((await tasks.findById(task.task_id))?.metadata?.gateway_failure_notice).toBeDefined()
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  } finally {
    await original.stopListeners();
    await replacement.stopListeners();
    vi.useRealTimers();
  }
});
