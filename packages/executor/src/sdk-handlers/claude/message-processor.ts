/**
 * SDK Message Processor
 *
 * Processes Claude Agent SDK messages and converts them into structured events
 * for consumption by ClaudePromptService and downstream persistence layers.
 *
 * Responsibilities:
 * - Handle all SDK message types with dedicated handlers
 * - Track conversation state (session ID, message counts, activity)
 * - Emit streaming events for real-time UI updates
 * - Yield structured events for database persistence
 */

import {
  projectClaudePermissionDenialMetadata,
  projectClaudePermissionDenialReason,
  projectClaudeResultResponse,
  SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE,
} from '@agor/core';
import {
  SUPPRESSED_CLAUDE_STATUSES,
  shouldSuppressClaudeSystemEvent,
} from '@agor/core/client/claude-system-suppression';
import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKSystemMessage,
  SDKUserMessage,
  SDKUserMessageReplay,
} from '@agor/core/sdk';
import type { ContextUsageSnapshot, SessionID } from '@agor/core/types';
import { MessageRole } from '@agor/core/types';
import {
  type ClaudeExecutionError,
  classifyClaudeResultFailure,
  claudeProviderError,
} from './claude-error.js';
import { CLAUDE_CODE_TODO_TOOLS } from './constants.js';

const CLAUDE_CODE_TODO_TOOL_NAMES = new Set<string>(CLAUDE_CODE_TODO_TOOLS);

/**
 * Content block interface for SDK messages
 */
interface ContentBlock {
  type: string;
  text?: string;
  is_error?: boolean;
  content?: unknown;
  tool_use_id?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_result?: unknown;
  [key: string]: unknown;
}

/**
 * Format a human-readable summary for a permission-denied event.
 */
export function formatPermissionDeniedSummary(toolName?: string, reason?: string): string {
  const target = toolName ? `Permission denied: ${toolName}` : 'Permission denied for tool';
  return reason ? `${target} — ${reason}` : target;
}

/**
 * Events yielded by the processor for upstream consumption
 */
export type ProcessedEvent =
  | {
      type: 'partial';
      textChunk: string;
      agentSessionId?: string;
      resolvedModel?: string;
    }
  | {
      type: 'thinking_partial';
      thinkingChunk: string;
      agentSessionId?: string;
    }
  | {
      type: 'thinking_complete';
      agentSessionId?: string;
    }
  | {
      type: 'complete';
      role: MessageRole.ASSISTANT | MessageRole.USER | MessageRole.SYSTEM;
      content: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
        tool_use_id?: string;
        content?: unknown;
        tool_use_result?: unknown;
        is_error?: boolean;
        signature?: string; // For thinking blocks
        status?: string; // For system_status blocks
      }>;
      toolUses?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
      parent_tool_use_id?: string | null;
      agentSessionId?: string;
      resolvedModel?: string;
      /** Set on the fixed, synthesized message emitted for a zero-turn success
       * (no real assistant turns). Raw provider result prose is never copied. */
      isSynthesizedResult?: boolean;
    }
  | {
      type: 'tool_start';
      toolName: string;
      toolUseId: string;
      agentSessionId?: string;
    }
  | {
      type: 'tool_complete';
      toolUseId: string;
      agentSessionId?: string;
    }
  | {
      type: 'message_start';
      agentSessionId?: string;
    }
  | {
      type: 'message_complete';
      agentSessionId?: string;
    }
  | {
      type: 'session_id_captured';
      agentSessionId: string;
    }
  | {
      type: 'result';
      /** Internal-only safe diagnosis; never a credential-recovery instruction. */
      failure?: ClaudeExecutionError;
      /** Internal-only SDK value used for accounting before the executor applies
       * the closed persistence projection. Never persist or publish directly. */
      raw_sdk_message: SDKResultMessage;
      agentSessionId?: string;
    }
  | {
      type: 'system_complete';
      systemType: string;
      agentSessionId?: string;
      metadata?: {
        trigger?: 'manual' | 'auto';
        pre_tokens?: number;
      };
    }
  | {
      type: 'slash_commands_discovered';
      slashCommands: string[];
      skills: string[];
      agentSessionId?: string;
    }
  | {
      type: 'rate_limit';
      status: 'allowed' | 'allowed_warning' | 'rejected';
      resetsAt?: number;
      rateLimitType?: string;
      overageStatus?: string;
      isUsingOverage?: boolean;
      agentSessionId?: string;
    }
  | {
      type: 'permission_denied';
      toolName?: string;
      toolUseId?: string;
      agentId?: string;
      message?: string;
      decisionReason?: string;
      decisionReasonType?: string;
      summary: string;
      agentSessionId?: string;
    }
  | {
      type: 'sdk_event';
      sdkType: string;
      sdkSubtype?: string;
      summary: string;
      rawMessage: Record<string, unknown>;
      agentSessionId?: string;
    }
  | {
      type: 'context_usage';
      /** Closed canonical projection of SDK getContextUsage(). */
      contextUsage: ContextUsageSnapshot;
    }
  | {
      type: 'stopped';
    }
  | {
      type: 'end';
      reason: 'result' | 'stop_requested' | 'timeout';
    };

