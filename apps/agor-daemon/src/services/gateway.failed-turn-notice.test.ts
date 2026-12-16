import { readFileSync } from 'node:fs';
import type { TenantScopeAwareDatabase } from '@agor/core/db';
import { getCurrentTenantId, runWithTenantContext } from '@agor/core/db';
import { getConnector } from '@agor/core/gateway';
import type { Message, Task } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

function flushFor(task: Task, channelType = 'slack', rowsEmpty = false) {
  const sendMessage = vi.fn(async () => 'provider-message-id');
  vi.mocked(getConnector).mockReturnValue({ sendMessage } as never);
  const service = new GatewayService({} as TenantScopeAwareDatabase, {} as never);
  const rows: Message[] = [
    { message_id: 'm-1', session_id: sessionId, task_id: task.task_id, role: 'user' } as Message,
  ];
  if (rowsEmpty) rows.length = 0;
  Object.assign(service as unknown as Record<string, unknown>, {
    channelRepo: {
      findById: async () => ({
        id: mapping.channel_id,
        channel_type: channelType,
        enabled: true,
        config: {},
      }),
    },
    threadMapRepo: { findById: async () => mapping },
    taskRepo: {
      findById: async (id: string) => (id === task.task_id ? task : null),
      claimGatewayFailureNotice: async (_id: string, token: string) => {
        const metadata = task.metadata ?? {};
        if (
          metadata.gateway_failure_notice ||
          (metadata.gateway_failure_notice_claim &&
            Date.parse(metadata.gateway_failure_notice_claim.expires_at) > Date.now())
        )
          return false;
        const expires_at = new Date(Date.now() + 300_000).toISOString();
        task.metadata = {
          ...metadata,
          gateway_failure_notice_claim: { token, expires_at },
          gateway_failure_notice_due_at: expires_at,
        };
        return true;
      },
      settleGatewayFailureNotice: async (_id: string, token: string, delivered: boolean) => {
        if (task.metadata?.gateway_failure_notice_claim?.token !== token) return false;
        task.metadata = {
          ...task.metadata,
          gateway_failure_notice_claim: undefined,
          gateway_failure_notice: delivered ? new Date().toISOString() : undefined,
          gateway_failure_notice_due_at: delivered ? undefined : new Date().toISOString(),
        };
        return true;
      },
      recordGatewayFailureNotice: async () => {
        task.metadata = { ...task.metadata, gateway_failure_notice: new Date().toISOString() };
      },
    },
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
  return { sendMessage, flush, rows, service };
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
  it('migrates an older transcript acknowledgement to the Task without sending again', async () => {
    const task = failedTask({});
    const { rows, flush, sendMessage } = flushFor(task);
    rows[0]!.metadata = { gateway_failure_notice: new Date().toISOString() };
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(task.metadata?.gateway_failure_notice).toBeDefined();
  });

  it('claims the Task across daemons even when a transcript row appears during delivery', async () => {
    const task = failedTask({});
    const first = flushFor(task, 'slack', true);
    const second = flushFor(task, 'slack');
    const sendMessage = vi.fn(async () => 'provider-message-id');
    vi.mocked(getConnector).mockReturnValue({ sendMessage } as never);
    await Promise.all([first.flush(), second.flush()]);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(task.metadata?.gateway_failure_notice).toBeDefined();
  });

  it('retries an unacknowledged notice from the due sweep without another task event', async () => {
    vi.useFakeTimers();
    const task = failedTask({ executor_connected_at: new Date().toISOString() });
    const { service, flush, sendMessage } = flushFor(task);
    sendMessage.mockRejectedValueOnce(new Error('provider temporarily unavailable'));
    const internals = service as unknown as {
      channelRepo: { findDisplayAll: () => Promise<unknown[]> };
      taskRepo: { findTaskStartNoticePage: ReturnType<typeof vi.fn> };
    };
    internals.channelRepo.findDisplayAll = async () => [{ enabled: true, channel_type: 'discord' }];
    internals.taskRepo.findTaskStartNoticePage = vi.fn(async () => ({
      tasks:
        task.metadata?.gateway_failure_notice_due_at &&
        Date.parse(task.metadata.gateway_failure_notice_due_at) <= Date.now() &&
        !task.metadata.gateway_failure_notice
          ? [task]
          : [],
    }));
    try {
      await flush();
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(task.metadata?.gateway_failure_notice).toBeUndefined();
      await runWithTenantContext('tenant-slack', () => service.refreshChannelState());
      await vi.advanceTimersByTimeAsync(30_001);
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(task.metadata?.gateway_failure_notice).toBeDefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      await service.stopListeners();
      vi.useRealTimers();
    }
  });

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

  it.each(['slack', 'discord', 'github', 'shortcut'])(
    'delivers an expired pending launch after restart without a new task event on %s',
    async (channelType) => {
      vi.useFakeTimers();
      const task = failedTask({
        metadata: {
          ...failedTask({}).metadata,
          startup_recovery: {
            status: 'pending',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            launch_options: { permissionMode: 'default', stream: true },
          },
        },
      });
      task.metadata!.gateway_task_source!.channel_type = channelType as never;
      task.metadata!.gateway_reply_metadata = { processing_comment_id: 7 };
      const { service, sendMessage, flush } = flushFor(task, channelType);
      const internals = service as unknown as {
        channelRepo: { findDisplayAll: () => Promise<unknown[]> };
        taskRepo: { findTaskStartNoticePage: ReturnType<typeof vi.fn> };
      };
      internals.channelRepo.findDisplayAll = async () => [
        { enabled: true, channel_type: 'discord' },
      ];
      // Model the tenant-scoped durable query; a foreign tenant cannot discover this task.
      const scannedTenants: Array<string | undefined> = [];
      internals.taskRepo.findTaskStartNoticePage = vi.fn(async () => {
        scannedTenants.push(getCurrentTenantId());
        return {
          tasks:
            getCurrentTenantId() === 'tenant-slack' &&
            Date.parse(task.metadata!.startup_recovery!.expires_at) <= Date.now() &&
            !task.metadata?.gateway_failure_notice
              ? [task]
              : [],
        };
      });
      try {
        await flush();
        expect(sendMessage).not.toHaveBeenCalled();
        // A replacement service discovers enabled channels at startup. No failed event is replayed.
        await runWithTenantContext('tenant-other', () => service.refreshChannelState());
        await vi.advanceTimersByTimeAsync(61_000);
        expect(sendMessage).not.toHaveBeenCalled();
        task.metadata!.startup_recovery!.expires_at = new Date(Date.now() + 60_000).toISOString();
        await runWithTenantContext('tenant-slack', () => service.refreshChannelState());
        await vi.advanceTimersByTimeAsync(1);
        expect(sendMessage).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(61_000);
        expect(sendMessage).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(sendMessage).toHaveBeenCalledOnce();
        internals.channelRepo.findDisplayAll = async () => [];
        await runWithTenantContext('tenant-slack', () => service.refreshChannelState());
        const ownScans = scannedTenants.filter((tenant) => tenant === 'tenant-slack').length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(scannedTenants.filter((tenant) => tenant === 'tenant-slack')).toHaveLength(ownScans);
      } finally {
        await service.stopListeners();
        vi.useRealTimers();
      }
    }
  );

  it('repairs an expired recovery whose retry committed before the daemon exited', async () => {
    vi.useFakeTimers();
    const task = failedTask({
      metadata: {
        ...failedTask({}).metadata,
        startup_recovery: {
          status: 'pending',
          expires_at: new Date(Date.now() - 1).toISOString(),
          launch_options: { permissionMode: 'default', stream: true },
        },
      },
    });
    const { service, sendMessage } = flushFor(task);
    const update = vi.fn(async () => undefined);
    Object.assign(service as unknown as Record<string, unknown>, {
      channelRepo: { findDisplayAll: async () => [{ enabled: true, channel_type: 'discord' }] },
      taskRepo: {
        findTaskStartNoticePage: async () => ({ tasks: [task] }),
        findById: async () => ({ task_id: 'admitted-retry' }),
        update,
      },
    });
    try {
      await runWithTenantContext('tenant-slack', () => service.refreshChannelState());
      await vi.advanceTimersByTimeAsync(1);
      expect(update).toHaveBeenCalledWith(task.task_id, {
        metadata: {
          ...task.metadata,
          startup_recovery: { ...task.metadata!.startup_recovery!, status: 'readmitted' },
        },
      });
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      await service.stopListeners();
      vi.useRealTimers();
    }
  });

  it('stays silent while the launch path re-admits a start that lost its connection', async () => {
    const { sendMessage, flush } = flushFor(
      failedTask({
        metadata: {
          ...failedTask({}).metadata,
          startup_recovery: {
            status: 'pending',
            expires_at: '2099-01-01T00:00:00Z',
            launch_options: { stream: true },
          },
        },
      })
    );
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('failed turn without AI access', () => {
  function missingCredential(
    channelType: string,
    config: Record<string, unknown>,
    resolutionPolicy: () => Promise<unknown> = async () => 'user_preferred'
  ) {
    const task = failedTask({});
    task.metadata!.gateway_task_source!.channel_type = channelType as never;
    task.metadata!.gateway_reply_metadata = { processing_comment_id: 7 };
    const harness = flushFor(task, channelType);
    harness.rows.push({
      message_id: 'm-2',
      session_id: sessionId,
      task_id: task.task_id,
      role: 'system',
      metadata: { error_kind: 'missing_credential', tool: 'codex' },
    } as Message);
    Object.assign(harness.service as unknown as Record<string, unknown>, {
      toolSettingsRepo: { resolutionPolicy },
      // Teams sends through a stored address, covered by its own tests.
      sendTeamsSystemMessage: async (_channel: unknown, threadId: string, text: string) => {
        await (harness.sendMessage as (message: unknown) => Promise<unknown>)({ threadId, text });
        return 'sent';
      },
      channelRepo: {
        findById: async () => ({
          id: mapping.channel_id,
          channel_type: channelType,
          enabled: true,
          config,
        }),
      },
    });
    return { ...harness, task };
  }
  const sentText = (sendMessage: ReturnType<typeof vi.fn>) =>
    (sendMessage.mock.calls[0]![0] as { text: string }).text;

  beforeEach(() => vi.stubEnv('AGOR_BASE_URL', 'https://team.example.com'));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['slack', 'align_slack_users'],
    ['discord', 'align_discord_users'],
    ['teams', 'align_teams_users'],
    ['github', 'align_github_users'],
    ['shortcut', 'align_shortcut_users'],
  ])('links an aligned %s sender to the settings of the tool that ran', async (type, key) => {
    const policyTenants: Array<string | undefined> = [];
    const { sendMessage, flush } = missingCredential(type, { [key]: true }, async () => {
      policyTenants.push(getCurrentTenantId());
      return 'user_preferred';
    });
    await flush();
    expect(policyTenants).toEqual(['tenant-slack']);
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sentText(sendMessage)).toContain("you haven't connected an account yet");
    expect(sentText(sendMessage)).toContain('https://team.example.com/ui/?user_settings=codex');
  });

  it.each([
    ['opencode', 'I run on OpenCode with OpenAI', 'user_settings=opencode'],
    // Other tools are labelled by the daemon; an unlabelled flag alone is not trusted.
    ['codex', 'the Agor session stopped with an error', 'Agor'],
  ])('reads an unlabelled missing key on %s as "%s"', async (agentic_tool, text, link) => {
    const { sendMessage, flush, rows, service } = missingCredential('slack', {
      align_slack_users: true,
    });
    rows[1]!.metadata = { is_task_failure: true, is_missing_credential_failure: true };
    Object.assign(service as unknown as Record<string, unknown>, {
      sessionRepo: {
        findById: async () => ({ agentic_tool, model_config: { provider: 'openai' } }),
      },
    });
    await flush();
    expect(sentText(sendMessage)).toContain(text);
    expect(sentText(sendMessage)).toContain(link);
  });

  it('sends people to an admin when the channel runs as a fixed user', async () => {
    const { sendMessage, flush } = missingCredential('slack', {});
    await flush();
    expect(sentText(sendMessage)).toContain('Ask a workspace admin to connect it');
    expect(sentText(sendMessage)).not.toContain('user_settings');
  });

  it('sends people to an admin when only the workspace key is allowed', async () => {
    const { sendMessage, flush } = missingCredential(
      'slack',
      { align_slack_users: true },
      async () => 'tenant_required'
    );
    await flush();
    expect(sentText(sendMessage)).toContain("isn't connected for this workspace yet");
  });

  it.each([{ align_slack_users: true }, {}])(
    'keeps the generic notice when the prompt came from Agor, not the thread (%o)',
    async (config) => {
      const { sendMessage, flush, task, service } = missingCredential('slack', config);
      task.metadata = {};
      Object.assign(service as unknown as Record<string, unknown>, {
        threadMapRepo: {
          findBySessionAmbiguityAware: async () => ({ mapping, ambiguous: false }),
        },
      });
      await flush();
      expect(sentText(sendMessage)).toContain('the Agor session stopped with an error');
    }
  );

  it('still delivers the generic notice when the reason cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { sendMessage, flush } = missingCredential(
      'slack',
      { align_slack_users: true },
      async () => {
        throw new Error('database unavailable');
      }
    );
    await flush();
    expect(sentText(sendMessage)).toContain('the Agor session stopped with an error');
  });
});

