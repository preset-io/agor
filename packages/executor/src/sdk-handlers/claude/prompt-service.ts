/**
 * Claude Prompt Service
 *
 * Handles live execution of prompts against Claude sessions using Claude Agent SDK.
 * Automatically loads CLAUDE.md and uses preset system prompts matching Claude Code CLI.
 */

import {
  projectClaudeResultResponse,
  projectContextUsageSnapshot,
  SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE,
} from '@agor/core';
import { shortId } from '@agor/core/db';
import type { PermissionMode, SDKResultMessage } from '@agor/core/sdk';
import type { PromptOrigin, Task } from '@agor/core/types';
import type {
  BranchRepository,
  MCPOAuthAuthHeadersRepository,
  MCPServerRepository,
  MessagesRepository,
  SessionMCPServerRepository,
  SessionRepository,
  UsersRepository,
} from '../../db/feathers-repositories.js';
import {
  registerMCPRuntimeRefreshHandler,
  requestMCPRuntimeRefresh,
} from '../../mcp-runtime-refresh.js';
import type { PermissionService } from '../../permissions/permission-service.js';
import { reportSdkActivity, type SdkActivityCallback } from '../../sdk-watchdog.js';
import { markExecutorCleanupUnverified } from '../../termination-state.js';
import type { SessionID, TaskID } from '../../types.js';
import { MessageRole } from '../../types.js';
import type { MessagesService, SessionsPatchClient, TasksService } from '../base/index.js';
import {
  BACKGROUND_TASK_TIMEOUT_EVENT,
  ClaudeBackgroundTaskLifecycle,
  isTopLevelModelOutput,
  TERMINAL_TASK_STATUSES,
} from './background-task-lifecycle.js';
import { AWAIT_TIMEOUT, awaitWithTimeout } from './bounded-await.js';
import {
  ClaudeExecutionError,
  isClaudeAbortError,
  logClaudeFailure,
  sanitizeClaudeExecutionError,
} from './claude-error.js';
import { type ProcessedEvent, SDKMessageProcessor } from './message-processor.js';
import { type ClaudeResumeTarget, setupQuery } from './query-builder.js';
import { aggregateClaudeResults } from './result-aggregation.js';

export interface PromptResult {
  /** Assistant messages (can be multiple: tool invocation, then response) */
  messages: Array<{
    content: Array<{
      type: string;
      text?: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
    toolUses?: Array<{
      id: string;
      name: string;
      input: Record<string, unknown>;
    }>;
  }>;
  /** Number of input tokens */
  inputTokens: number;
  /** Number of output tokens */
  outputTokens: number;
}

/** Shown to the user and the model when a resume or fork falls back to a clean start. */
export const SAVED_CONVERSATION_NOT_FOUND_NOTICE =
  'The saved Claude Code conversation for this session could not be found, so this prompt started a new conversation without the earlier history.';

/**
 * Warning for a resume or fork whose transcript the CLI could not find. It names
 * the full SDK session id being given up and the cwd the CLI looked under, so an
 * operator can locate or restore the transcript if it was only unavailable.
 */
export function describeMissingTranscript(
  sessionId: SessionID,
  target: ClaudeResumeTarget | undefined
): string {
  const head = `[claude-code] saved conversation not found for session ${shortId(sessionId)}`;
  if (!target) return `${head}; starting a new conversation`;
  const source = target.forkedFromSessionId
    ? `fork source sdk_session_id=${target.sdkSessionId} (kept on parent session ${shortId(target.forkedFromSessionId)})`
    : `dropping sdk_session_id=${target.sdkSessionId}`;
  return `${head}; ${source}; cwd=${target.cwd}; starting a new conversation`;
}

export class ClaudePromptService {
  /** Enable token-level streaming from Claude Agent SDK */
  private static readonly ENABLE_TOKEN_STREAMING = true;

  /**
   * Upper bound on the terminal-result `getContextUsage()` control request.
   *
   * This is a fast local round-trip to the CLI subprocess (normally answered in
   * milliseconds). The SDK gives it no timeout of its own, so when a subprocess
   * fails to answer after the final `result` — while we are holding stdin open
   * for exactly this request — the await would otherwise never settle and the
   * Task would stay `running` forever. 15s is far beyond any healthy response
   * yet still bounds the hang; on timeout we settle the turn without a context
   * snapshot rather than wedge the query. */
  static readonly CONTEXT_USAGE_TIMEOUT_MS = 15_000;