/**
 * Processor options
 */
export interface ProcessorOptions {
  sessionId: SessionID;
  existingSdkSessionId?: string;
  enableTokenStreaming?: boolean;
  /**
   * Minimum chunk size in characters before emitting to prevent tiny/out-of-order chunks
   * @default 20
   */
  minChunkSize?: number;
}

/**
 * Streaming chunk configuration
 */
const DEFAULT_MIN_CHUNK_SIZE = 20; // Accumulate at least 20 chars before emitting

/**
 * Processor state
 */
interface ProcessorState {
  sessionId: SessionID;
  existingSdkSessionId?: string;
  capturedAgentSessionId?: string;
  messageCount: number;
  assistantMessageCount: number;
  hasTextDeltas: boolean;
  lastAssistantMessageTime: number;
  resolvedModel?: string;
  enableTokenStreaming: boolean;
  minChunkSize: number;
  // Track current content blocks for streaming lifecycle events
  contentBlockStack: Array<{
    index: number;
    type: 'text' | 'thinking';
  }>;
  // Text chunk accumulation buffer
  textChunkBuffer: string;
  textChunkBufferSize: number;
  // Available slash commands and skills (captured from init message)
  slashCommands: string[];
  skills: string[];
  /** Built-in tool names keyed by call ID until the matching result arrives. */
  toolNamesByUseId: Map<string, string>;
  /** Latest closed SDK assistant-message error class, for result diagnosis. */
  assistantError?: ReturnType<typeof claudeProviderError>;
}

/**
 * SDK Message Processor
 *
 * Stateful processor that handles SDK messages and emits structured events.
 * Create one instance per query/conversation.
 */
export class SDKMessageProcessor {
  private state: ProcessorState;

  constructor(options: ProcessorOptions) {
    this.state = {
      sessionId: options.sessionId,
      existingSdkSessionId: options.existingSdkSessionId,
      capturedAgentSessionId: undefined,
      messageCount: 0,
      assistantMessageCount: 0,
      hasTextDeltas: false,
      lastAssistantMessageTime: Date.now(),
      enableTokenStreaming: options.enableTokenStreaming ?? true,
      minChunkSize: options.minChunkSize ?? DEFAULT_MIN_CHUNK_SIZE,
      contentBlockStack: [],
      textChunkBuffer: '',
      textChunkBufferSize: 0,
      slashCommands: [],
      skills: [],
      toolNamesByUseId: new Map(),
    };
  }