describe('terminal delivery ownership', () => {
  it.each(['slack', 'github'])(
    'delivers a transient FAILED Task outside the launch catch on %s',
    async (channelType) => {
      const task = failedTask({ error_message: 'write CONNECTION_CLOSED db.example.invalid:5432' });
      task.metadata!.gateway_task_source!.channel_type = channelType as never;
      task.metadata!.gateway_reply_metadata = { processing_comment_id: 7 };
      const { sendMessage, flush } = flushFor(task, channelType);
      await flush();
      expect(sendMessage).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])(
    'retries a failed provider notice without a false delivery marker (empty transcript: %s)',
    async (empty) => {
      const { sendMessage, flush, rows } = flushFor(failedTask({}), 'slack', empty);
      sendMessage.mockRejectedValueOnce(new Error('provider unavailable'));
      await flush();
      expect(rows[0]?.metadata?.gateway_failure_notice).toBeUndefined();
      await flush();
      await flush();
      expect(sendMessage).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['slack', 'github', 'shortcut'])(
    'remembers an acknowledged %s notice across a service restart without a transcript',
    async (channelType) => {
      const task = failedTask({});
      task.metadata!.gateway_task_source!.channel_type = channelType as never;
      task.metadata!.gateway_reply_metadata = { processing_comment_id: 7 };
      const first = flushFor(task, channelType, true);
      await first.flush();
      expect(first.sendMessage).toHaveBeenCalledOnce();
      const restarted = flushFor(task, channelType, true);
      await restarted.flush();
      expect(restarted.sendMessage).not.toHaveBeenCalled();
    }
  );

  it('does not mark a Teams notice delivered when its address lookup fails', async () => {
    const task = failedTask({});
    task.metadata!.gateway_task_source!.channel_type = 'teams';
    const { flush, rows, service } = flushFor(task, 'teams');
    Object.assign(service as unknown as Record<string, unknown>, {
      teamsAddressRepo: {
        loadFenced: async () => {
          throw new Error('database unavailable');
        },
      },
    });
    await flush();
    expect(rows[0]?.metadata?.gateway_failure_notice).toBeUndefined();
  });

  it('documents that repository-level failures do not produce gateway notices', () => {
    const guide = readFileSync(
      new URL('../../../agor-docs/content/guide/message-gateway.mdx', import.meta.url),
      'utf8'
    );
    expect(guide).toContain(
      'Failures recorded directly by repository cleanup do not trigger this notice'
    );
  });
});
