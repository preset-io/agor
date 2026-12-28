import { SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE } from '@agor/core';
import type { SDKMessage } from '@agor/core/sdk';
import type { SessionID } from '@agor/core/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./query-builder.js', () => ({
  setupQuery: vi.fn(),
}));

import { isExecutorCleanupUnverified } from '../../termination-state.js';
import type { ProcessedEvent } from './message-processor.js';
import { ClaudePromptService } from './prompt-service.js';
import { setupQuery } from './query-builder.js';

const sessionId = 'session-1' as SessionID;

function sdkResult(uuid: string): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    result: '',
    stop_reason: null,
    total_cost_usd: 0.01,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      service_tier: 'standard',
    },
    modelUsage: {},
    permission_denials: [],
    uuid,
    session_id: 'sdk-session',
  };
}

const taskStarted = (taskId: string): SDKMessage =>
  ({
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    description: 'background fixture',
    uuid: `start-${taskId}`,
    session_id: 'sdk-session',
  }) as SDKMessage;

const taskCompleted = (taskId: string): SDKMessage =>
  ({
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    status: 'completed',
    output_file: `/tmp/${taskId}`,
    summary: 'done',
    uuid: `notification-${taskId}`,
    session_id: 'sdk-session',
  }) as SDKMessage;

/** A top-level (parentToolUseId null) or subagent assistant frame calling a tool. */
const assistantToolUse = (toolUseId: string, parentToolUseId: string | null = null): SDKMessage =>
  ({
    type: 'assistant',
    message: {
      id: `msg-${toolUseId}`,
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'render' } }],
    },
    parent_tool_use_id: parentToolUseId,
    uuid: `assistant-${toolUseId}`,
    session_id: 'sdk-session',
  }) as unknown as SDKMessage;

const toolResult = (toolUseId: string): SDKMessage =>
  ({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'rendered' }],
    },
    parent_tool_use_id: null,
    uuid: `result-${toolUseId}`,
    session_id: 'sdk-session',
  }) as unknown as SDKMessage;

/**
 * Models the installed SDK Query as a wrapper distinct from its inner message
 * generator. Iterating the Query returns the inner generator
 * (`[Symbol.asyncIterator]() { return this.sdkMessages }`), while the Query's own
 * `return()` runs `cleanup()` FIRST — closing the transport — and only then
 * delegates to the inner generator's `return()`
 * (`async return(e){ return await this.cleanup(), this.sdkMessages.return(e) }`).
 * Closing the transport is what resolves a held read, so teardown must call the
 * Query's `return()`, not the inner iterator's.
 */
function fakeQuery(
  messages: SDKMessage[] | ((transportClosed: Promise<void>) => AsyncGenerator<SDKMessage>)
) {
  const releaseInput = vi.fn();
  const getContextUsage = vi.fn().mockResolvedValue({
    totalTokens: 15,
    maxTokens: 200_000,
    percentage: 0.0075,
    memoryFiles: [{ path: 'SENTINEL_CONTEXT_MEMORY', type: 'project', tokens: 2 }],
    providerExtension: 'SENTINEL_CONTEXT_EXTENSION',
  });

  // The fake transport: `cleanup()` closes it, which resolves any read the inner
  // stream is holding (a wedged fake stream awaits `transportClosed`).
  let closeTransport = () => {};
  const transportClosed = new Promise<void>((resolve) => {
    closeTransport = () => resolve();
  });

  const inner =
    typeof messages === 'function'
      ? messages(transportClosed)
      : (async function* () {
          yield* messages;
        })();
  const innerReturn = vi.fn(inner.return.bind(inner));
  inner.return = innerReturn as typeof inner.return;

  const cleanup = vi.fn(async () => {
    closeTransport();
  });
  const queryReturn = vi.fn(async (value?: unknown) => {
    await cleanup();
    return inner.return(value as never);
  });

  return {
    [Symbol.asyncIterator]: () => inner,
    interrupt: vi.fn(),
    releaseInput,
    getContextUsage,
    cleanup,
    innerReturn,
    return: queryReturn,
  };
}

function service() {
  return new ClaudePromptService(
    {} as never,
    {
      findById: vi.fn().mockResolvedValue({
        session_id: sessionId,
        sdk_session_id: 'sdk-session',
      }),
    } as never
  );
}