  /**
   * Process an SDK message and return 0 or more events
   *
   * @param msg - SDK message to process
   * @returns Array of events to yield upstream
   */
  async process(msg: SDKMessage): Promise<ProcessedEvent[]> {
    this.state.messageCount++;

    // Capture session ID from first message that has it. An error result that
    // arrives before any other message is a start that never created a session
    // (e.g. `--resume` of a missing transcript; with `--fork-session` its id is
    // a fresh one the CLI never wrote). Storing it would make every later
    // prompt resume a conversation that does not exist.
    const failedStart = msg.type === 'result' && msg.is_error === true;
    if (
      !this.state.capturedAgentSessionId &&
      !failedStart &&
      'session_id' in msg &&
      msg.session_id
    ) {
      const events = this.captureSessionId(msg.session_id);
      // Continue processing the message after capturing session ID
      const messageEvents = await this.routeMessage(msg);
      return [...events, ...messageEvents];
    }

    return this.routeMessage(msg);
  }

  /**
   * Get current processor state (for debugging/monitoring)
   */
  getState(): Readonly<ProcessorState> {
    return { ...this.state };
  }

  /**
   * Route message to appropriate handler based on type
   */
  private async routeMessage(msg: SDKMessage): Promise<ProcessedEvent[]> {
    switch (msg.type) {
      case 'assistant':
        return this.handleAssistant(msg as SDKAssistantMessage);
      case 'user':
        return this.handleUser(msg as SDKUserMessage | SDKUserMessageReplay);
      case 'stream_event':
        return this.handleStreamEvent(msg as SDKPartialAssistantMessage);
      case 'result':
        return this.handleResult(msg as SDKResultMessage);
      case 'system':
        return this.handleSystem(msg as Extract<SDKMessage, { type: 'system' }>);
      case 'rate_limit_event':
        return this.handleRateLimitEvent(
          msg as { type: string; rate_limit_info?: Record<string, unknown> }
        );
      default:
        return this.handleUnknown(msg);
    }
  }

  /**
   * Capture SDK session ID for conversation continuity
   */
  private captureSessionId(sessionId: string): ProcessedEvent[] {
    // Only capture if it's different from existing
    if (sessionId === this.state.existingSdkSessionId) {
      return []; // No event needed - already stored
    }

    this.state.capturedAgentSessionId = sessionId;
    console.log(`🔑 New Agent SDK session_id`);

    return [
      {
        type: 'session_id_captured',
        agentSessionId: sessionId,
      },
    ];
  }

  /**
   * Handle assistant messages (complete responses)
   */
  private handleAssistant(msg: SDKAssistantMessage): ProcessedEvent[] {
    this.state.lastAssistantMessageTime = Date.now();
    this.state.assistantMessageCount++;
    // Unknown strings are ignored: only the SDK's closed classes are kept.
    // Latest assistant wins: a clean message clears an earlier error class.
    this.state.assistantError = claudeProviderError(msg.error);

    const contentBlocks = this.processContentBlocks(msg.message?.content as ContentBlock[]);
    const toolUses = this.extractToolUses(contentBlocks);
    for (const toolUse of toolUses) {
      this.state.toolNamesByUseId.set(toolUse.id, toolUse.name);
    }

    return [
      {
        type: 'complete',
        role: MessageRole.ASSISTANT,
        content: contentBlocks,
        toolUses: toolUses.length > 0 ? toolUses : undefined,
        parent_tool_use_id: msg.parent_tool_use_id || null,
        agentSessionId: this.state.capturedAgentSessionId,
        resolvedModel: this.state.resolvedModel,
      },
    ];
  }