  /**
   * Generous upper bound on how long the query is held open when the model turn
   * ended while a background task (SDK `system/task_started`) is STILL active —
   * i.e. the agent exited its turn with background work running.
   *
   * A background task keeps running in the SDK subprocess and emits a
   * `task_notification` when it settles, optionally waking a continuation turn.
   * We keep the query alive so that continuation can be captured and so a real
   * build/test/install cycle the agent left running has time to finish. There is
   * no way to poll whether the task is still alive, and the SDK watchdog is
   * *paused* for its lifetime, so this bound is the only backstop against holding
   * the Task `running` forever if a settlement never arrives (subprocess died,
   * signal dropped, or a genuinely never-ending process). It is deliberately
   * generous — most background workloads finish well inside it — and the timer
   * resets on every SDK message, so an active task that streams progress is
   * never cut off. On timeout we settle the turn (which tears down the
   * subprocess, stopping the background work) and surface a clear, identifiable
   * system message so the event is visible and can be tuned later. Single
   * constant on purpose; bump it if your workloads background longer work. */
  static readonly BACKGROUND_TASK_ACTIVE_TIMEOUT_MS = 15 * 60_000;

  /**
   * Short grace, applied once every background task has SETTLED, to fold in an
   * auto-continuation turn the SDK may emit after the last task completes.
   * Unlike the active-task bound, no work is running here — the tasks finished —
   * so if no continuation arrives we settle promptly and cleanly, with no
   * teardown notice. This closes the "task finished but no continuation `result`
   * followed" gap in seconds instead of minutes. It bounds only the wait for a
   * continuation to BEGIN: top-level model output, or a request/retry/compaction
   * system frame after all background tasks settle, starts an ordinary turn
   * read without this budget (a tool call in it may be silent for far longer
   * than the grace). */
  static readonly POST_RESULT_CONTINUATION_GRACE_MS = 20_000;

  /**
   * Bounded budget for finalizing the SDK query iterator during teardown.
   *
   * Driving the iterator manually (instead of `for await`) means we own the
   * cleanup that `for await` performed automatically on `break`: closing the SDK
   * generator so its transport/subprocess is torn down. `iterator.return()` can
   * queue behind a stuck `next()`, so it must be bounded to guarantee the turn
   * still settles even if the subprocess never answers. */
  static readonly QUERY_CLOSE_TIMEOUT_MS = 5_000;

  /** Serialize permission checks per session to prevent duplicate prompts for concurrent tool calls */
  private permissionLocks = new Map<SessionID, Promise<void>>();

  /** Logger used for failure reporting, defaults to console */
  public logger: {
    error: (...args: unknown[]) => void;
    warn?: (...args: unknown[]) => void;
    log?: (...args: unknown[]) => void;
  } = console;

  constructor(
    private messagesRepo: MessagesRepository,
    private sessionsRepo: SessionRepository,
    private apiKey?: string,
    private sessionMCPRepo?: SessionMCPServerRepository,
    private mcpServerRepo?: MCPServerRepository,
    private permissionService?: PermissionService,
    private tasksService?: TasksService,
    private sessionsService?: SessionsPatchClient, // FeathersJS Sessions service for WebSocket broadcasting
    private branchesRepo?: BranchRepository,
    private reposRepo?: import('../../db/feathers-repositories').RepoRepository,
    private messagesService?: MessagesService, // FeathersJS Messages service for creating permission requests
    private mcpEnabled?: boolean,
    private usersRepo?: UsersRepository,
    private mcpOAuthAuthHeadersRepo?: MCPOAuthAuthHeadersRepository
  ) {
    // No client initialization needed - Agent SDK is stateless
  }

  /**
   * Build help message for CLI-only commands that don't work through the SDK
   */
  private buildCLICommandHelpMessage(command: string): string {
    if (command === 'login') {
      return `**[Agor system message]**

\`/login\` is a CLI-only command that doesn't work in Agor.

To configure your Anthropic API key:

1. **System Settings → Agentic Tools → Claude Code**
2. **User Settings → Claude Code**
3. **For Claude Max Pro plan (OAuth):** You must start a \`claude\` CLI session while logged in as the Agor user

If you continue to see authentication errors, please contact your Agor administrator.`;
    }

    return `**[Agor system message]**

\`/${command}\` is a CLI-only command that only works in the standalone Claude Code terminal, not through Agor's SDK integration.`;
  }