describe('ClaudePromptService background task query lifetime', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(['closed', 'rejected', 'timed_out'] as const)(
    'preserves explicit query cleanup evidence when teardown is %s',
    async (outcome) => {
      vi.useFakeTimers();
      try {
        const abortController = new AbortController();
        const query = fakeQuery([]);
        if (outcome === 'rejected') query.return.mockRejectedValue(new Error('close failed'));
        if (outcome === 'timed_out') query.return.mockImplementation(() => new Promise(() => {}));
        vi.mocked(setupQuery).mockResolvedValue({
          query: query as never,
          resolvedModel: 'claude-sonnet-4-6',
          getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
        });
        const consume = async () => {
          for await (const _event of service().promptSessionStreaming(
            sessionId,
            'prompt',
            undefined,
            undefined,
            undefined,
            abortController
          )) {
            /* Drain the real adapter including its finally block. */
          }
        };
        const execution = consume();
        await vi.advanceTimersByTimeAsync(ClaudePromptService.QUERY_CLOSE_TIMEOUT_MS);
        await execution;
        expect(query.return).toHaveBeenCalledOnce();
        expect(isExecutorCleanupUnverified(abortController)).toBe(outcome !== 'closed');
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('treats success/is_error as terminal despite active background work', async () => {
    const query = fakeQuery([
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        description: 'fixture',
        uuid: 'start',
        session_id: 'sdk-session',
      },
      { ...sdkResult('api-error'), is_error: true },
      sdkResult('must-not-consume'),
    ]);
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const activity = vi.fn();
    const events = [];
    for await (const event of service().promptSessionStreaming(
      sessionId,
      'prompt',
      undefined,
      undefined,
      undefined,
      undefined,
      activity
    ))
      events.push(event);
    expect(events.filter((event) => event.type === 'result')).toHaveLength(1);
    expect(events.some((event) => event.type === 'complete')).toBe(false);
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
    expect(query.return).toHaveBeenCalledOnce();
    expect(query.releaseInput).toHaveBeenCalledOnce();
  });

  it.each([false, true])('distinguishes EOF from cancellation (aborted=%s)', async (aborted) => {
    const controller = new AbortController();
    const query = fakeQuery(async function* () {
      if (aborted) controller.abort();
      // A process can exit cleanly without emitting an SDK result.
      yield* [];
    });
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const events = [];
    for await (const event of service().promptSessionStreaming(
      sessionId,
      'prompt',
      undefined,
      undefined,
      undefined,
      controller
    ))
      events.push(event);
    expect(events.some((event) => event.type === 'stopped')).toBe(aborted);
    expect(events.some((event) => event.type === 'result')).toBe(false);
    expect(query.return).toHaveBeenCalledOnce();
  });

  it('waits for a delayed result and stops at that authority, before duplicates or late output', async () => {
    let release = () => {};
    const terminalReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = fakeQuery(async function* () {
      await terminalReady;
      yield sdkResult('terminal');
      yield sdkResult('terminal');
      throw new Error('must not read beyond terminal result');
    });
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const events = [];
    const draining = (async () => {
      for await (const event of service().promptSessionStreaming(sessionId, 'prompt'))
        events.push(event);
    })();
    await Promise.resolve();
    expect(query.releaseInput).not.toHaveBeenCalled();
    release();
    await draining;
    expect(events.filter((event) => event.type === 'result')).toHaveLength(1);
    expect(query.return).toHaveBeenCalledOnce();
  });

  it('diagnoses streamed text without an assistant envelope without logging the text', async () => {
    const sentinel = 'SENTINEL_MODEL_DELTA';
    const query = fakeQuery([
      {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: sentinel },
        },
        parent_tool_use_id: null,
        uuid: 'delta',
        session_id: 'sdk-session',
      },
      sdkResult('missing-assistant'),
    ]);
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for await (const _event of service().promptSessionStreaming(sessionId, 'prompt')) {
        /* drain */
      }
      const logged = JSON.stringify(error.mock.calls);
      expect(logged).toContain('assistants=0');
      expect(logged).toContain('text_deltas=true');
      expect(logged).not.toContain(sentinel);
    } finally {
      error.mockRestore();
    }
  });

  it('logs only projected result and stderr metadata for a hostile error result', async () => {
    const sentinel = 'SENTINEL_HOSTILE_RESULT_AND_STDERR_8f31';
    const query = fakeQuery([
      {
        ...sdkResult('hostile-result'),
        subtype: sentinel,
        is_error: true,
        result: sentinel,
      } as unknown as SDKMessage,
    ]);
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: true, byteLength: 37 }),
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      for await (const _event of service().promptSessionStreaming(sessionId, 'prompt')) {
        // Drain the real prompt-service result boundary.
      }

      const logged = JSON.stringify(error.mock.calls);
      expect(logged).toContain('subtype=unknown');
      expect(logged).toContain('stderr_bytes=37');
      expect(logged).not.toContain(sentinel);
    } finally {
      error.mockRestore();
    }
  });

  describe('orphaned background task notice on resume', () => {
    // Replays the live CLI resume sequence: a shell orphaned by the previous
    // process is reported as stopped, and its transcript-only notice gets a
    // zero-turn result before the human prompt's turn starts.
    const notice = (taskId: string): SDKMessage => ({
      type: 'system',
      subtype: 'task_notification',
      task_id: taskId,
      status: 'stopped',
      output_file: '',
      summary: "Background shell command didn't finish before the previous session ended",
      uuid: `notice-${taskId}`,
      session_id: 'sdk-session',
    });
    const zeroTurn = (uuid: string): SDKMessage => ({
      ...sdkResult(uuid),
      num_turns: 0,
      duration_ms: 108,
    });
    const init = {
      type: 'system',
      subtype: 'init',
      uuid: 'init',
      session_id: 'sdk-session',
    } as unknown as SDKMessage;
    const status = (value: 'requesting' | null): SDKMessage => ({
      type: 'system',
      subtype: 'status',
      status: value,
      uuid: `status-${value}`,
      session_id: 'sdk-session',
    });
    // Housekeeping the CLI may emit between the held result and our turn.
    const housekeeping: Array<[string, SDKMessage[]]> = [
      ['nothing', []],
      ['init and status', [init, status(null)]],
    ];
    const assistant = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'PONG' }] },
      parent_tool_use_id: null,
      uuid: 'assistant',
      session_id: 'sdk-session',
    } as unknown as SDKMessage;

    async function run(messages: Parameters<typeof fakeQuery>[0]) {
      const query = fakeQuery(messages);
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const events = [];
      for await (const event of service().promptSessionStreaming(sessionId, 'prompt'))
        events.push(event);
      return { events, query };
    }
    const resultIds = (events: Array<{ type: string; raw_sdk_message?: { uuid?: string } }>) =>
      events.filter((event) => event.type === 'result').map((event) => event.raw_sdk_message?.uuid);
    const silenced = async <T>(fn: () => Promise<T>) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        return await fn();
      } finally {
        error.mockRestore();
      }
    };

    it("skips each notice's zero-turn result and settles on the prompt's real result", async () => {
      const { events, query } = await run([
        notice('shell-1'),
        zeroTurn('orphan-1'),
        notice('shell-2'),
        zeroTurn('orphan-2'),
        assistant,
        sdkResult('real-result'),
      ]);
      expect(resultIds(events)).toEqual(['real-result']);
      expect(events.find((event) => event.type === 'result')?.failure).toBeUndefined();
      expect(JSON.stringify(events)).not.toContain(SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE);
      expect(query.releaseInput).toHaveBeenCalledOnce();
    });

    it('keeps the hold across init and settles on the real result in the live order', async () => {
      const { events } = await run([
        notice('shell-1'),
        init,
        zeroTurn('orphan-1'),
        init,
        status('requesting'),
        assistant,
        sdkResult('real-result'),
      ]);
      expect(resultIds(events)).toEqual(['real-result']);
      expect(JSON.stringify(events)).not.toContain(SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE);
    });

    it('reads without the grace bound once the turn has started requesting', async () => {
      vi.useFakeTimers();
      try {
        const query = fakeQuery(
          (async function* () {
            yield notice('shell-1');
            yield init;
            yield zeroTurn('orphan-1');
            yield init;
            yield status('requesting');
            // A slow but healthy API response, far longer than the grace.
            await new Promise((resolve) =>
              setTimeout(resolve, ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS * 10)
            );
            yield assistant;
            yield sdkResult('real-result');
          })()
        );
        vi.mocked(setupQuery).mockResolvedValue({
          query: query as never,
          resolvedModel: 'claude-sonnet-4-6',
          getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
        });
        const events: Array<{ type: string; raw_sdk_message?: { uuid?: string } }> = [];
        const drained = (async () => {
          for await (const event of service().promptSessionStreaming(sessionId, 'prompt'))
            events.push(event);
        })();
        await vi.advanceTimersByTimeAsync(
          ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS * 10
        );
        await drained;
        expect(resultIds(events)).toEqual(['real-result']);
        expect(JSON.stringify(events)).not.toContain(SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not skip an error result after a notice', async () => {
      const { events } = await silenced(() =>
        run([
          notice('shell-1'),
          { ...zeroTurn('api-error'), is_error: true },
          sdkResult('must-not-consume'),
        ])
      );
      expect(resultIds(events)).toEqual(['api-error']);
      expect(events.find((event) => event.type === 'result')?.failure).toBeDefined();
    });

    it.each(housekeeping)(
      'settles a held zero-turn result as the zero-turn failure when the stream closes after %s',
      async (_label, between) => {
        const { events, query } = await silenced(() =>
          run([notice('shell-1'), zeroTurn('empty'), ...between])
        );
        expect(resultIds(events)).toEqual(['empty']);
        expect(JSON.stringify(events)).toContain(SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE);
        expect(query.releaseInput).toHaveBeenCalled();
      }
    );

    it.each(housekeeping)(
      'settles a held zero-turn result as the zero-turn failure when the stream stalls after %s',
      async (_label, between) => {
        vi.useFakeTimers();
        try {
          const query = fakeQuery((transportClosed) =>
            (async function* () {
              yield notice('shell-1');
              yield zeroTurn('empty');
              yield* between;
              // The CLI never starts the prompt's turn.
              await transportClosed;
            })()
          );
          vi.mocked(setupQuery).mockResolvedValue({
            query: query as never,
            resolvedModel: 'claude-sonnet-4-6',
            getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
          });
          const events: Array<{ type: string; raw_sdk_message?: { uuid?: string } }> = [];
          const drained = silenced(async () => {
            for await (const event of service().promptSessionStreaming(sessionId, 'prompt'))
              events.push(event);
          });
          await vi.advanceTimersByTimeAsync(ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS);
          await vi.advanceTimersByTimeAsync(ClaudePromptService.QUERY_CLOSE_TIMEOUT_MS);
          await drained;
          expect(resultIds(events)).toEqual(['empty']);
          expect(JSON.stringify(events)).toContain(SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE);
          expect(query.releaseInput).toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it('does not skip a zero-turn result without a system task notification', async () => {
      const { events } = await silenced(() =>
        run([
          {
            type: 'user',
            message: { role: 'user', content: '<task-notification>…</task-notification>' },
            parent_tool_use_id: null,
            origin: { kind: 'task-notification' },
            shouldQuery: false,
            uuid: 'scheduled-trigger',
            session_id: 'sdk-session',
          } as SDKMessage,
          zeroTurn('empty'),
          sdkResult('must-not-consume'),
        ])
      );
      expect(resultIds(events)).toEqual(['empty']);
      expect(JSON.stringify(events)).toContain(SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE);
    });
  });

  describe('post-result continuation boundary', () => {
    const grace = ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS;
    const startTask = (id: string): SDKMessage => ({
      type: 'system',
      subtype: 'task_started',
      task_id: id,
      description: 'Background task',
      uuid:
        id === 'one'
          ? '00000000-0000-4000-8000-000000000001'
          : '00000000-0000-4000-8000-000000000002',
      session_id: 'sdk-session',
    });
    const finishTask = (id: string): SDKMessage => ({
      type: 'system',
      subtype: 'task_notification',
      task_id: id,
      status: 'completed',
      output_file: '/tmp/task',
      summary: 'done',
      uuid:
        id === 'one'
          ? '00000000-0000-4000-8000-000000000003'
          : '00000000-0000-4000-8000-000000000004',
      session_id: 'sdk-session',
    });
    const assistant = (uuid: string, parent: string | null | undefined, tool = false) =>
      ({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: tool
            ? [{ type: 'tool_use', id: 'foreground-tool', name: 'Bash', input: {} }]
            : [{ type: 'text', text: 'Working' }],
        },
        ...(parent === undefined ? {} : { parent_tool_use_id: parent }),
        uuid,
        session_id: 'sdk-session',
      }) as unknown as SDKMessage;
    const delta = (parent: string | null | undefined) =>
      ({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Continuing' },
        },
        ...(parent === undefined ? {} : { parent_tool_use_id: parent }),
        uuid: 'continuation-delta',
        session_id: 'sdk-session',
      }) as unknown as SDKMessage;

    async function drive(
      messages: Parameters<typeof fakeQuery>[0],
      advanceMs: number,
      abortController?: AbortController
    ) {
      const query = fakeQuery(messages);
      const startedAt = Date.now();
      const interruptedAt: number[] = [];
      query.interrupt.mockImplementation(() => {
        interruptedAt.push(Date.now() - startedAt);
      });
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const activity = vi.fn();
      const events: ProcessedEvent[] = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(
          sessionId,
          'prompt',
          undefined,
          undefined,
          undefined,
          abortController,
          activity
        )) {
          events.push(event);
        }
      })();
      await vi.advanceTimersByTimeAsync(advanceMs);
      await drained;
      return { query, events, interruptedAt, activity };
    }

    it.each(['assistant', 'stream_event'] as const)(
      'lets a proven top-level %s continuation finish after the grace',
      async (frame) => {
        vi.useFakeTimers();
        try {
          const { query, events, interruptedAt } = await drive(
            (transportClosed) =>
              (async function* () {
                yield assistant('parent-assistant', null);
                yield startTask('one');
                yield sdkResult('parent-result');
                yield finishTask('one');
                yield frame === 'assistant'
                  ? assistant('continuation-tool', null, true)
                  : delta(null);
                const finished = await Promise.race([
                  new Promise<boolean>((resolve) => setTimeout(() => resolve(true), grace * 1.5)),
                  transportClosed.then(() => false),
                ]);
                if (!finished) return;
                yield assistant('continuation-assistant', null);
                yield sdkResult('continuation-result');
              })(),
            grace * 2
          );
          expect(interruptedAt).toEqual([]);
          expect(
            events
              .filter((event) => event.type === 'result')
              .map((event) => event.raw_sdk_message.uuid)
          ).toEqual(['parent-result', 'continuation-result']);
          expect(query.releaseInput).toHaveBeenCalledOnce();
          expect(query.return).toHaveBeenCalledOnce();
          expect(query.getContextUsage).toHaveBeenCalledOnce();
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it.each([
      ['nested assistant', assistant('nested-assistant', 'parent-tool')],
      ['unknown assistant', assistant('unknown-assistant', undefined)],
      ['nested stream_event', delta('parent-tool')],
      ['unknown stream_event', delta(undefined)],
    ] as const)('does not lift the grace for %s', async (_label, frame) => {
      vi.useFakeTimers();
      try {
        const { query, events, interruptedAt, activity } = await drive(
          (transportClosed) =>
            (async function* () {
              yield assistant('parent-assistant', null);
              yield startTask('one');
              yield sdkResult('parent-result');
              yield finishTask('one');
              yield frame;
              await transportClosed;
            })(),
          grace + 10
        );
        expect(interruptedAt).toEqual([grace]);
        expect(
          events
            .filter((event) => event.type === 'result')
            .map((event) => event.raw_sdk_message.uuid)
        ).toEqual(['parent-result']);
        expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
        expect(query.releaseInput).toHaveBeenCalledOnce();
        expect(query.return).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('still honors cancellation after the continuation has begun and outlasted the grace', async () => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const stopAt = grace * 1.5;
        setTimeout(() => controller.abort(), stopAt);
        const { query, events, interruptedAt, activity } = await drive(
          (transportClosed) =>
            (async function* () {
              yield assistant('parent-assistant', null);
              yield startTask('one');
              yield sdkResult('parent-result');
              yield finishTask('one');
              yield assistant('continuation-tool', null, true);
              const stopped = await Promise.race([
                new Promise<boolean>((resolve) => {
                  controller.signal.addEventListener('abort', () => resolve(true), { once: true });
                }),
                transportClosed.then(() => false),
              ]);
              if (!stopped) return;
              const error = new Error('aborted');
              error.name = 'AbortError';
              throw error;
            })(),
          stopAt + 10,
          controller
        );
        expect(interruptedAt).toEqual([]);
        expect(events).toContainEqual({ type: 'stopped' });
        expect(
          events
            .filter((event) => event.type === 'result')
            .map((event) => event.raw_sdk_message.uuid)
        ).toEqual(['parent-result']);
        expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
        expect(query.releaseInput).toHaveBeenCalledOnce();
        expect(query.return).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it('re-arms the grace when the continuation itself leaves a background task running', async () => {
      vi.useFakeTimers();
      try {
        const delay = grace * 1.5;
        const { query, events, interruptedAt, activity } = await drive(
          (transportClosed) =>
            (async function* () {
              yield assistant('parent-assistant', null);
              yield startTask('one');
              yield sdkResult('parent-result');
              yield finishTask('one');
              yield assistant('continuation-tool', null, true);
              const finished = await Promise.race([
                new Promise<boolean>((resolve) => setTimeout(() => resolve(true), delay)),
                transportClosed.then(() => false),
              ]);
              if (!finished) return;
              yield startTask('two');
              yield sdkResult('second-held-result');
              yield finishTask('two');
              await transportClosed;
            })(),
          delay + grace + 10
        );
        expect(interruptedAt).toEqual([delay + grace]);
        expect(
          events
            .filter((event) => event.type === 'result')
            .map((event) => event.raw_sdk_message.uuid)
        ).toContain('second-held-result');
        expect(
          activity.mock.calls.filter((args) => args[1] === 'background_task.start')
        ).toHaveLength(2);
        expect(
          activity.mock.calls.filter((args) => args[1] === 'background_task.complete')
        ).toHaveLength(2);
        expect(query.releaseInput).toHaveBeenCalledOnce();
        expect(query.return).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('retains the parent result and releases input only after the continuation result', async () => {
    const query = fakeQuery([
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        description: 'Explore',
        uuid: 'start',
        session_id: 'sdk-session',
      },
      sdkResult('parent-result'),
      {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-1',
        status: 'completed',
        output_file: '/tmp/task-1',
        summary: 'done',
        uuid: 'notification',
        session_id: 'sdk-session',
      },
      sdkResult('continuation-result'),
    ]);
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const activity = vi.fn();

    const events = [];
    for await (const event of service().promptSessionStreaming(
      sessionId,
      'prompt',
      undefined,
      undefined,
      undefined,
      undefined,
      activity
    )) {
      events.push(event);
    }

    expect(
      events.filter((event) => event.type === 'result').map((event) => event.raw_sdk_message.uuid)
    ).toEqual(['parent-result', 'continuation-result']);
    // `end` is an internal processor sentinel and is never yielded upstream.
    expect(events.filter((event) => event.type === 'end')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'context_usage')).toHaveLength(1);
    expect(events.find((event) => event.type === 'context_usage')).toEqual({
      type: 'context_usage',
      contextUsage: { totalTokens: 15, maxTokens: 200_000, percentage: 0.0075 },
    });
    expect(JSON.stringify(events)).not.toContain('SENTINEL_CONTEXT');
    expect(query.getContextUsage).toHaveBeenCalledTimes(1);
    expect(query.releaseInput).toHaveBeenCalledTimes(1);
    const terminalResult = events.filter((event) => event.type === 'result').at(-1);
    expect(terminalResult?.raw_sdk_message).toMatchObject({
      // Newer Claude SDKs report this cumulatively on each result. Keep the
      // terminal value instead of double-counting the parent result.
      total_cost_usd: 0.01,
      num_turns: 2,
      usage: { input_tokens: 20, output_tokens: 10 },
    });
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.start');
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
  });

  it('settles an early task_updated completion when no task_notification follows', async () => {
    const query = fakeQuery([
      {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        description: 'Short background Bash',
        uuid: 'start',
        session_id: 'sdk-session',
      },
      {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'task-1',
        patch: { status: 'completed', end_time: 1_000 },
        uuid: 'updated',
        session_id: 'sdk-session',
      },
      sdkResult('terminal-result'),
    ]);
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const activity = vi.fn();

    const events = [];
    for await (const event of service().promptSessionStreaming(
      sessionId,
      'prompt',
      undefined,
      undefined,
      undefined,
      undefined,
      activity
    )) {
      events.push(event);
    }

    expect(events.filter((event) => event.type === 'result')).toHaveLength(1);
    expect(query.releaseInput).toHaveBeenCalledTimes(1);
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.start');
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
  });

  it('settles the terminal turn even when getContextUsage never responds', async () => {
    vi.useFakeTimers();
    try {
      const query = fakeQuery([sdkResult('terminal-result')]);
      // Reproduce the production hang: the control request is issued (stdin is
      // held open for it) but the subprocess never answers it.
      query.getContextUsage.mockReturnValue(new Promise(() => {}));
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });

      const events: Array<{ type: string }> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(sessionId, 'prompt')) {
          events.push(event);
        }
      })();

      // Advance past the bounded getContextUsage budget; without the timeout the
      // generator would never break out of its for-await loop.
      await vi.advanceTimersByTimeAsync(ClaudePromptService.CONTEXT_USAGE_TIMEOUT_MS + 10);
      await drained;

      expect(events.filter((event) => event.type === 'result')).toHaveLength(1);
      // No context snapshot is yielded when the request times out.
      expect(events.filter((event) => event.type === 'context_usage')).toHaveLength(0);
      // Input is still released so the subprocess can close stdin and exit.
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles the turn when a background task never emits a terminal notification', async () => {
    // Production hang (#2288 follow-up): the model turn produced its `result`,
    // but a background task stayed `task_started` forever with no
    // task_notification/task_updated. The SDK watchdog is paused for the
    // background-task lifetime, so nothing bounds the wait — the Task would stay
    // `running` until a manual Stop, which then corrupts resume state and makes
    // the next prompt zero-turn. The bounded wait must settle the turn instead.
    vi.useFakeTimers();
    let finalized = false;
    try {
      const query = fakeQuery((transportClosed) =>
        (async function* () {
          try {
            yield {
              type: 'system',
              subtype: 'task_started',
              task_id: 'task-1',
              description: 'Never-settling background Bash',
              uuid: 'start',
              session_id: 'sdk-session',
            };
            yield sdkResult('parent-result');
            // The task never reports terminal and no continuation result arrives:
            // the read stays held exactly as the wedged subprocess did, until the
            // Query's cleanup() closes the transport.
            await transportClosed;
          } finally {
            finalized = true;
          }
        })()
      );
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const activity = vi.fn();

      const events: Array<{
        type: string;
        raw_sdk_message?: { uuid?: string };
        sdkSubtype?: string;
      }> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(
          sessionId,
          'prompt',
          undefined,
          undefined,
          undefined,
          undefined,
          activity
        )) {
          events.push(event);
        }
      })();

      // A background task is still active, so the generous active-task budget
      // applies. Advance past it; without the timeout the held read would never
      // resolve. No separate close-budget advance is needed: the Query's
      // cleanup() closes the transport, which resolves the held read and lets
      // teardown converge — that is exactly what this test proves.
      await vi.advanceTimersByTimeAsync(ClaudePromptService.BACKGROUND_TASK_ACTIVE_TIMEOUT_MS + 10);
      await drained;

      // The parent turn's success result is the terminal response; the turn
      // settles as a normal completion (no `stopped`, no error). A single
      // captured result is its own aggregate, so it is not re-emitted.
      expect(
        events
          .filter((event) => event.type === 'result')
          .map((event) => event.raw_sdk_message?.uuid)
      ).toEqual(['parent-result']);
      expect(events.some((event) => event.type === 'stopped')).toBe(false);
      // Input is released, subprocess work is cancelled best-effort, and the
      // Query is finalized: `return()` runs `cleanup()` (closing the transport),
      // which resolves the held read so the generator's finalizer actually runs —
      // no stray query is left alive to race the next resume.
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
      expect(query.interrupt).toHaveBeenCalledTimes(1);
      expect(query.return).toHaveBeenCalledTimes(1);
      expect(query.cleanup).toHaveBeenCalledTimes(1);
      expect(finalized).toBe(true);
      // Because a background task was still active (its work was stopped by the
      // teardown), a clear, queryable notice is surfaced into the conversation
      // for the user and the agent.
      const notice = events.find(
        (event) => event.type === 'sdk_event' && event.sdkSubtype === 'background_task_timeout'
      );
      expect(notice).toBeDefined();
      // The paused SDK watchdog is rebalanced for the abandoned background task.
      expect(activity).toHaveBeenCalledWith('progress', 'background_task.start');
      expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles when a background task settles but no continuation result follows', async () => {
    // Second silent state: the background task DID report terminal (draining the
    // active set to zero), but the SDK never woke a continuation `result`. The
    // query is still held open awaiting that continuation, so the idle timeout
    // must settle it — with activeBackgroundTasks already at zero.
    vi.useFakeTimers();
    let finalized = false;
    try {
      const query = fakeQuery((transportClosed) =>
        (async function* () {
          try {
            yield {
              type: 'system',
              subtype: 'task_started',
              task_id: 'task-1',
              description: 'Short background Bash',
              uuid: 'start',
              session_id: 'sdk-session',
            };
            yield sdkResult('parent-result');
            yield {
              type: 'system',
              subtype: 'task_notification',
              task_id: 'task-1',
              status: 'completed',
              output_file: '/tmp/task-1',
              summary: 'done',
              uuid: 'notification',
              session_id: 'sdk-session',
            };
            // The task settled, but no continuation result ever arrives.
            await transportClosed;
          } finally {
            finalized = true;
          }
        })()
      );
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const activity = vi.fn();

      const events: Array<{
        type: string;
        raw_sdk_message?: { uuid?: string };
        sdkSubtype?: string;
      }> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(
          sessionId,
          'prompt',
          undefined,
          undefined,
          undefined,
          undefined,
          activity
        )) {
          events.push(event);
        }
      })();

      // All tasks have settled, so only the short continuation grace applies —
      // not the generous active-task budget. Advancing just past the grace
      // settles the turn.
      await vi.advanceTimersByTimeAsync(ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS + 10);
      await drained;

      expect(
        events
          .filter((event) => event.type === 'result')
          .map((event) => event.raw_sdk_message?.uuid)
      ).toEqual(['parent-result']);
      expect(events.some((event) => event.type === 'stopped')).toBe(false);
      // The work finished (all tasks settled) — this is a clean settle, so NO
      // background-task-timeout notice is surfaced.
      expect(
        events.some(
          (event) => event.type === 'sdk_event' && event.sdkSubtype === 'background_task_timeout'
        )
      ).toBe(false);
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
      expect(query.interrupt).toHaveBeenCalledTimes(1);
      expect(query.return).toHaveBeenCalledTimes(1);
      expect(query.cleanup).toHaveBeenCalledTimes(1);
      expect(finalized).toBe(true);
      // The task's own settlement balances the watchdog; the timeout has no
      // remaining active tasks to rebalance.
      expect(activity).toHaveBeenCalledWith('progress', 'background_task.start');
      expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not interrupt a silent tool call inside the continuation turn', async () => {
    // Regression: the agent launched a background task and ended its turn; the
    // task settled and the SDK woke the continuation turn, which started a tool
    // call that stayed silent longer than the post-result grace (e.g. a long
    // render). The grace must not interrupt a continuation that has
    // already begun.
    vi.useFakeTimers();
    try {
      let finishTool = () => {};
      const toolFinished = new Promise<void>((resolve) => {
        finishTool = resolve;
      });
      const query = fakeQuery(async function* () {
        yield taskStarted('task-1');
        yield sdkResult('parent-result');
        yield taskCompleted('task-1');
        yield assistantToolUse('render-1');
        // The tool runs silently, far past the grace.
        await toolFinished;
        yield toolResult('render-1');
        yield sdkResult('continuation-result');
      });
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const events: Array<{ type: string; raw_sdk_message?: { uuid?: string } }> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(sessionId, 'prompt')) {
          events.push(event);
        }
      })();

      await vi.advanceTimersByTimeAsync(ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS * 3);
      expect(query.interrupt).not.toHaveBeenCalled();
      expect(query.releaseInput).not.toHaveBeenCalled();

      finishTool();
      await vi.advanceTimersByTimeAsync(0);
      await drained;

      expect(query.interrupt).not.toHaveBeenCalled();
      expect(
        events
          .filter((event) => event.type === 'result')
          .map((event) => event.raw_sdk_message?.uuid)
      ).toEqual(['parent-result', 'continuation-result']);
      expect(query.getContextUsage).toHaveBeenCalledTimes(1);
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
      expect(query.return).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  const turnStartSystemFrames = [
    { type: 'system', subtype: 'status', status: 'requesting' },
    { type: 'system', subtype: 'status', status: 'compacting' },
    { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 3, retry_delay_ms: 60_000 },
  ];

  it.each(turnStartSystemFrames)('preserves slow system-first continuations', async (frame) => {
    vi.useFakeTimers();
    try {
      let finishResponse = () => {};
      const responseReady = new Promise<void>((resolve) => {
        finishResponse = resolve;
      });
      const query = fakeQuery((transportClosed) =>
        (async function* () {
          yield taskStarted('task-1');
          yield sdkResult('parent-result');
          yield taskCompleted('task-1');
          yield { ...frame, uuid: 'system-frame', session_id: 'sdk-session' } as SDKMessage;
          await Promise.race([responseReady, transportClosed]);
          yield assistantToolUse('follow-up');
          yield toolResult('follow-up');
          yield sdkResult('continuation-result');
        })()
      );
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const results: Array<string | undefined> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(sessionId, 'prompt')) {
          if (event.type === 'result') results.push(event.raw_sdk_message?.uuid);
        }
      })();
      await vi.advanceTimersByTimeAsync(ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS * 3);
      // Always drain the mock, including on the pre-fix failure path.
      finishResponse();
      await vi.advanceTimersByTimeAsync(0);
      await drained;
      expect(query.interrupt).not.toHaveBeenCalled();
      expect(results).toEqual(['parent-result', 'continuation-result']);
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ...turnStartSystemFrames.map((frame) => ({ frame, active: true })),
    { frame: { type: 'system', subtype: 'status', status: null }, active: false },
  ])(
    'keeps the grace for ambiguous system frame $frame.subtype with active=$active',
    async ({ frame, active }) => {
      vi.useFakeTimers();
      try {
        const query = fakeQuery((transportClosed) =>
          (async function* () {
            yield taskStarted('task-1');
            yield sdkResult('parent-result');
            if (!active) yield taskCompleted('task-1');
            yield { ...frame, uuid: 'system-frame', session_id: 'sdk-session' } as SDKMessage;
            if (active) yield taskCompleted('task-1');
            await transportClosed;
          })()
        );
        vi.mocked(setupQuery).mockResolvedValue({
          query: query as never,
          resolvedModel: 'claude-sonnet-4-6',
          getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
        });
        const drained = (async () => {
          for await (const _event of service().promptSessionStreaming(sessionId, 'prompt')) {
            /* drain */
          }
        })();
        await vi.advanceTimersByTimeAsync(
          ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS + 10
        );
        await drained;
        expect(query.interrupt).toHaveBeenCalledTimes(1);
        expect(query.releaseInput).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('keeps the grace when only subagent output arrives after the held result', async () => {
    // A background Agent streams its own frames (parent_tool_use_id set) while
    // the parent is held. Those are not a continuation turn, so once the task
    // settles with no continuation the grace still settles the turn.
    vi.useFakeTimers();
    try {
      const query = fakeQuery((transportClosed) =>
        (async function* () {
          yield taskStarted('task-1');
          yield sdkResult('parent-result');
          yield assistantToolUse('subagent-tool', 'agent-launch-tool-use');
          yield taskCompleted('task-1');
          await transportClosed;
        })()
      );
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const events: Array<{ type: string; raw_sdk_message?: { uuid?: string } }> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(sessionId, 'prompt')) {
          events.push(event);
        }
      })();

      await vi.advanceTimersByTimeAsync(ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS + 10);
      await drained;

      expect(
        events
          .filter((event) => event.type === 'result')
          .map((event) => event.raw_sdk_message?.uuid)
      ).toEqual(['parent-result']);
      expect(query.interrupt).toHaveBeenCalledTimes(1);
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
      expect(query.return).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms the grace when a continuation turn ends with work still in the background', async () => {
    // Two background tasks: the first settles and wakes a continuation turn,
    // which ends while the second is still running. The next hold must apply
    // the budget again, so the query still settles if no further continuation
    // follows the second task.
    vi.useFakeTimers();
    try {
      const query = fakeQuery((transportClosed) =>
        (async function* () {
          yield taskStarted('task-1');
          yield taskStarted('task-2');
          yield sdkResult('parent-result');
          yield taskCompleted('task-1');
          yield assistantToolUse('follow-up');
          yield toolResult('follow-up');
          yield sdkResult('first-continuation');
          yield taskCompleted('task-2');
          await transportClosed;
        })()
      );
      vi.mocked(setupQuery).mockResolvedValue({
        query: query as never,
        resolvedModel: 'claude-sonnet-4-6',
        getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
      });
      const events: Array<{ type: string; raw_sdk_message?: { uuid?: string } }> = [];
      const drained = (async () => {
        for await (const event of service().promptSessionStreaming(sessionId, 'prompt')) {
          events.push(event);
        }
      })();

      await vi.advanceTimersByTimeAsync(ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS + 10);
      await drained;

      expect(
        events
          .filter((event) => event.type === 'result')
          .map((event) => event.raw_sdk_message?.uuid)
        // The third entry is the timeout path's cumulative aggregate re-emit.
      ).toEqual(['parent-result', 'first-continuation', 'first-continuation']);
      expect(query.interrupt).toHaveBeenCalledTimes(1);
      expect(query.releaseInput).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases input and balances watchdog activity when cancellation interrupts a task', async () => {
    const query = fakeQuery(async function* () {
      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-1',
        description: 'Explore',
        uuid: 'start',
        session_id: 'sdk-session',
      };
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });
    vi.mocked(setupQuery).mockResolvedValue({
      query: query as never,
      resolvedModel: 'claude-sonnet-4-6',
      getStderrMetadata: () => ({ hasStderr: false, byteLength: 0 }),
    });
    const activity = vi.fn();

    const events = [];
    for await (const event of service().promptSessionStreaming(
      sessionId,
      'prompt',
      undefined,
      undefined,
      undefined,
      undefined,
      activity
    )) {
      events.push(event);
    }

    expect(events).toContainEqual({ type: 'stopped' });
    expect(query.releaseInput).toHaveBeenCalledTimes(1);
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.start');
    expect(activity).toHaveBeenCalledWith('progress', 'background_task.complete');
  });
});
