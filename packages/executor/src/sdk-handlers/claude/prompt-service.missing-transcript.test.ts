import { generateId } from '@agor/core';
import type { SDKMessage } from '@agor/core/sdk';
import type { SessionID } from '@agor/core/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageRole } from '../../types.js';
import { classifyClaudeResultFailure, MESSAGES } from './claude-error.js';
import { type ProcessedEvent, SDKMessageProcessor } from './message-processor.js';
import {
  ClaudePromptService,
  describeMissingTranscript,
  SAVED_CONVERSATION_NOT_FOUND_NOTICE,
} from './prompt-service.js';
import { setupQuery } from './query-builder.js';

vi.mock('./query-builder.js', () => ({ setupQuery: vi.fn() }));

const sessionId = generateId() as SessionID;
const PARENT_SDK_ID = 'ef3c7295-0000-4000-8000-000000000000';
const PHANTOM_FORK_ID = 'af30440a-0000-4000-8000-000000000000';
const FRESH_SDK_ID = 'f2e5a000-0000-4000-8000-000000000000';

/**
 * Exact shape Claude Code 2.1.288 prints for `--resume <id> --fork-session`
 * when the transcript is missing: the only message, zero turns, and a new
 * session id that was never written to disk.
 */
function missingTranscriptResult(): SDKMessage {
  return {
    type: 'result',
    subtype: 'error_during_execution',
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: true,
    num_turns: 0,
    stop_reason: null,
    session_id: PHANTOM_FORK_ID,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    uuid: generateId(),
    errors: [`No conversation found with session ID: ${PARENT_SDK_ID}`],
  } as unknown as SDKMessage;
}

function freshTurn(): SDKMessage[] {
  return [
    { type: 'system', subtype: 'init', session_id: FRESH_SDK_ID, model: 'claude' },
    {
      type: 'assistant',
      session_id: FRESH_SDK_ID,
      parent_tool_use_id: null,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: 1,
      duration_ms: 5,
      duration_api_ms: 5,
      result: 'hello',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
      uuid: generateId(),
      session_id: FRESH_SDK_ID,
    },
  ] as unknown as SDKMessage[];
}

function query(messages: SDKMessage[], resumeTarget?: unknown) {
  const iterator = (async function* () {
    yield* messages;
  })();
  return {
    query: {
      [Symbol.asyncIterator]: () => iterator,
      releaseInput: vi.fn(),
      getContextUsage: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined),
      setMcpServers: vi.fn(),
      return: vi.fn(async (value?: unknown) => iterator.return(value as never)),
    },
    resolvedModel: 'claude',
    getStderrMetadata: () => ({ hasStderr: true, byteLength: 64 }),
    resumeTarget,
  } as never;
}