  /**
   * Prompt a session using Claude Agent SDK (streaming version with text chunking)
   *
   * Yields both complete assistant messages AND text chunks as they're generated.
   * This enables real-time typewriter effect in the UI.
   *
   * @param sessionId - Session to prompt
   * @param prompt - User prompt
   * @param taskId - Optional task ID for permission tracking
   * @param permissionMode - Optional permission mode for SDK
   * @param chunkCallback - Optional callback for text chunks (3-10 words)
   * @param abortController - Optional AbortController for cancellation support (passed to SDK)
   * @returns Async generator yielding assistant messages with SDK session ID
   */
  async *promptSessionStreaming(
    sessionId: SessionID,
    prompt: string,
    taskId?: TaskID,
    permissionMode?: PermissionMode,
    _chunkCallback?: (messageId: string, chunk: string) => void,
    abortController?: AbortController,
    onActivity?: SdkActivityCallback,
    promptOrigin?: PromptOrigin
  ): AsyncGenerator<ProcessedEvent> {
    const options = {
      taskId,
      permissionMode,
      abortController,
      onActivity,
      promptOrigin,
      enableTokenStreaming: ClaudePromptService.ENABLE_TOKEN_STREAMING,
    };
    let transcriptMissing = false;
    let resumeTarget: ClaudeResumeTarget | undefined;
    for await (const event of this.promptSessionEvents(sessionId, prompt, {
      ...options,
      resume: true,
      onResumeTarget: (target) => {
        resumeTarget = target;
      },
    })) {
      // The CLI refused to resume (or fork from) a conversation whose transcript
      // is gone. Retrying the same resume can never succeed, so start clean once.
      if (event.type === 'result' && event.failure?.category === 'session_not_found') {
        transcriptMissing = true;
        continue;
      }
      yield event;
    }
    if (!transcriptMissing) return;
    // Stop can land during any await before the restart (including while the
    // consumer persists the notice), so check right before each step.
    const stopped = () => abortController?.signal.aborted === true;
    if (stopped()) {
      yield { type: 'stopped' };
      return;
    }

    console.warn(describeMissingTranscript(sessionId, resumeTarget));
    // Drop the dead id so this and later prompts start from the new conversation.
    await this.sessionsRepo?.update(sessionId, { sdk_session_id: null });
    if (stopped()) {
      yield { type: 'stopped' };
      return;
    }
    yield {
      type: 'complete',
      role: MessageRole.SYSTEM,
      content: [{ type: 'text', text: SAVED_CONVERSATION_NOT_FOUND_NOTICE }],
      toolUses: undefined,
      parent_tool_use_id: null,
    };
    if (stopped()) {
      yield { type: 'stopped' };
      return;
    }
    yield* this.promptSessionEvents(
      sessionId,
      `[Agor notice: ${SAVED_CONVERSATION_NOT_FOUND_NOTICE}]\n\n${prompt}`,
      { ...options, resume: false }
    );
  }

  private async *promptSessionEvents(
    sessionId: SessionID,
    prompt: string,
    options: {
      taskId?: TaskID;
      permissionMode?: PermissionMode;
      abortController?: AbortController;
      onActivity?: SdkActivityCallback;
      promptOrigin?: PromptOrigin;
      resume: boolean;
      enableTokenStreaming: boolean;
      onResumeTarget?: (target: ClaudeResumeTarget | undefined) => void;
    }
  ): AsyncGenerator<ProcessedEvent> {
    const { taskId, permissionMode, abortController, onActivity, promptOrigin } = options;
    // Intercept slash commands that don't work via the Claude Agent SDK.
    // Commands like /compact and /cost are handled natively by the SDK and pass through.
    // Commands like /clear, /help, /usage are CLI-only and return "Unknown skill" errors
    // from the SDK, so we intercept them with helpful messages instead.
    const trimmedPrompt = prompt.trim();
    const agorCommandMatch = trimmedPrompt.match(/^\/(\w+)(?:\s|$)/);
    if (agorCommandMatch) {
      const command = agorCommandMatch[1];
      const agorInterceptedCommands = ['login', 'clear', 'help', 'usage'];

      if (agorInterceptedCommands.includes(command)) {
        const helpMessage = this.buildCLICommandHelpMessage(command);

        // Yield synthetic complete message
        yield {
          type: 'complete',
          role: MessageRole.ASSISTANT,
          content: [{ type: 'text', text: helpMessage }],
          toolUses: undefined,
          parent_tool_use_id: null,
          agentSessionId: undefined,
          resolvedModel: undefined,
        };

        // Yield result with zero usage
        yield {
          type: 'result',
          raw_sdk_message: {
            type: 'result',
            subtype: 'success',
            duration_ms: 0,
            duration_api_ms: 0,
            is_error: false,
            num_turns: 0,
            result: '',
            stop_reason: null,
            total_cost_usd: 0,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            } as SDKResultMessage['usage'],
            modelUsage: {},
            permission_denials: [],
            uuid: '00000000-0000-0000-0000-000000000000',
            session_id: '00000000-0000-0000-0000-000000000000',
          },
          agentSessionId: undefined,
        };

        // Yield end
        yield { type: 'end', reason: 'result' };
        return;
      }
    }