  /**
   * Handle user messages (including tool results)
   */
  private handleUser(msg: SDKUserMessage | SDKUserMessageReplay): ProcessedEvent[] {
    // Check if this is a replay message (already processed)
    if ('isReplay' in msg && msg.isReplay) {
      return []; // Skip replays - already in our database
    }

    const content = msg.message?.content as ContentBlock[] | undefined;

    // Check what type of content this user message has
    const hasToolResult = Array.isArray(content) && content.some((b) => b.type === 'tool_result');
    const hasText = Array.isArray(content) && content.some((b) => b.type === 'text');

    if (hasToolResult) {
      // Tool result messages - save to database for conversation continuity
      const toolResults = content.filter((b) => b.type === 'tool_result');

      // The SDK exposes structured built-in-tool output (including the ID
      // assigned by TaskCreate) on SDKUserMessage.tool_use_result rather than
      // inside the Anthropic tool_result content block. Preserve it on the
      // single matching block so persistence/realtime consumers receive the
      // provider's correlation data. Do not guess when one SDK message contains
      // parallel results because the top-level value has no tool-use ID.
      const structuredResultBlock = toolResults.length === 1 ? toolResults[0] : undefined;
      const structuredResultToolName = structuredResultBlock?.tool_use_id
        ? this.state.toolNamesByUseId.get(structuredResultBlock.tool_use_id)
        : undefined;
      const topLevelToolUseResult =
        structuredResultToolName &&
        CLAUDE_CODE_TODO_TOOL_NAMES.has(structuredResultToolName) &&
        'tool_use_result' in msg
          ? (msg as SDKUserMessage).tool_use_result
          : undefined;
      const normalizedContent =
        topLevelToolUseResult !== undefined && toolResults.length === 1
          ? content.map((block) =>
              block === structuredResultBlock
                ? { ...block, tool_use_result: topLevelToolUseResult }
                : block
            )
          : content;

      for (const result of toolResults) {
        if (result.tool_use_id) this.state.toolNamesByUseId.delete(result.tool_use_id);
      }

      // A tool is complete when Claude reports its result, not when the
      // preceding tool-use content block finishes streaming.
      return [
        ...toolResults.flatMap((result) =>
          result.tool_use_id
            ? [
                {
                  type: 'tool_complete' as const,
                  toolUseId: result.tool_use_id,
                  agentSessionId: this.state.capturedAgentSessionId,
                },
              ]
            : []
        ),
        {
          type: 'complete',
          role: MessageRole.USER,
          content: normalizedContent, // Tool result content plus structured SDK output
          toolUses: undefined,
          parent_tool_use_id: msg.parent_tool_use_id || null,
          agentSessionId: this.state.capturedAgentSessionId,
          resolvedModel: this.state.resolvedModel,
        },
      ];
    } else if (hasText) {
      // Regular user text messages - also save for completeness
      return [
        {
          type: 'complete',
          role: MessageRole.USER,
          content: content,
          toolUses: undefined,
          parent_tool_use_id: msg.parent_tool_use_id || null,
          agentSessionId: this.state.capturedAgentSessionId,
          resolvedModel: this.state.resolvedModel,
        },
      ];
    } else {
      return []; // Unknown user message type
    }
  }