describe('Claude resume/fork of a missing transcript', () => {
  beforeEach(() => vi.mocked(setupQuery).mockReset());

  it('classifies the CLI verdict without echoing provider text', () => {
    const failure = classifyClaudeResultFailure(missingTranscriptResult());
    expect(failure?.category).toBe('session_not_found');
    expect(failure?.message).toBe(MESSAGES.sessionNotFound);
    expect(failure?.message).not.toContain(PARENT_SDK_ID);
  });

  it('does not capture the session id of a start that never created a session', async () => {
    const processor = new SDKMessageProcessor({ sessionId, enableTokenStreaming: false });
    const events = await processor.process(missingTranscriptResult() as never);
    expect(events.some((event) => event.type === 'session_id_captured')).toBe(false);
    expect(processor.getState().capturedAgentSessionId).toBeUndefined();
  });

  it('starts a fork clean with a notice instead of storing a phantom session id', async () => {
    const sessions = {
      // Fork on its first prompt: no SDK session of its own yet.
      findById: vi.fn().mockResolvedValue({ sdk_session_id: undefined }),
      update: vi.fn().mockResolvedValue({}),
    };
    const promptService = new ClaudePromptService({} as never, sessions as never);
    promptService.logger = { error: vi.fn() };
    vi.mocked(setupQuery)
      .mockResolvedValueOnce(query([missingTranscriptResult()]))
      .mockResolvedValueOnce(query(freshTurn()));

    const events: ProcessedEvent[] = [];
    for await (const event of promptService.promptSessionStreaming(sessionId, 'continue')) {
      events.push(event);
    }

    // The dead start is not reported as the task outcome.
    const results = events.filter((event) => event.type === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ failure: undefined });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'complete',
        role: MessageRole.SYSTEM,
        content: [{ type: 'text', text: SAVED_CONVERSATION_NOT_FOUND_NOTICE }],
      })
    );

    // Second attempt is a clean start that tells the model it has no history.
    expect(setupQuery).toHaveBeenCalledTimes(2);
    expect(vi.mocked(setupQuery).mock.calls[0][3]).toMatchObject({ resume: true });
    expect(vi.mocked(setupQuery).mock.calls[1][3]).toMatchObject({ resume: false });
    expect(vi.mocked(setupQuery).mock.calls[1][1]).toContain(SAVED_CONVERSATION_NOT_FOUND_NOTICE);
    expect(vi.mocked(setupQuery).mock.calls[1][1]).toMatch(/continue$/);

    const stored = sessions.update.mock.calls.map(([, patch]) => patch.sdk_session_id);
    expect(stored).not.toContain(PHANTOM_FORK_ID);
    expect(stored).toEqual([null, FRESH_SDK_ID]);
  });

  it('does not restart after a stop', async () => {
    const sessions = {
      findById: vi.fn().mockResolvedValue({ sdk_session_id: PARENT_SDK_ID }),
      update: vi.fn().mockResolvedValue({}),
    };
    const promptService = new ClaudePromptService({} as never, sessions as never);
    promptService.logger = { error: vi.fn() };
    const abortController = new AbortController();
    vi.mocked(setupQuery).mockImplementationOnce(async () => {
      abortController.abort();
      return query([missingTranscriptResult()]);
    });

    const events = await drain(promptService, abortController);
    expect(setupQuery).toHaveBeenCalledTimes(1);
    expect(sessions.update).not.toHaveBeenCalled();
    expect(events).toContainEqual({ type: 'stopped' });
  });

  it('does not restart after a stop while the dead session id is cleared', async () => {
    const abortController = new AbortController();
    const sessions = {
      findById: vi.fn().mockResolvedValue({ sdk_session_id: PARENT_SDK_ID }),
      update: vi.fn().mockImplementation(async () => {
        abortController.abort();
        return {};
      }),
    };
    const promptService = new ClaudePromptService({} as never, sessions as never);
    promptService.logger = { error: vi.fn() };
    vi.mocked(setupQuery)
      .mockResolvedValueOnce(query([missingTranscriptResult()]))
      .mockResolvedValueOnce(query(freshTurn()));

    const events = await drain(promptService, abortController);
    expect(setupQuery).toHaveBeenCalledTimes(1);
    expect(sessions.update).toHaveBeenCalledWith(sessionId, { sdk_session_id: null });
    expect(events).toContainEqual({ type: 'stopped' });
    expect(events.some((event) => event.type === 'complete')).toBe(false);
  });

  it('does not restart after a stop while the notice is persisted', async () => {
    const abortController = new AbortController();
    const sessions = {
      findById: vi.fn().mockResolvedValue({ sdk_session_id: PARENT_SDK_ID }),
      update: vi.fn().mockResolvedValue({}),
    };
    const promptService = new ClaudePromptService({} as never, sessions as never);
    promptService.logger = { error: vi.fn() };
    vi.mocked(setupQuery)
      .mockResolvedValueOnce(query([missingTranscriptResult()]))
      .mockResolvedValueOnce(query(freshTurn()));

    // The consumer persists each event before pulling the next; Stop lands then.
    const events = await drain(promptService, abortController, (event) => {
      if (event.type === 'complete' && event.role === MessageRole.SYSTEM) abortController.abort();
    });
    expect(setupQuery).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ type: 'stopped' });
  });

  it('logs the full sdk_session_id it drops and the cwd the CLI searched', async () => {
    const sessions = {
      findById: vi.fn().mockResolvedValue({ sdk_session_id: PARENT_SDK_ID }),
      update: vi.fn().mockResolvedValue({}),
    };
    const promptService = new ClaudePromptService({} as never, sessions as never);
    promptService.logger = { error: vi.fn() };
    vi.mocked(setupQuery)
      .mockResolvedValueOnce(
        query([missingTranscriptResult()], { sdkSessionId: PARENT_SDK_ID, cwd: '/branches/b1' })
      )
      .mockResolvedValueOnce(query(freshTurn()));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await drain(promptService, new AbortController());
      const lines = warn.mock.calls.map((args) => String(args[0]));
      const line = lines.find((text) => text.includes('saved conversation not found'));
      expect(line).toContain(`dropping sdk_session_id=${PARENT_SDK_ID}`);
      expect(line).toContain('cwd=/branches/b1');
      expect(sessions.update).toHaveBeenCalledWith(sessionId, { sdk_session_id: null });
    } finally {
      warn.mockRestore();
    }
  });

  it('names the fork source id and says it stays on the parent', () => {
    const parent = generateId() as SessionID;
    const line = describeMissingTranscript(sessionId, {
      sdkSessionId: PARENT_SDK_ID,
      forkedFromSessionId: parent,
      cwd: '/branches/b1',
    });
    expect(line).toContain(`fork source sdk_session_id=${PARENT_SDK_ID}`);
    expect(line).toContain('kept on parent session');
    expect(line).not.toContain('dropping');
    expect(line).toContain('cwd=/branches/b1');
  });
});

async function drain(
  promptService: ClaudePromptService,
  abortController: AbortController,
  onEvent?: (event: ProcessedEvent) => void
): Promise<ProcessedEvent[]> {
  const events: ProcessedEvent[] = [];
  for await (const event of promptService.promptSessionStreaming(
    sessionId,
    'continue',
    undefined,
    undefined,
    undefined,
    abortController
  )) {
    events.push(event);
    onEvent?.(event);
  }
  return events;
}