    let setupResult: Awaited<ReturnType<typeof setupQuery>>;
    try {
      setupResult = await this.createQuery(sessionId, prompt, {
        taskId,
        permissionMode,
        resume: options.resume,
        abortController,
        promptOrigin,
      });
    } catch (error) {
      if (isClaudeAbortError(error)) {
        yield { type: 'stopped' };
        return;
      }
      // setupQuery normalizes only its SDK call; local setup/RPC errors retain
      // their identity and are never reinterpreted as provider authentication.
      logClaudeFailure('[claude.query] setup_failed', error, { sessionId, taskId }, this.logger);
      throw error;
    }

    const { query: result, getStderrMetadata, refreshMcp } = setupResult;
    options.onResumeTarget?.(setupResult.resumeTarget);

    let processor: SDKMessageProcessor | undefined;
    const backgroundTasks = new ClaudeBackgroundTaskLifecycle();
    const sdkResults: SDKResultMessage[] = [];
    const clearBackgroundTaskActivity = () => {
      const activeTaskCount = backgroundTasks.clearActiveTasks();
      for (let index = 0; index < activeTaskCount; index++) {
        onActivity?.('progress', 'background_task.complete');
      }
    };
    const unregisterMcpRefresh =
      taskId && refreshMcp ? registerMCPRuntimeRefreshHandler(taskId, refreshMcp) : undefined;
    if (taskId && refreshMcp && this.tasksService) {
      const durableTask = (await this.tasksService.get(taskId).catch(() => null)) as Task | null;
      const recovery = durableTask?.metadata?.mcp_recovery;
      if (
        recovery?.status === 'refresh_requested' &&
        recovery.provider.transport_reload &&
        recovery.request_id &&
        recovery.refresh_deadline_at &&
        new Date(recovery.refresh_deadline_at).getTime() > Date.now()
      ) {
        void requestMCPRuntimeRefresh(taskId, {
          requestId: recovery.request_id,
          reason: 'authority_changed',
          expectedGeneration: recovery.generation,
        }).catch(() => {
          console.warn(`[executor.mcp] event=durable_refresh_failed task_id=${shortId(taskId)}`);
        });
      }
    }

    // With AbortController passed to SDK, cancellation is handled natively.
    // When abortController.abort() is called, SDK throws AbortError which we catch below.