  /**
   * Handle streaming events (partial messages)
   */
  private handleStreamEvent(msg: SDKPartialAssistantMessage): ProcessedEvent[] {
    if (!this.state.enableTokenStreaming) {
      return []; // Streaming disabled
    }

    const event = msg.event as { type?: string; [key: string]: unknown };
    const events: ProcessedEvent[] = [];

    // Message start event
    if (event?.type === 'message_start') {
      events.push({
        type: 'message_start',
        agentSessionId: this.state.capturedAgentSessionId,
      });

      // Capture model from message_start event
      const message = event.message as { model?: string } | undefined;
      if (message?.model) {
        this.state.resolvedModel = message.model;
      }
    }

    // Content block start (text, tool use, or thinking)
    if (event?.type === 'content_block_start') {
      const block = event.content_block as
        | { type?: string; name?: string; id?: string }
        | undefined;
      const blockIndex = event.index as number;

      if (block?.type === 'tool_use') {
        const toolName = block.name as string;
        const toolId = block.id as string;
        this.state.toolNamesByUseId.set(toolId, toolName);

        events.push({
          type: 'tool_start',
          toolName: toolName,
          toolUseId: toolId,
          agentSessionId: this.state.capturedAgentSessionId,
        });
      } else if (block?.type === 'thinking') {
        // Track thinking blocks
        this.state.contentBlockStack.push({
          index: blockIndex,
          type: 'thinking',
        });
      } else if (block?.type === 'text') {
        // Track text blocks too
        this.state.contentBlockStack.push({
          index: blockIndex,
          type: 'text',
        });
      }
    }

    // Content block delta (streaming text, tool input, or thinking)
    if (event?.type === 'content_block_delta') {
      const delta = event.delta as
        | { type?: string; text?: string; partial_json?: string; thinking?: string }
        | undefined;
      if (delta?.type === 'text_delta') {
        const textChunk = delta.text as string;
        this.state.hasTextDeltas ||= textChunk.length > 0;

        // Accumulate chunk in buffer
        this.state.textChunkBuffer += textChunk;
        this.state.textChunkBufferSize += textChunk.length;

        // Emit buffered chunk if we've reached minimum size
        if (this.state.textChunkBufferSize >= this.state.minChunkSize) {
          events.push({
            type: 'partial',
            textChunk: this.state.textChunkBuffer,
            agentSessionId: this.state.capturedAgentSessionId,
            resolvedModel: this.state.resolvedModel,
          });

          // Reset buffer after emitting
          this.state.textChunkBuffer = '';
          this.state.textChunkBufferSize = 0;
        }
        // Otherwise, chunk is buffered and will be emitted later
      } else if (delta?.type === 'thinking_delta') {
        const thinkingChunk = delta.thinking as string;
        events.push({
          type: 'thinking_partial',
          thinkingChunk,
          agentSessionId: this.state.capturedAgentSessionId,
        });
      } else if (delta?.type === 'input_json_delta') {
        // Tool input is being streamed (no logging - reduces noise)
        // Could emit tool_input_chunk event if we want to show tool args as they build
      }
    }

    // Content block stop
    if (event?.type === 'content_block_stop') {
      const blockIndex = event.index;

      // Find the block that just completed
      const completedBlock = this.state.contentBlockStack.find((b) => b.index === blockIndex);

      if (completedBlock?.type === 'thinking') {
        events.push({
          type: 'thinking_complete',
          agentSessionId: this.state.capturedAgentSessionId,
        });
      }

      // Remove from stack
      this.state.contentBlockStack = this.state.contentBlockStack.filter(
        (b) => b.index !== blockIndex
      );
    }

    // Message stop event
    if (event?.type === 'message_stop') {
      events.push({
        type: 'message_complete',
        agentSessionId: this.state.capturedAgentSessionId,
      });

      // Clear content block stack and buffer for next message
      // Note: Any unbuffered text will be in the complete message (safety net)
      this.state.contentBlockStack = [];
      this.state.textChunkBuffer = '';
      this.state.textChunkBufferSize = 0;
    }

    return events;
  }

  /**
   * Handle result messages (end of conversation)
   */
  private handleResult(msg: SDKResultMessage): ProcessedEvent[] {
    const events: ProcessedEvent[] = [];

    // A zero-turn result is provider-controlled text with no model message boundary.
    // Never copy it into conversation content: messages are persisted and published
    // in realtime before any downstream UI can distinguish a provider failure from
    // a local command result.
    const result = projectClaudeResultResponse(msg);
    if (result?.subtype === 'success' && result.is_error !== true) {
      const hasAssistantMessages = this.state.assistantMessageCount > 0;
      if (!hasAssistantMessages) {
        events.push({
          type: 'complete',
          role: MessageRole.ASSISTANT,
          content: [
            {
              type: 'text',
              text: SAFE_ZERO_TURN_PROVIDER_RESULT_MESSAGE,
            },
          ],
          toolUses: undefined,
          parent_tool_use_id: null,
          agentSessionId: this.state.capturedAgentSessionId,
          resolvedModel: this.state.resolvedModel,
          isSynthesizedResult: true,
        });
      }
    }

    const failure = classifyClaudeResultFailure(msg, { assistantError: this.state.assistantError });
    // A result closes the turn; a later turn must not inherit this error class.
    this.state.assistantError = undefined;
    events.push(
      {
        type: 'result',
        raw_sdk_message: msg,
        failure,
        agentSessionId: this.state.capturedAgentSessionId,
      },
      {
        type: 'end',
        reason: 'result',
      }
    );

    return events;
  }