    // Drive the query iterator manually (instead of `for await`) so the
    // post-`result` wait for a background-task continuation can be bounded. While
    // the query is held open past the model turn's `result`, each `next()` is
    // raced against a budget: a generous BACKGROUND_TASK_ACTIVE_TIMEOUT_MS while
    // a task is still running, or a short POST_RESULT_CONTINUATION_GRACE_MS once
    // every task has settled. This settles the Task rather than wedging it in
    // `running` forever. Because we own the iteration, we also own the iterator
    // finalization `for await` did on break (see the `finally` below).
    const iterator = result[Symbol.asyncIterator]();
    let awaitingPostResultContinuation = false;
    let orphanedTaskNoticeSeen = false;
    let heldZeroTurnResult: SDKResultMessage | undefined;
    // Once the held query starts a real continuation turn (top-level model
    // output after the held `result`), that turn is an ordinary model turn: it
    // ends with its own `result`, and its tool calls may legitimately stay silent
    // for minutes (a long render, a slow build). The post-result budget exists
    // only to stop waiting for a continuation that never comes, so it must stop
    // racing reads as soon as one has demonstrably begun — otherwise a silent
    // tool inside the continuation is interrupted mid-call after the grace.
    let continuationTurnStarted = false;
    const readNext = async () => {
      try {
        return await iterator.next();
      } catch (error) {
        throw sanitizeClaudeExecutionError(error);
      }
    };
    try {
      const session = await this.sessionsRepo?.findById(sessionId);
      const existingSdkSessionId = session?.sdk_session_id;
      processor = new SDKMessageProcessor({
        sessionId,
        existingSdkSessionId,
        enableTokenStreaming: options.enableTokenStreaming,
      });
      while (true) {
        let iteration: Awaited<ReturnType<typeof iterator.next>> | typeof AWAIT_TIMEOUT;
        if (awaitingPostResultContinuation && !continuationTurnStarted) {
          // Tasks still active → give real background work time to finish; all
          // settled → only a short grace for an auto-continuation turn.
          const budget =
            backgroundTasks.activeTaskCount > 0
              ? ClaudePromptService.BACKGROUND_TASK_ACTIVE_TIMEOUT_MS
              : ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS;
          iteration = await awaitWithTimeout(readNext(), budget);
        } else if (heldZeroTurnResult) {
          iteration = await awaitWithTimeout(
            readNext(),
            ClaudePromptService.POST_RESULT_CONTINUATION_GRACE_MS
          );
        } else {
          iteration = await readNext();
        }

        if (heldZeroTurnResult && (iteration === AWAIT_TIMEOUT || iteration.done)) {
          // Our prompt's turn never started after the held zero-turn result:
          // settle on it through the normal path (zero-turn failure) rather
          // than holding the Task running with input held.
          iteration = { done: false, value: heldZeroTurnResult };
          heldZeroTurnResult = undefined;
          orphanedTaskNoticeSeen = false;
        }

        if (iteration === AWAIT_TIMEOUT) {
          // The model turn's `result` was already captured; the query then went
          // silent past its budget. Settle the turn as the successful completion
          // it already is instead of holding the Task `running` forever, and
          // rebalance the watchdog paused for the background-task lifetime.
          const abandonedTaskCount = backgroundTasks.activeTaskCount;
          if (abandonedTaskCount > 0) {
            // The agent exited its turn with background work still running and it
            // never reported completion within the generous budget. Settling
            // here tears down the subprocess (stopping that work), so surface a
            // clear, identifiable notice into the conversation — visible to the
            // user and the agent, and queryable via its `sdkSubtype` for tuning.
            const timeoutMs = ClaudePromptService.BACKGROUND_TASK_ACTIVE_TIMEOUT_MS;
            const minutes = Math.round(timeoutMs / 60_000);
            // Stable, greppable operational event for the rare timeout — one line
            // with a fixed event name + bounded key=value fields (no per-turn
            // chatter; the normal held/settled paths log at most once each).
            console.warn(
              `[executor:warn] event=${BACKGROUND_TASK_TIMEOUT_EVENT} tasks=${abandonedTaskCount} timeout_ms=${timeoutMs} — agent ended its turn with background work still running; none reported completion in time, so the turn was settled and the background work was stopped`
            );
            yield {
              type: 'sdk_event',
              sdkType: 'agor',
              sdkSubtype: BACKGROUND_TASK_TIMEOUT_EVENT,
              summary: `The agent ended its turn with ${abandonedTaskCount} background task(s) still running. Agor waited ${minutes} minutes for them to report completion; they did not, so the turn was settled and the background work was stopped.`,
              rawMessage: {
                abandonedBackgroundTasks: abandonedTaskCount,
                timeoutMs,
              },
            } as ProcessedEvent;
          } else {
            // Every task settled, but the SDK emitted no auto-continuation
            // result. The work finished; settle cleanly with no teardown notice.
            console.log(
              '🏁 Background tasks all settled with no continuation result; settling the turn'
            );
          }
          clearBackgroundTaskActivity();
          try {
            // Best-effort cancellation of any still-running subprocess work so
            // the held `next()` can resolve and the iterator can finalize.
            // Swallow both sync throws and async rejection (and tolerate a mock
            // that returns void) so teardown never surfaces as a turn failure.
            result.interrupt?.()?.catch(() => {});
          } catch {
            // ignore — interrupt is advisory here
          }
          result.releaseInput();
          // If continuation results were collected before the wait went silent,
          // re-emit their aggregate so the terminal patch keeps cumulative
          // usage/cost. A single result was already yielded raw and is its own
          // aggregate, so only the multi-result case needs this.
          if (sdkResults.length > 1) {
            yield {
              type: 'result',
              raw_sdk_message: aggregateClaudeResults(sdkResults),
              agentSessionId: processor.getState().capturedAgentSessionId,
            } as ProcessedEvent;
          }
          break;
        }

        if (iteration.done) {
          // Generator closed on its own (e.g. subprocess exited). Release the
          // held input so nothing downstream waits on stdin, then settle.
          result.releaseInput();
          if (abortController?.signal.aborted) {
            yield { type: 'stopped' } as ProcessedEvent;
          } else if (sdkResults.length === 0) {
            const state = processor.getState();
            console.warn(
              `[claude-code] stream_closed_without_result messages=${state.messageCount} assistants=${state.assistantMessageCount} pending_tools=${state.toolNamesByUseId.size} text_deltas=${state.hasTextDeltas}`
            );
          }
          break;
        }

        const msg = iteration.value;
        // The post-result budget only bounds the wait for a continuation to
        // begin. Once the top-level model resumes, a foreground tool may run
        // silently for longer than that grace. Leave normal turn supervision
        // in charge until another held result re-arms this wait.
        // Only an explicit null parent identifies top-level output on the wire:
        // nested or missing parent IDs are not proof that the turn resumed.
        if (
          awaitingPostResultContinuation &&
          (msg.type === 'assistant' || msg.type === 'stream_event') &&
          msg.parent_tool_use_id === null
        ) {
          awaitingPostResultContinuation = false;
        }
        reportSdkActivity(onActivity, 'claude-code', msg.type);
        // On resume the CLI reports background tasks orphaned by the previous
        // process (e.g. a shell stopped by Agor's background-task timeout) as a
        // terminal task notification, then emits a zero-turn `result` for each
        // transcript-only notice BEFORE starting our prompt's turn. Nothing of
        // ours can have started a task before the first assistant message, so
        // such a notification there is an orphan notice. Hold each following
        // zero-turn result until our turn visibly starts (model output, an API
        // request/retry, compaction) or another result arrives; housekeeping
        // like `init` keeps the hold. A stream that goes quiet or closes while
        // held settles on the held result as the zero-turn failure (see above).
        const isTurnStartSystemFrame =
          msg.type === 'system' &&
          (msg.subtype === 'api_retry' || (msg.subtype === 'status' && msg.status !== null));
        if (
          msg.type === 'assistant' ||
          msg.type === 'stream_event' ||
          msg.type === 'result' ||
          isTurnStartSystemFrame
        ) {
          heldZeroTurnResult = undefined;
        }
        if (processor.getState().assistantMessageCount === 0) {
          if (
            msg.type === 'system' &&
            msg.subtype === 'task_notification' &&
            TERMINAL_TASK_STATUSES.has(msg.status)
          ) {
            orphanedTaskNoticeSeen = true;
          } else if (
            orphanedTaskNoticeSeen &&
            msg.type === 'result' &&
            msg.subtype === 'success' &&
            msg.is_error !== true &&
            msg.num_turns === 0
          ) {
            heldZeroTurnResult = msg;
            console.log('⏭️  Holding zero-turn result for orphaned background task notice');
            continue;
          }
        }
        if (
          awaitingPostResultContinuation &&
          !continuationTurnStarted &&
          (isTopLevelModelOutput(msg) ||
            // System frames have no parent_tool_use_id. Only trust them once
            // background work has drained, otherwise they may be a subagent's
            // request/retry/compaction rather than the parent's continuation.
            (backgroundTasks.activeTaskCount === 0 && isTurnStartSystemFrame))
        ) {
          continuationTurnStarted = true;
          console.log(
            `▶️ [claude-code] continuation turn started after a held result for session ${shortId(sessionId)}; reading it without the post-result budget`
          );
        }
        const lifecycleTransition = backgroundTasks.observe(msg);
        const { resultDisposition } = lifecycleTransition;
        if (
          msg.type === 'result' &&
          (msg.subtype !== 'success' || msg.is_error === true) &&
          backgroundTasks.activeTaskCount > 0
        ) {
          clearBackgroundTaskActivity();
        }
        for (let index = 0; index < (lifecycleTransition.tasksStarted ?? 0); index++) {
          // Keep the SDK watchdog paused for the documented lifetime of the
          // background task, not merely the Agent/Workflow launch tool call.
          onActivity?.('progress', 'background_task.start');
        }
        for (let index = 0; index < (lifecycleTransition.tasksSettled ?? 0); index++) {
          onActivity?.('progress', 'background_task.complete');
        }
        // Process message through processor
        const events = await processor.process(msg);

        let ended = false;
        // Handle each event from processor
        for (const event of events) {
          if (event.type === 'tool_start') onActivity?.('progress', 'tool.start');
          if (event.type === 'tool_complete') onActivity?.('progress', 'tool.complete');
          // Handle session ID capture (only set if not already set — sdk_session_id is immutable)
          if (event.type === 'session_id_captured') {
            if (this.sessionsRepo && !existingSdkSessionId) {
              await this.sessionsRepo.update(sessionId, {
                sdk_session_id: event.agentSessionId,
              });
              console.log(`💾 Stored Agent SDK session_id in database`);
            } else if (existingSdkSessionId && existingSdkSessionId !== event.agentSessionId) {
              console.warn(
                `[executor:warn] SDK returned new session_id ${shortId(event.agentSessionId)} but session already has ${shortId(existingSdkSessionId)} — keeping original`
              );
            }
            continue; // Don't yield this event upstream
          }

          // On result event, call getContextUsage() then release the held input
          // stream so the SDK can close stdin.  The input iterable is kept alive
          // (via a pending Promise) specifically so this control request can use
          // stdin.  We must release it afterward regardless of success/failure.
          if (event.type === 'result') {
            sdkResults.push(event.raw_sdk_message);
            const safeResult = projectClaudeResultResponse(event.raw_sdk_message);
            const state = processor.getState();
            if (event.failure || !safeResult || state.assistantMessageCount === 0) {
              const stderr = getStderrMetadata();
              // One bounded event for the diagnosis plus stream-shape evidence.
              // Keep the zero-assistant breadcrumb even for apparent success.
              logClaudeFailure(
                `[claude.query] result_failed subtype=${safeResult?.subtype ?? 'unknown'} ` +
                  `stderr_bytes=${stderr.byteLength} assistants=${state.assistantMessageCount} text_deltas=${state.hasTextDeltas}`,
                event.failure ??
                  new ClaudeExecutionError('unknown', SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE),
                {
                  messageCount: state.messageCount,
                  hasStderr: stderr.hasStderr,
                  sessionId,
                  taskId,
                },
                this.logger
              );
            }
            if (resultDisposition === 'await-background-tasks') {
              // Bound the wait: from here every `next()` is raced against the
              // idle timeout so a continuation that never arrives cannot wedge
              // the query open indefinitely.
              awaitingPostResultContinuation = true;
              continuationTurnStarted = false;
              console.log(
                `⏳ Parent turn ended with ${backgroundTasks.activeTaskCount} background task(s) still active; keeping SDK query alive`
              );
            } else {
              awaitingPostResultContinuation = false;
              continuationTurnStarted = false;
              event.raw_sdk_message = aggregateClaudeResults(sdkResults);
              try {
                // Bounded: a subprocess that never answers this control request
                // must not wedge the query generator open (Task stuck running).
                const contextUsage = await awaitWithTimeout(
                  result.getContextUsage(),
                  ClaudePromptService.CONTEXT_USAGE_TIMEOUT_MS
                );
                if (contextUsage === AWAIT_TIMEOUT) {
                  console.warn(
                    `[executor:warn] getContextUsage() did not respond within ${ClaudePromptService.CONTEXT_USAGE_TIMEOUT_MS}ms; settling turn without a context snapshot`
                  );
                } else {
                  const snapshot = projectContextUsageSnapshot(contextUsage);
                  if (snapshot) {
                    yield { type: 'context_usage', contextUsage: snapshot } as ProcessedEvent;
                  } else {
                    console.warn(
                      '[executor:warn] getContextUsage() returned an invalid context snapshot; settling turn without it'
                    );
                  }
                }
              } catch (error) {
                logClaudeFailure(
                  '[claude.query] context_usage_unavailable',
                  sanitizeClaudeExecutionError(error),
                  { sessionId, taskId },
                  { error: (...args) => console.warn(...args) }
                );
              } finally {
                // Release the held input iterable so the SDK can close stdin
                result.releaseInput();
              }
            }
          }

          // Handle end event
          if (event.type === 'end') {
            if (resultDisposition === 'await-background-tasks') {
              continue;
            }
            console.log(`🏁 Conversation ended: ${event.reason}`);
            ended = true;
            break; // Stop processing this batch of events
          }

          // Yield all events including result (for token usage capture)
          yield event;
        }

        // A terminal `end` (outside the background-task hold) closes the query.
        if (ended) {
          break;
        }
      }
    } catch (error) {
      // Ensure stdin is released on any error so the subprocess can exit cleanly
      clearBackgroundTaskActivity();
      result.releaseInput();

      const state = processor?.getState();

      // Check if this is an AbortError from AbortController.abort()
      // This is EXPECTED during stop - the SDK throws AbortError when cancelled
      if (isClaudeAbortError(error)) {
        console.log(
          `[executor:stop] Query aborted for session ${shortId(sessionId)} - this is expected`
        );
        // Yield stopped event to signal execution was halted
        yield { type: 'stopped' } as ProcessedEvent;
        // Don't throw - this is a clean stop, not an error
        return;
      }

      // stderr and SDK exceptions can contain MCP URLs, headers, or reflected
      // provider payloads. Retain only presence + closed failure metadata.
      const stderr = getStderrMetadata();
      logClaudeFailure(
        '[executor:error] SDK iteration failed:',
        error,
        {
          messageCount: state?.messageCount,
          hasStderr: stderr.hasStderr,
          sessionId,
          taskId,
        },
        this.logger
      );
      throw error;
    } finally {
      unregisterMcpRefresh?.();
      // Manual iteration means we own the finalization `for await` did on break:
      // close the SDK Query so its transport/subprocess is torn down and no stray
      // query is left alive to race the next resume. Finalize the Query OBJECT
      // (`result.return()`), NOT `iterator.return()`: the Query's own `return()`
      // runs `cleanup()` first — closing the transport/stdin — which is what
      // resolves an outstanding held read, whereas the inner iterator's
      // `return()` is serialized behind that same stuck read and would never run.
      // Bounded because `cleanup()` awaits the subprocess exit.
      try {
        const closing = result.return?.();
        if (
          !closing ||
          (await awaitWithTimeout(closing, ClaudePromptService.QUERY_CLOSE_TIMEOUT_MS)) ===
            AWAIT_TIMEOUT
        ) {
          if (abortController) markExecutorCleanupUnverified(abortController);
        }
      } catch {
        // Preserve the turn output, but never let Stop/TERM mistake this
        // best-effort return for affirmative subprocess containment.
        if (abortController) markExecutorCleanupUnverified(abortController);
      }
    }
  }

  /**
   * Prompt a session using Claude Agent SDK (non-streaming version)
   *
   * The Agent SDK automatically:
   * - Loads CLAUDE.md from the working directory
   * - Uses Claude Code preset system prompt
   * - Handles streaming via async generators
   *
   * @param sessionId - Session to prompt
   * @param prompt - User prompt
   * @returns Complete assistant response with metadata
   */
  async promptSession(sessionId: SessionID, prompt: string): Promise<PromptResult> {
    const messages: PromptResult['messages'] = [];
    let inputTokens = 0;
    let outputTokens = 0;
    let failure: Error | undefined;
    for await (const event of this.promptSessionEvents(sessionId, prompt, {
      resume: false,
      enableTokenStreaming: false,
    })) {
      if (event.type === 'complete' && event.role === MessageRole.ASSISTANT) {
        messages.push({ content: event.content, toolUses: event.toolUses });
      }
      if (event.type === 'result') {
        const result = projectClaudeResultResponse(event.raw_sdk_message);
        inputTokens = result?.usage?.input_tokens ?? 0;
        outputTokens = result?.usage?.output_tokens ?? 0;
        failure = event.failure;
      }
    }
    // This legacy convenience API has no hadError result field. Throw only
    // after consuming the event pipeline so stdin and subprocess cleanup finish.
    if (failure) throw failure;
    return { messages, inputTokens, outputTokens };
  }