  /**
   * Handle system messages
   */
  private handleSystem(msg: Extract<SDKMessage, { type: 'system' }>): ProcessedEvent[] {
    if ('subtype' in msg && msg.subtype === 'compact_boundary') {
      console.log(`📦 SDK compact_boundary (compaction finished)`);

      // Extract metadata from compact_boundary message
      const metadata = 'compact_metadata' in msg ? msg.compact_metadata : undefined;

      // Emit event to mark compaction as complete with full metadata
      return [
        {
          type: 'system_complete',
          systemType: 'compaction',
          agentSessionId: this.state.capturedAgentSessionId,
          metadata: metadata
            ? {
                trigger: metadata.trigger,
                pre_tokens: metadata.pre_tokens,
              }
            : undefined,
        },
      ];
    }

    // Handle status='compacting' - check before 'init' to avoid type narrowing issues
    if ('status' in msg && msg.status === 'compacting') {
      console.log(`🗜️  SDK compacting context...`);
      return [
        {
          type: 'complete',
          role: MessageRole.SYSTEM,
          content: [
            {
              type: 'system_status',
              status: 'compacting',
              text: 'Compacting conversation context...',
            },
          ],
          toolUses: undefined,
          parent_tool_use_id: null,
          agentSessionId: this.state.capturedAgentSessionId,
          resolvedModel: this.state.resolvedModel,
        },
      ];
    }

    // Suppress noisy status values (e.g. 'requesting' — fires on every API call).
    // Other status variants (null, permissionMode change, compact_result/error) still
    // flow through and get surfaced as generic sdk_event messages below.
    if (
      'status' in msg &&
      typeof msg.status === 'string' &&
      (SUPPRESSED_CLAUDE_STATUSES as ReadonlySet<string>).has(msg.status)
    ) {
      return [];
    }

    if ('subtype' in msg && msg.subtype === 'init') {
      const initMsg = msg as SDKSystemMessage;
      const events: ProcessedEvent[] = [];

      // Capture model from init message
      if (initMsg.model) {
        this.state.resolvedModel = initMsg.model;
      }

      // Capture available slash commands and skills for autocomplete
      if (initMsg.slash_commands || initMsg.skills) {
        // The SDK supplies headless-supported commands, including custom ones.
        // Hide entries it tags as terminal-oriented from both autocomplete lists;
        // a bundled skill (e.g. doctor) can appear in both inventories.
        const terminalCommands = new Set(initMsg.terminal_slash_commands ?? []);
        this.state.slashCommands = (initMsg.slash_commands ?? []).filter(
          (command) => !terminalCommands.has(command)
        );
        this.state.skills = (initMsg.skills ?? []).filter((skill) => !terminalCommands.has(skill));

        // Emit event so claude-tool can persist to session for UI autocomplete
        events.push({
          type: 'slash_commands_discovered',
          slashCommands: this.state.slashCommands,
          skills: this.state.skills,
          agentSessionId: this.state.capturedAgentSessionId,
        });
      }

      return events;
    }

    if ('subtype' in msg && msg.subtype === 'permission_denied') {
      const metadata = projectClaudePermissionDenialMetadata(msg);
      const { message, decision_reason: decisionReason } = projectClaudePermissionDenialReason(msg);
      const reason = message || decisionReason;
      const summary = formatPermissionDeniedSummary(metadata?.tool_name, reason);

      return [
        {
          type: 'permission_denied',
          toolName: metadata?.tool_name,
          toolUseId: metadata?.tool_use_id,
          agentId: metadata?.agent_id,
          message,
          decisionReason,
          decisionReasonType: metadata?.decision_reason_type,
          summary,
          agentSessionId: this.state.capturedAgentSessionId,
        },
      ];
    }

    // Blacklist approach: surface unhandled system subtypes by default
    const subtype =
      ('subtype' in msg ? (msg as { subtype?: string }).subtype : undefined) || 'unknown';

    if (shouldSuppressClaudeSystemEvent(msg as { subtype?: string; [key: string]: unknown })) {
      return [];
    }

    console.log(`📡 Surfacing unhandled system subtype: ${subtype}`);
    return [
      {
        type: 'sdk_event',
        sdkType: 'system',
        sdkSubtype: subtype,
        summary: this.summarizeMessage(msg as Record<string, unknown>),
        rawMessage: msg as Record<string, unknown>,
        agentSessionId: this.state.capturedAgentSessionId,
      },
    ];
  }