  /**
   * Stop currently executing task
   *
   * @deprecated This method is no longer needed - cancellation is now handled via AbortController
   * passed directly to the SDK. The executor's abortController.abort() triggers SDK's AbortError.
   *
   * Kept for API compatibility but returns success immediately (actual stop happens via AbortController).
   *
   * @param sessionId - Session identifier
   * @returns Success status (always true since actual stop is via AbortController)
   */
  async stopTask(sessionId: SessionID): Promise<{ success: boolean; reason?: string }> {
    console.log(
      `[executor:stop] [Deprecated] stopTask called for session ${shortId(sessionId)} - actual stop handled by AbortController`
    );
    // Cancellation is now handled by AbortController passed to SDK
    // This method is kept for API compatibility
    return { success: true };
  }

  /**
   * Builds and invokes setupQuery with all repository dependencies from this service instance,
   * without reclassifying local failures as Claude provider errors.
   */
  private async createQuery(
    sessionId: SessionID,
    prompt: string,
    options: Parameters<typeof setupQuery>[3]
  ): Promise<Awaited<ReturnType<typeof setupQuery>>> {
    return setupQuery(
      sessionId,
      prompt,
      {
        sessionsRepo: this.sessionsRepo,
        reposRepo: this.reposRepo,
        messagesRepo: this.messagesRepo,
        apiKey: this.apiKey,
        sessionMCPRepo: this.sessionMCPRepo,
        mcpServerRepo: this.mcpServerRepo,
        permissionService: this.permissionService,
        tasksService: this.tasksService,
        mcpEnabled: this.mcpEnabled,
        sessionsService: this.sessionsService,
        messagesService: this.messagesService,
        branchesRepo: this.branchesRepo,
        usersRepo: this.usersRepo,
        mcpOAuthAuthHeadersRepo: this.mcpOAuthAuthHeadersRepo,
        permissionLocks: this.permissionLocks,
      },
      options
    );
  }
}