  /**
   * Handle rate_limit_event messages from the SDK
   *
   * SDK statuses (from SDKRateLimitInfo):
   * - 'allowed': Normal, fires on every API call — never surfaced (too noisy)
   * - 'allowed_warning': Approaching rate limit — always surface
   * - 'rejected': Hard blocked by rate limit — always surface
   */
  private handleRateLimitEvent(msg: {
    type: string;
    rate_limit_info?: Record<string, unknown>;
  }): ProcessedEvent[] {
    const info = msg.rate_limit_info || {};
    const status = (info.status as string) || 'unknown';
    const rateLimitType = info.rateLimitType as string | undefined;
    const resetsAt = info.resetsAt as number | undefined;
    const overageStatus = info.overageStatus as string | undefined;
    const isUsingOverage = info.isUsingOverage as boolean | undefined;

    if (status !== 'allowed') {
      console.warn(
        `🚫 Rate limit event: ${status} (type: ${rateLimitType || 'unknown'}, resets: ${resetsAt ? new Date(resetsAt * 1000).toISOString() : 'unknown'})`
      );
    }

    // Surface only events where the user is actually rate-limited or approaching a limit.
    // 'allowed' fires on every API call — never surface it, even if overageStatus is 'rejected',
    // because that just means the org doesn't have overage enabled (a permanent, non-actionable state).
    // 'allowed_warning' and 'rejected' always get surfaced since they indicate real throttling.
    const shouldSurface = status === 'allowed_warning' || status === 'rejected';

    if (shouldSurface) {
      return [
        {
          type: 'rate_limit',
          status,
          resetsAt,
          rateLimitType,
          overageStatus,
          isUsingOverage,
          agentSessionId: this.state.capturedAgentSessionId,
        },
      ];
    }

    return [];
  }

  /**
   * Message types to suppress (log-only, don't surface to users).
   * Everything NOT in this set is surfaced as a system message by default.
   */
  private static readonly SUPPRESSED_MESSAGE_TYPES = new Set([
    'tool_progress', // Fires constantly during tool execution — extremely noisy
    'prompt_suggestion', // End-of-conversation suggestions, not relevant in Agor
  ]);

  /**
   * Handle unknown/unhandled top-level message types.
   * Blacklist approach: surface everything by default, suppress only known-noisy types.
   */
  private handleUnknown(msg: { type?: string; [key: string]: unknown }): ProcessedEvent[] {
    const msgType = msg.type || 'unknown';

    if (SDKMessageProcessor.SUPPRESSED_MESSAGE_TYPES.has(msgType)) {
      return [];
    }

    console.log(`📡 Surfacing unhandled SDK message type: ${msgType}`);
    return [
      {
        type: 'sdk_event',
        sdkType: msgType,
        summary: this.summarizeMessage(msg),
        rawMessage: msg as Record<string, unknown>,
        agentSessionId: this.state.capturedAgentSessionId,
      },
    ];
  }

  /**
   * Create a human-readable summary from an SDK message for display in the conversation UI.
   */
  private summarizeMessage(msg: Record<string, unknown>): string {
    const type = (msg.type as string) || 'unknown';
    const subtype = msg.subtype as string | undefined;
    const label = subtype ? `${type}/${subtype}` : type;

    // Type-specific summaries for known unhandled types
    if (type === 'api_retry') {
      const attempt = msg.attempt as number | undefined;
      const maxRetries = msg.max_retries as number | undefined;
      const delayMs = msg.retry_delay_ms as number | undefined;
      const errorStatus = msg.error_status as number | undefined;
      const parts = [`API retry attempt ${attempt ?? '?'}/${maxRetries ?? '?'}`];
      if (errorStatus) parts.push(`(HTTP ${errorStatus})`);
      if (delayMs) parts.push(`— waiting ${Math.round(delayMs / 1000)}s`);
      return parts.join(' ');
    }

    if (type === 'auth_status') {
      const isAuth = msg.isAuthenticating as boolean | undefined;
      const error = msg.error as string | undefined;
      if (error) return 'Authentication failed. Review the saved provider configuration.';
      return isAuth ? 'Authenticating...' : 'Authentication complete';
    }

    if (type === 'tool_use_summary') {
      return (msg.summary as string) || 'Tool use summary';
    }

    if (subtype === 'api_retry') {
      const attempt = msg.attempt as number | undefined;
      const maxRetries = msg.max_retries as number | undefined;
      const delayMs = msg.retry_delay_ms as number | undefined;
      const parts = [`API retry ${attempt ?? '?'}/${maxRetries ?? '?'}`];
      if (delayMs) parts.push(`— waiting ${Math.round(delayMs / 1000)}s`);
      return parts.join(' ');
    }

    if (subtype === 'hook_started' || subtype === 'hook_progress' || subtype === 'hook_response') {
      return `Hook: ${subtype.replace('hook_', '')}`;
    }

    if (
      subtype === 'task_notification' ||
      subtype === 'task_started' ||
      subtype === 'task_progress'
    ) {
      return `Task: ${subtype.replace('task_', '')}`;
    }

    if (subtype === 'local_command_output') {
      return 'Local command output';
    }

    if (subtype === 'status') {
      const status = msg.status as string | undefined;
      return status ? `Status: ${status}` : 'Status update';
    }

    // Generic fallback
    return `SDK event: ${label}`;
  }

  /**
   * Process content blocks from SDK message
   */
  private processContentBlocks(content: ContentBlock[]): Array<{
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
    signature?: string;
  }> {
    if (!Array.isArray(content)) {
      return [];
    }

    return content.map((block: ContentBlock) => {
      if (block.type === 'text') {
        return {
          type: 'text',
          text: block.text,
        };
      } else if (block.type === 'tool_use') {
        return {
          type: 'tool_use',
          id: block.id,
          name: block.name,
          input: block.input,
        };
      } else if (block.type === 'thinking') {
        return {
          type: 'thinking',
          // Claude's SDK stores reasoning on `thinking`, unlike text blocks.
          // Normalize before persistence, retaining already-normalized legacy
          // input and representing an absent/partial value as empty text.
          text:
            typeof block.thinking === 'string'
              ? block.thinking
              : typeof block.text === 'string'
                ? block.text
                : '',
          signature: block.signature as string | undefined, // Cryptographic signature for verification
        };
      } else {
        // Return block as-is for other types (tool_result, etc.)
        return {
          ...block,
          type: block.type,
        };
      }
    });
  }

  /**
   * Extract tool uses from content blocks
   */
  private extractToolUses(
    contentBlocks: Array<{
      type: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>
  ): Array<{ id: string; name: string; input: Record<string, unknown> }> {
    return contentBlocks
      .filter((block) => block.type === 'tool_use' && block.id && block.name && block.input)
      .map((block) => ({
        id: block.id!,
        name: block.name!,
        input: block.input!,
      }));
  }
}
