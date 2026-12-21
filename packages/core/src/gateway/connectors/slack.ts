/**
 * Slack Connector
 *
 * Sends messages via Slack Web API and optionally listens for
 * inbound messages via Socket Mode.
 *
 * Config shape (stored encrypted in gateway_channels.config):
 *   {
 *     bot_token: string,
 *     app_token?: string,
 *     default_channel?: string,
 *     enable_channels?: boolean,                    // Listen in public channels
 *     enable_groups?: boolean,                      // Listen in private channels
 *     enable_mpim?: boolean,                        // Listen in group DMs
 *     require_mention?: boolean,                    // Legacy; Slack channel-like prompts now always require @mention
 *     allow_thread_replies_without_mention?: boolean, // Legacy; ignored for Slack channel-like prompts
 *     allowed_channel_ids?: string[],               // Channel ID whitelist
 *     ingest_files?: boolean,                       // Forward message attachments (requires files:read)
 *     inbound_reactions?: boolean,                  // Deliver human reactions in mapped threads (requires reactions:read)
 *     ingest_mime_types?: string[],                 // Extra MIME types to ingest; `type/*` allowed
 *     agent_tools?: SlackAgentToolsConfig           // Agent-callable MCP tool toggles (gated in the daemon tool layer)
 *   }
 *
 * Thread ID format: "{channel_id}-{thread_ts}"
 *   e.g. "C07ABC123-1707340800.123456"
 */

import { SocketModeClient } from '@slack/socket-mode';
import type { KnownBlock, RawTextElement, SectionBlock, TableBlock } from '@slack/types';
import slackWebApi, { WebClient, type WebClientOptions } from '@slack/web-api';
import { slackifyMarkdown } from 'slackify-markdown';
import type {
  ChannelType,
  SlackAgentToolsConfig,
  SlackAppInfo,
  SlackTestFailure,
  SlackTestResult,
} from '../../types/gateway';
import type {
  GatewayConnector,
  GatewayInboundCallback,
  GatewayListenerOptions,
  GatewayProviderHistoryRequest,
  GatewayProviderHistoryResult,
  InboundFile,
  OutboundPayload,
} from '../connector';
import { GatewayListenerError } from '../listener-error';
import { sanitizeGatewayProviderError } from '../provider-error';
import { normalizeAllowedChannelIds } from './slack-manifest';
import { createSlackSdkLoggerController, type SlackSdkLoggerController } from './slack-sdk-logger';

function slackProviderFailure(prefix: string, error: unknown): Error {
  return new Error(`${prefix}: ${sanitizeGatewayProviderError(error)}`);
}

// Block Kit table block limits (Slack docs, native block introduced Aug 2025).
const TABLE_MAX_ROWS = 100;
const TABLE_MAX_COLS = 20;
// No explicit per-cell limit is documented; this is a conservative local cap
// matching the section-block text ceiling so the same cell can never overflow
// either path. Beyond this we drop to monospace, then text-only.
const TABLE_MAX_CELL_CHARS = 3000;
const SECTION_MAX_CHARS = 3000;
// Slack's native markdown block currently caps cumulative markdown text at 12k chars.
const MARKDOWN_BLOCK_MAX_CHARS = 12000;
// Slack rejects messages with more than one `table` block.
const MAX_TABLES_PER_MESSAGE = 1;
// Slack rejects `chat.postMessage` with more than 50 blocks; if we'd exceed
// this we drop the blocks payload entirely and let `text` carry the message.
const MAX_BLOCKS_PER_MESSAGE = 50;
/**
 * Message-metadata `event_type` values Agor stamps on its own Slack posts.
 *
 * Slack only returns `metadata` on messages that carried it, so this is the
 * one handle a daemon has on a row it posted but crashed before recording —
 * `findMessageByMetadata` looks the row up by exactly these values. The list
 * is an allowlist rather than a passthrough because `sendMessage` accepts its
 * metadata request from a caller and Slack rejects unknown shapes outright;
 * every lane that reconciles a posted row must therefore be named here, or its
 * post goes out bare and its reconciliation can never match.
 */
export const SLACK_AGOR_MESSAGE_METADATA_EVENT_TYPES = [
  /** Reactive lane: a mediated MCP call was rejected with `needs_reauth`. */
  'agor_mcp_recovery',
  /** Intent-initiated lane: an agent-requested MCP OAuth connect card. */
  'agor_mcp_connect',
] as const;

export type SlackAgorMessageMetadataEventType =
  (typeof SLACK_AGOR_MESSAGE_METADATA_EVENT_TYPES)[number];

const SLACK_AGOR_MESSAGE_METADATA_EVENT_TYPE_SET: ReadonlySet<string> = new Set(
  SLACK_AGOR_MESSAGE_METADATA_EVENT_TYPES
);

/**
 * `sendMessage` metadata asking for ONE attempt bounded by this many
 * milliseconds, instead of the shared client's retry ladder.
 *
 * Only Agor's MCP Slack cards set it. The shared client keeps
 * `fiveRetriesInFiveMinutes`, which message relay and every other gateway call
 * rely on. For a card write that ladder is the hazard: a write the caller has
 * already given up on keeps being retried for minutes, and can land over a card
 * a later attempt has settled. The card lanes run their own backoff ladder and
 * reconcile a late receipt themselves, so one attempt is all they want from
 * here — and the request timeout matching the caller's remaining budget means
 * the socket is dropped when the caller stops waiting.
 */
export const SLACK_REQUEST_TIMEOUT_METADATA_KEY = 'slack_request_timeout_ms';

// Slack error codes that indicate the `blocks` payload was malformed/rejected,
// where retrying with text-only is the right fallback.
const BLOCK_PAYLOAD_ERRORS = new Set([
  'invalid_blocks',
  'invalid_blocks_format',
  'invalid_block_type',
  'message_blocks_too_long',
  'unknown_block_type',
  'unsupported_block_type',
]);

// GFM scanner regexes — hoisted so both `segmentMarkdown` and helpers share
// the same definitions (DRY) and they're cheap to test against.
const FENCE_LINE_RE = /^(`{3,}|~{3,})/;
const PIPE_LINE_RE = /^\s*\|/;
const TABLE_SEPARATOR_LINE_RE = /^\s*\|[\s:]*-[\s:-]*\|/;
const TABLE_SEPARATOR_BLOCK_RE = /^\|[\s:]*-[\s:-]*\|/m;

interface SlackMarkdownBlock {
  type: 'markdown';
  text: string;
}

interface SlackConfig {
  bot_token: string;
  app_token?: string;
  default_channel?: string;

  // Message source configuration
  enable_channels?: boolean;
  enable_groups?: boolean;
  enable_mpim?: boolean;
  require_mention?: boolean;
  allow_thread_replies_without_mention?: boolean;
  allowed_channel_ids?: string[];

  // User alignment: resolve Slack user email → Agor user
  align_slack_users?: boolean;

  // Ingest files attached to inbound messages (requires files:read scope)
  ingest_files?: boolean;

  // Deliver human emoji reactions on messages in mapped threads (requires
  // reactions:read scope + reaction_added/reaction_removed events)
  inbound_reactions?: boolean;

  // Agent-callable MCP tool toggles (gated in the daemon tool layer)
  agent_tools?: SlackAgentToolsConfig;
}

export interface SlackUserAvatarProfile {
  slackUserId: string;
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
}

/**
 * Agent-facing metadata for a file attached to a Slack history message.
 * Deliberately excludes `url_private_download` (and every other Slack file
 * URL): agents reference a file by `id` and fetch it on demand through the
 * capability-gated download tool, so bot-token-authenticated URLs never
 * appear in agent-visible output.
 */
export interface SlackHistoryFile {
  id: string;
  name: string;
  mimetype: string;
  size: number;
}

/**
 * Result of {@link SlackConnector.getFileInfo}. Server-side only: `file`
 * carries the bot-token-authenticated download URL, and
 * `sourceConversationIds` (the conversations the file is shared into) exists
 * solely for the gateway's whitelist check — neither may reach agent output.
 */
export interface SlackFileInfo {
  file: InboundFile;
  sourceConversationIds: string[];
}

export interface SlackThreadHistoryMessage {
  ts: string;
  iso_time: string;
  user_id?: string;
  user_name?: string;
  actor_label: string;
  text: string;
  is_bot: boolean;
  is_trigger: boolean;
  is_mention: boolean;
  files?: SlackHistoryFile[];
}

export interface SlackThreadHistoryRequest {
  threadId: string;
  oldestTs?: string;
  latestTs?: string;
  inclusive?: boolean;
  limit?: number;
  includeBotMessages?: boolean;
  triggerTs?: string;
}

export interface SlackThreadHistoryResult {
  threadId: string;
  channel: string;
  thread_ts: string;
  messages: SlackThreadHistoryMessage[];
  has_more?: boolean;
}

interface SlackOutboundTarget {
  kind: 'channel_id' | 'channel_name' | 'email';
  channel?: string;
  name?: string;
  email?: string;
}

function parseSlackOutboundTarget(target: string): SlackOutboundTarget {
  const trimmed = target.trim();
  const channelMatch = /^channel:([^:\s]+)$/.exec(trimmed);
  if (channelMatch) return { kind: 'channel_id', channel: channelMatch[1] };

  const channelNameMatch = /^channel_name:([^\s]+)$/.exec(trimmed);
  if (channelNameMatch)
    return { kind: 'channel_name', name: channelNameMatch[1].replace(/^#/, '') };

  if (/^#[^\s]+$/.test(trimmed)) return { kind: 'channel_name', name: trimmed.slice(1) };

  const emailMatch = /^(?:email:|user_email:)?([^@\s]+@[^@\s]+\.[^@\s]+)$/.exec(trimmed);
  if (emailMatch) return { kind: 'email', email: emailMatch[1] };

  throw new Error(
    'Invalid Slack outbound target. Expected channel:C123, #channel-name, channel_name:channel-name, or user@example.com'
  );
}

export interface SlackChannelHistoryRequest {
  channelId: string;
  oldestTs?: string;
  latestTs?: string;
  inclusive?: boolean;
  limit?: number;
  includeBotMessages?: boolean;
}

export interface SlackChannelHistoryResult {
  channel: string;
  messages: SlackThreadHistoryMessage[];
  has_more?: boolean;
}

/**
 * Parse a composite thread ID into Slack channel + thread_ts
 *
 * Format: "{channel_id}-{thread_ts}" where thread_ts contains a dot
 * e.g. "C07ABC123-1707340800.123456" → { channel: "C07ABC123", thread_ts: "1707340800.123456" }
 */
export function parseThreadId(threadId: string): { channel: string; thread_ts: string } {
  // thread_ts always contains a dot, so split on the last hyphen before the numeric part
  const lastHyphen = threadId.lastIndexOf('-');
  if (lastHyphen === -1) {
    throw new Error(
      `Invalid Slack thread ID format: "${threadId}" (expected "{channel}-{thread_ts}")`
    );
  }

  const channel = threadId.substring(0, lastHyphen);
  const thread_ts = threadId.substring(lastHyphen + 1);

  if (!channel || !thread_ts) {
    throw new Error(
      `Invalid Slack thread ID format: "${threadId}" (expected "{channel}-{thread_ts}")`
    );
  }

  return { channel, thread_ts };
}

/**
 * Check if a bot mention pattern appears *outside* code blocks in Slack message text.
 *
 * Slack sends `<@U12345>` in `event.text` regardless of whether the mention is
 * inside a code block or not. However, `app_mention` events only fire for
 * "active" mentions (outside code blocks). This function strips code blocks
 * first, then tests for the mention pattern — so code-block mentions return false.
 *
 * Handles both triple-backtick blocks and inline backtick spans.
 */
function hasActiveMention(text: string, mentionPattern: RegExp): boolean {
  // Strip triple-backtick blocks first (```...```), then inline code (`...`)
  const stripped = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '');
  // Reset lastIndex in case the pattern has global/sticky flags (defensive)
  mentionPattern.lastIndex = 0;
  return mentionPattern.test(stripped);
}

function slackTsToIso(ts: string): string {
  const seconds = Number(ts.split('.')[0]);
  if (!Number.isFinite(seconds)) return new Date().toISOString();
  return new Date(seconds * 1000).toISOString();
}

function compareSlackHistoryCursor(a: string, b: string): number {
  const left = Number(a);
  const right = Number(b);
  if (Number.isFinite(left) && Number.isFinite(right)) {
    return left === right ? 0 : left < right ? -1 : 1;
  }
  return a.localeCompare(b);
}

interface Segment {
  kind: 'text' | 'table';
  lines: string[];
}

/**
 * Split markdown into alternating text and GFM-table segments.
 *
 * Single source of truth for GFM table detection inside this connector;
 * {@link wrapTablesInCodeBlocks} and {@link markdownToSlackPayload} both
 * build on top of it. Tables are only recognized outside fenced code
 * blocks and require a GFM separator row (`|---|`). Pipe lines without a
 * separator are folded back into the surrounding text segment.
 *
 * CRLF input is normalized — splitting on `\r?\n` so downstream consumers
 * never see trailing `\r` in line buffers.
 */
function segmentMarkdown(md: string): Segment[] {
  const lines = md.split(/\r?\n/);
  const segments: Segment[] = [];
  let textBuf: string[] = [];
  let tableBuf: string[] = [];
  let inCodeBlock = false;

  const flushText = (): void => {
    if (textBuf.length > 0) {
      segments.push({ kind: 'text', lines: textBuf });
      textBuf = [];
    }
  };
  const flushTable = (): void => {
    if (tableBuf.length === 0) return;
    if (TABLE_SEPARATOR_BLOCK_RE.test(tableBuf.join('\n'))) {
      flushText();
      segments.push({ kind: 'table', lines: tableBuf });
    } else {
      // No separator row → not a real GFM table; treat as text.
      textBuf.push(...tableBuf);
    }
    tableBuf = [];
  };

  for (const line of lines) {
    if (FENCE_LINE_RE.test(line)) {
      flushTable();
      inCodeBlock = !inCodeBlock;
      textBuf.push(line);
      continue;
    }
    if (inCodeBlock) {
      textBuf.push(line);
      continue;
    }
    if (PIPE_LINE_RE.test(line)) {
      tableBuf.push(line);
    } else {
      flushTable();
      textBuf.push(line);
    }
  }
  flushTable();
  flushText();

  return segments;
}

/**
 * Wrap GFM tables in code fences so Slack renders them monospace.
 *
 * Re-assembles the output of {@link segmentMarkdown}, surrounding each table
 * segment with triple-backtick fences. Used by {@link markdownToMrkdwn} for
 * the plain-text/notification fallback path and by tests.
 */
export function wrapTablesInCodeBlocks(md: string): string {
  const result: string[] = [];
  for (const seg of segmentMarkdown(md)) {
    if (seg.kind === 'table') {
      result.push('```', ...seg.lines, '```');
    } else {
      result.push(...seg.lines);
    }
  }
  return result.join('\n');
}

/**
 * Convert GitHub-flavored markdown to Slack mrkdwn format.
 *
 * Delegates to `slackify-markdown` which uses `unified`/`remark` with
 * custom Slack handlers. Handles bold, italic, strikethrough, links,
 * headings (→ bold), images (→ links), code blocks (strips lang),
 * lists, blockquotes, tables (→ code blocks), and Slack character escaping.
 *
 * This is the plain-text/notification fallback; for the block-aware payload
 * (which renders tables as native Block Kit `table` blocks when possible),
 * see {@link markdownToSlackPayload}.
 *
 * @see https://github.com/jsarafajr/slackify-markdown
 */
export function markdownToMrkdwn(markdown: string): string {
  return slackifyMarkdown(wrapTablesInCodeBlocks(markdown)).trim();
}

/**
 * Split a single GFM table row body into trimmed cells, honoring escaped
 * pipes (`\|`) which GFM allows as literal pipe characters inside a cell.
 */
function splitCells(rowBody: string): string[] {
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < rowBody.length; i++) {
    const ch = rowBody[i];
    if (ch === '\\' && rowBody[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Strip the optional leading/trailing pipes from a GFM table row line and
 * return the cell-body substring.
 */
function rowBody(line: string): string {
  const trimmed = line.trim();
  const noLead = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  return noLead.endsWith('|') ? noLead.slice(0, -1) : noLead;
}

/**
 * Parse a GFM separator row (e.g. `|:---|---:|:---:|`) into the per-column
 * Block Kit alignment values. Returns the same alignment array shape Block
 * Kit's `column_settings` expects.
 */
function parseColumnAlignments(separatorLine: string): ('left' | 'center' | 'right')[] {
  return splitCells(rowBody(separatorLine)).map((cell) => {
    const startsWithColon = cell.startsWith(':');
    const endsWithColon = cell.endsWith(':');
    if (startsWithColon && endsWithColon) return 'center';
    if (endsWithColon) return 'right';
    return 'left';
  });
}

/**
 * Parse the lines of a GFM table into a 2D array of trimmed cell strings.
 *
 * Drops the separator row, honors escaped pipes via {@link splitCells}, and
 * returns each row at the length of the source row — callers normalize widths.
 */
function parseTableRows(tableLines: string[]): string[][] {
  return tableLines
    .filter((line) => !TABLE_SEPARATOR_LINE_RE.test(line))
    .map((line) => splitCells(rowBody(line)));
}

/**
 * Convert parsed GFM rows into a Block Kit `table` block, or null when the
 * table can't be rendered natively (oversized, malformed, empty).
 *
 * Returning null is the signal to the caller to use the monospace fallback.
 */
function tableToBlockKit(tableLines: string[]): TableBlock | null {
  const rows = parseTableRows(tableLines);
  if (rows.length === 0) return null;

  // Width is fixed by the header row; the separator (already filtered out)
  // had previously confirmed the table shape.
  const cols = rows[0].length;
  if (cols === 0 || cols > TABLE_MAX_COLS) return null;
  if (rows.length > TABLE_MAX_ROWS) return null;

  for (const row of rows) {
    for (const cell of row) {
      if (cell.length > TABLE_MAX_CELL_CHARS) return null;
    }
  }

  const normalized: RawTextElement[][] = rows.map((row) => {
    const cells: RawTextElement[] = [];
    for (let i = 0; i < cols; i++) {
      const raw = row[i] ?? '';
      // Slack's RawTextElement requires text of length ≥ 1; substitute a
      // single space for empty cells so the block validates.
      cells.push({ type: 'raw_text', text: raw === '' ? ' ' : raw });
    }
    return cells;
  });

  // Carry GFM alignment markers (`:---`, `---:`, `:---:`) through to Block
  // Kit's `column_settings`. Only emit when at least one column is non-default
  // to keep the JSON minimal for the common case.
  const separatorLine = tableLines.find((l) => TABLE_SEPARATOR_LINE_RE.test(l));
  const alignments = separatorLine ? parseColumnAlignments(separatorLine) : [];
  const block: TableBlock = { type: 'table', rows: normalized };
  if (alignments.some((a) => a !== 'left')) {
    block.column_settings = alignments.slice(0, cols).map((align) => ({ align }));
  }
  return block;
}

/**
 * Slackify a text segment and split it into one or more section blocks,
 * each respecting the 3000-char section text limit. Returns null if any
 * resulting block would exceed Slack's section text cap — though the
 * splitting prevents that by construction; null is reserved for future
 * stricter validation.
 */
function buildTextBlocks(lines: string[]): SectionBlock[] {
  const mrkdwn = slackifyMarkdown(lines.join('\n')).trim();
  if (mrkdwn.length === 0) return [];

  const blocks: SectionBlock[] = [];
  let remaining = mrkdwn;
  while (remaining.length > 0) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: remaining.slice(0, SECTION_MAX_CHARS) },
    });
    remaining = remaining.slice(SECTION_MAX_CHARS);
  }
  return blocks;
}

/**
 * Wrap the original GFM table lines in a triple-backtick code block.
 *
 * Returns null when the wrapped content would exceed Slack's section text
 * cap — the caller is expected to drop `blocks` entirely and rely on the
 * mrkdwn `text` field (40k char budget) so we never silently truncate.
 */
function monospaceFallbackBlock(tableLines: string[]): SectionBlock | null {
  const wrapped = `\`\`\`\n${tableLines.join('\n')}\n\`\`\``;
  if (wrapped.length > SECTION_MAX_CHARS) return null;
  return {
    type: 'section',
    text: { type: 'mrkdwn', text: wrapped },
  };
}

function buildMarkdownBlock(markdown: string): SlackMarkdownBlock | null {
  const trimmed = markdown.trim();
  if (trimmed.length === 0 || trimmed.length > MARKDOWN_BLOCK_MAX_CHARS) return null;
  return { type: 'markdown', text: markdown };
}

function tableHasRichMarkdown(tableLines: string[]): boolean {
  return tableLines.some((line) =>
    /(\*\*|__|~~|`|\[[^\]]+\]\([^)]*\)|<br\s*\/?\s*>|_[^_|]+_|(^|\|)\s*[-*+]\s+)/i.test(line)
  );
}

function shouldUseNativeMarkdownBlock(markdown: string, segments: Segment[]): boolean {
  if (!buildMarkdownBlock(markdown)) return false;

  const tableSegments = segments.filter((segment) => segment.kind === 'table');
  if (tableSegments.length > 1) return true;
  return tableSegments.some((segment) => tableHasRichMarkdown(segment.lines));
}

/**
 * Build a Slack outbound payload from GitHub-flavored markdown.
 *
 * If the message contains rich or multiple GFM tables and fits Slack's native
 * markdown block budget, emits a `markdown` block so Slack can preserve richer
 * table Markdown. Otherwise emits a `blocks` array that uses
 * Block Kit's native `table` block (Aug 2025) for the first qualifying
 * table and falls back to a monospace code block for any table that
 * exceeds Slack's caps (>{@link TABLE_MAX_ROWS} rows, >{@link TABLE_MAX_COLS}
 * cols, oversized cell) or for additional tables beyond Slack's
 * one-table-per-message limit.
 *
 * Whenever a fallback table or the assembled block array would exceed
 * Slack's limits (section text >{@link SECTION_MAX_CHARS}, total blocks
 * >{@link MAX_BLOCKS_PER_MESSAGE}), the entire `blocks` payload is dropped
 * and the message is sent text-only — `text` has a 40k-char budget and
 * never silently truncates.
 *
 * If there are no tables, returns `{ text }` only — the same mrkdwn string
 * the legacy path produced, so non-table messages are unchanged on the wire.
 */
export function markdownToSlackPayload(markdown: string): OutboundPayload {
  const text = markdownToMrkdwn(markdown);

  const segments = segmentMarkdown(markdown);
  const hasTable = segments.some((s) => s.kind === 'table');
  if (!hasTable) {
    return { text };
  }

  if (shouldUseNativeMarkdownBlock(markdown, segments)) {
    const markdownBlock = buildMarkdownBlock(markdown);
    if (markdownBlock) {
      return { text, blocks: [markdownBlock] };
    }
  }

  const blocks: KnownBlock[] = [];
  let tablesEmitted = 0;
  for (const seg of segments) {
    if (seg.kind === 'text') {
      blocks.push(...buildTextBlocks(seg.lines));
      continue;
    }

    const native = tablesEmitted < MAX_TABLES_PER_MESSAGE ? tableToBlockKit(seg.lines) : null;
    if (native) {
      blocks.push(native);
      tablesEmitted++;
      continue;
    }

    const fallback = monospaceFallbackBlock(seg.lines);
    if (!fallback) {
      // Can't fit this table even as a monospace section — abandon the
      // blocks payload entirely; `text` carries the full message.
      return { text };
    }
    blocks.push(fallback);
  }

  // Slack's chat.postMessage caps total blocks per message; if we'd exceed
  // it, fall back to text-only rather than have Slack reject the payload.
  if (blocks.length === 0 || blocks.length > MAX_BLOCKS_PER_MESSAGE) {
    return { text };
  }

  return { text, blocks };
}

function isRetryableSlackLookupError(error: unknown): boolean {
  const code = extractSlackErrorCode(error);
  const statusCode =
    typeof error === 'object' && error !== null && 'statusCode' in error
      ? error.statusCode
      : undefined;
  // Platform refusals are terminal unless Slack explicitly reports a
  // temporary condition. Transport failures and rate limits remain retryable.
  return code
    ? [
        'ratelimited',
        'internal_error',
        'fatal_error',
        'request_timeout',
        'service_unavailable',
        'org_login_required',
        'team_added_to_org',
      ].includes(code)
    : typeof statusCode === 'number'
      ? statusCode === 408 || statusCode === 429 || statusCode >= 500
      : true;
}

/**
 * Extract a Slack error code from either a non-OK response object
 * (`{ error: 'invalid_blocks' }`) or a thrown `WebAPIPlatformError`
 * (`err.data.error === 'invalid_blocks'`).
 */
function extractSlackErrorCode(resultOrError: unknown): string | undefined {
  if (typeof resultOrError !== 'object' || resultOrError === null) return undefined;
  const candidate = resultOrError as { error?: string; data?: { error?: string } };
  return candidate.data?.error ?? candidate.error;
}

interface SlackErrorDetail {
  code?: string;
  needed?: string;
  provided?: string;
  retryAfter?: number;
}

/**
 * Normalize either a non-OK Slack response (`{ error, needed, provided }`) or a
 * thrown Slack SDK error (`WebAPIPlatformError` / `WebAPIRateLimitedError`) into
 * the fields the connection probe reports. `needed`/`provided` carry the
 * verbatim `missing_scope` detail; `retryAfter` is set for rate-limit errors.
 */
function extractSlackErrorDetail(resultOrError: unknown): SlackErrorDetail {
  if (typeof resultOrError !== 'object' || resultOrError === null) return {};
  const candidate = resultOrError as {
    error?: string;
    needed?: string;
    provided?: string;
    code?: string;
    retryAfter?: number;
    data?: { error?: string; needed?: string; provided?: string };
  };
  return {
    code: candidate.data?.error ?? candidate.error ?? candidate.code,
    needed: candidate.data?.needed ?? candidate.needed,
    provided: candidate.data?.provided ?? candidate.provided,
    retryAfter: candidate.retryAfter,
  };
}

/** Human-readable reasons for the bot-token (`auth.test`) probe failure codes. */
const BOT_TOKEN_ERROR_REASONS: Record<string, string> = {
  invalid_auth: 'The bot token is invalid.',
  account_inactive: 'The bot token belongs to a deleted or deactivated account or workspace.',
  token_revoked: 'The bot token has been revoked.',
  token_expired: 'The bot token has expired.',
  not_authed: 'No bot token was provided.',
  no_permission: 'The bot token lacks permission to call auth.test.',
};

/** Human-readable reasons for the channel-access (`conversations.info`) probe failure codes. */
const CHANNEL_ACCESS_ERROR_REASONS: Record<string, string> = {
  not_in_channel: 'The bot is not a member of this channel; invite it so it can read messages.',
  channel_not_found: 'The channel ID was not found, or the bot cannot see it.',
  is_archived: 'The channel is archived.',
};

/**
 * Build a {@link SlackTestFailure} from an error detail, surfacing Slack's
 * verbatim `missing_scope` needed/provided and rate-limit `Retry-After` rather
 * than collapsing them into a generic message.
 */
function buildTestFailure(
  capability: string,
  detail: SlackErrorDetail,
  reasons: Record<string, string>
): SlackTestFailure {
  const { code, needed, provided, retryAfter } = detail;
  let reason: string;
  if (code === 'missing_scope') {
    reason = needed
      ? `Slack reports a missing OAuth scope; add "${needed}".`
      : 'Slack reports a missing OAuth scope.';
  } else if (code === 'ratelimited' || retryAfter != null) {
    reason =
      retryAfter != null
        ? `Slack rate-limited the probe; retry after ${retryAfter}s. The probe did not retry.`
        : 'Slack rate-limited the probe. The probe did not retry.';
  } else if (code && reasons[code]) {
    reason = reasons[code];
  } else if (code) {
    reason = `Slack returned error "${code}".`;
  } else {
    reason = 'A network or unexpected error occurred while contacting Slack.';
  }

  const failure: SlackTestFailure = { capability, reason };
  if (code) failure.slackError = code;
  if (needed) failure.needed = needed;
  if (provided) failure.provided = provided;
  return failure;
}

/**
 * The things a connection probe fundamentally cannot prove. Surfaced verbatim
 * in {@link SlackTestResult.notVerifiable} so a green result is never read as
 * "fully verified".
 */
const SLACK_NOT_VERIFIABLE = [
  'Whether the bot token and app-level token belong to the same Slack app.',
  'Whether the required Slack event subscriptions are installed and delivering events.',
  'Whether the full set of required OAuth scopes is granted — only scopes exercised by the probed API calls are checked.',
];

/**
 * Decide whether the `allowed_channel_ids` whitelist permits an inbound event.
 *
 * DMs (`im`) always pass: a DM conversation id is never present in a
 * channel-id whitelist, so applying the filter there would silently disable
 * direct messages the moment any whitelist is configured. The whitelist only
 * governs channel-like surfaces (`channel`/`group`/`mpim`).
 */
function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Text of one rich-text element and its children, in reading order. */
function slackRichTextElementText(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const element = raw as Record<string, unknown>;
  if (Array.isArray(element.elements)) {
    // A list holds one section per item; every other container holds inline runs.
    return element.elements
      .map(slackRichTextElementText)
      .join(element.type === 'rich_text_list' ? '\n' : '');
  }
  switch (element.type) {
    case 'link':
      return nonEmptyString(element.text) ? element.text : String(element.url ?? '');
    case 'user':
      return typeof element.user_id === 'string' ? `<@${element.user_id}>` : '';
    case 'channel':
      return typeof element.channel_id === 'string' ? `<#${element.channel_id}>` : '';
    case 'emoji':
      return typeof element.name === 'string' ? `:${element.name}:` : '';
    default:
      return typeof element.text === 'string' ? element.text : '';
  }
}

/**
 * Text of a Slack message's `blocks`, for history readers: header, section,
 * context and rich-text blocks, one paragraph per block. Blocks that carry no
 * text (dividers, images, actions) and malformed entries are dropped.
 */
export function slackBlocksText(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  const textOf = (value: unknown): unknown =>
    value && typeof value === 'object' ? (value as Record<string, unknown>).text : undefined;
  const paragraphs: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    let lines: unknown[] = [];
    if (block.type === 'header' || block.type === 'section') {
      lines = [
        textOf(block.text),
        ...(Array.isArray(block.fields) ? block.fields.map(textOf) : []),
      ];
    } else if (block.type === 'context' && Array.isArray(block.elements)) {
      lines = block.elements.map(textOf);
    } else if (block.type === 'rich_text' && Array.isArray(block.elements)) {
      lines = block.elements.map(slackRichTextElementText);
    }
    const text = lines.filter(nonEmptyString).join('\n');
    if (text) paragraphs.push(text);
  }
  return paragraphs.join('\n\n');
}

/**
 * Text of a Slack message's legacy `attachments`, for history readers.
 *
 * Integrations such as Prometheus Alertmanager post the whole message as an
 * attachment and leave the top-level `text` empty. Each attachment becomes one
 * paragraph of `pretext`, `title`, `text` and its fields as `title: value`.
 * An attachment with none of those contributes its own `blocks`, or else its
 * `fallback`. Malformed entries are dropped.
 */
export function slackAttachmentsText(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  const paragraphs: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const attachment = item as Record<string, unknown>;
    const lines = [attachment.pretext, attachment.title, attachment.text].filter(nonEmptyString);
    if (Array.isArray(attachment.fields)) {
      for (const entry of attachment.fields) {
        if (!entry || typeof entry !== 'object') continue;
        const field = entry as Record<string, unknown>;
        const line = [field.title, field.value].filter(nonEmptyString).join(': ');
        if (line) lines.push(line);
      }
    }
    const text =
      lines.join('\n') ||
      slackBlocksText(attachment.blocks) ||
      (nonEmptyString(attachment.fallback) ? attachment.fallback : '');
    if (text) paragraphs.push(text);
  }
  return paragraphs.join('\n\n');
}

/**
 * Normalize a Slack event's `files` array into provider-neutral
 * {@link InboundFile} entries, dropping malformed items. Slack file objects
 * carry many more fields; only the ones the gateway needs survive — notably
 * `url_private_download`, which requires the bot token to fetch.
 */
export function extractSlackInboundFiles(raw: unknown): InboundFile[] {
  if (!Array.isArray(raw)) return [];
  const files: InboundFile[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.id === 'string' &&
      typeof candidate.name === 'string' &&
      typeof candidate.mimetype === 'string' &&
      typeof candidate.size === 'number' &&
      typeof candidate.url_private_download === 'string'
    ) {
      files.push({
        id: candidate.id,
        name: candidate.name,
        mimetype: candidate.mimetype,
        size: candidate.size,
        url_private_download: candidate.url_private_download,
      });
    }
  }
  return files;
}

/** Slack events delivered when `config.inbound_reactions` is enabled. */
export const SLACK_INBOUND_REACTION_EVENT_TYPES = ['reaction_added', 'reaction_removed'] as const;

export type SlackInboundReactionEventType = (typeof SLACK_INBOUND_REACTION_EVENT_TYPES)[number];

export function isSlackInboundReactionEventType(
  value: unknown
): value is SlackInboundReactionEventType {
  return (SLACK_INBOUND_REACTION_EVENT_TYPES as readonly unknown[]).includes(value);
}

/**
 * Slack emoji short names are lowercase letters, digits, and `_+-'`, with an
 * optional `::skin-tone-N` suffix. Anything else (including an absent value)
 * is rejected, so a reaction name is safe to interpolate into a prompt line.
 */
const SLACK_REACTION_NAME_SHAPE = /^[a-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/i;

export function normalizeSlackReactionName(raw: unknown): string | null {
  return typeof raw === 'string' && SLACK_REACTION_NAME_SHAPE.test(raw) ? raw : null;
}

/** Inbound surface toggles shared by the message and reaction listeners. */
export interface SlackInboundSurfaces {
  enableChannels: boolean;
  enableGroups: boolean;
  enableMpim: boolean;
  allowedChannelIds: string[] | undefined;
}

/**
 * Whether a resolved conversation type is a surface this channel listens on.
 * DMs are always on; channel-like surfaces follow their toggle and the
 * channel whitelist. An unresolved or unknown type fails closed.
 */
export function isSlackInboundSurfaceAllowed(
  channelType: string | undefined,
  channelId: string,
  surfaces: SlackInboundSurfaces
): boolean {
  const enabled =
    channelType === 'im' ||
    (channelType === 'channel' && surfaces.enableChannels) ||
    (channelType === 'group' && surfaces.enableGroups) ||
    (channelType === 'mpim' && surfaces.enableMpim);
  return (
    enabled &&
    isChannelAllowedByWhitelist(channelType as string, channelId, surfaces.allowedChannelIds)
  );
}

export function isChannelAllowedByWhitelist(
  channelType: string,
  channelId: string | undefined,
  allowedChannelIds: string[] | undefined
): boolean {
  if (channelType === 'im') return true;
  if (!allowedChannelIds || allowedChannelIds.length === 0) return true;
  return !!channelId && allowedChannelIds.includes(channelId);
}

/**
 * Whether a Slack conversation ID is a direct message (IM).
 *
 * DM conversation IDs reliably start with "D" — unlike the "C" prefix (which
 * is ambiguous between public and private channels, see the prefix-inference
 * notes in {@link SlackConnector.startListening}), "D" is never used for a
 * channel-like surface, so this is safe to use without an API round trip.
 */
export function isSlackDirectMessageId(channelId: string): boolean {
  return channelId.startsWith('D');
}

/**
 * Whether an agent-callable Slack WRITE tool (reactions, file upload) may
 * target `channelId` given this gateway channel's `allowed_channel_ids`
 * config.
 *
 * Mirrors the inbound listening whitelist ({@link isChannelAllowedByWhitelist}):
 * `allowed_channel_ids` is a channel-like-surface concept, so DMs are always
 * allowed regardless of the configured whitelist. These write tools default
 * to the calling session's own conversation (via `gateway_source`), which is
 * frequently a DM — applying the whitelist there would silently block the
 * agent from reacting to/uploading into the very conversation that summoned
 * it, the primary use case.
 */
export function isSlackWriteTargetAllowed(
  config: Record<string, unknown>,
  channelId: string
): boolean {
  const allowedChannelIds = normalizeAllowedChannelIds(config.allowed_channel_ids);
  const channelType = isSlackDirectMessageId(channelId) ? 'im' : 'channel';
  return isChannelAllowedByWhitelist(channelType, channelId, allowedChannelIds);
}

/**
 * Whether a Slack file may be downloaded through this gateway channel, given
 * the conversations the file is shared into and the channel's
 * `allowed_channel_ids` config.
 *
 * `files.info` resolves ANY file the bot can see workspace-wide, so without
 * this check a file id (from a permalink or prompt injection) would bypass the
 * whitelist that bounds every other gateway tool. Policy mirrors
 * {@link isSlackWriteTargetAllowed} per source conversation — DMs are always
 * exempt, an empty/absent whitelist allows everything — and requires at least
 * one source conversation to pass. A file with no visible source conversations
 * is only allowed when no whitelist is configured, so the whitelist fails
 * closed rather than open.
 */
export function isSlackFileSourceAllowed(
  config: Record<string, unknown>,
  sourceConversationIds: string[]
): boolean {
  const allowedChannelIds = normalizeAllowedChannelIds(config.allowed_channel_ids);
  if (allowedChannelIds.length === 0) return true;
  return sourceConversationIds.some((id) => isSlackWriteTargetAllowed(config, id));
}

/**
 * Every Slack Web API call this connector makes, bounded.
 *
 * `new WebClient(token)` takes the v7 defaults, and both of them are
 * unbounded in the ways that matter here: `timeout: 0` is an INFINITE
 * per-request deadline, and `tenRetriesInAboutThirtyMinutes` gives every
 * failure its own half-hour ladder. Between them a single unanswered
 * `chat.update` could hold a caller for thirty minutes, and nothing in Agor
 * imposed a deadline of its own — so a Slack call that never came back was
 * indistinguishable, from the outside, from a caller that had simply stopped.
 *
 * The calls this connector makes are small JSON requests, so 15s is generous
 * for one of them and `fiveRetriesInFiveMinutes` is a real ladder rather than
 * an outage. Neither is a substitute for an Agor-side operation deadline on
 * work that holds a lease — see `MCP_SLACK_SEND_TIMEOUT_MS` — because five
 * retries still take five minutes. This is the floor under everything else.
 *
 * Agor's MCP Slack card writes opt out of the ladder per call (see
 * {@link SLACK_REQUEST_TIMEOUT_METADATA_KEY}): for a write the caller has
 * already abandoned, a retry is a chance to repaint a card someone else has
 * since settled.
 *
 * Deliberately NOT applied to `SocketModeClient`: its internal client's
 * `{retries: 100, factor: 1.3}` is a RECONNECT policy for a long-lived
 * listener, not a request deadline, and its liveness is already bounded by
 * `clientPingTimeout` (5s) and `serverPingTimeout` (30s). Capping its retries
 * would turn a recoverable disconnect into a permanently dead listener.
 */
const SLACK_WEB_API_TIMEOUT_MS = 15_000;
/**
 * `@slack/web-api` is CommonJS, and tsup leaves it external, so a built entry
 * imports it through Node's ESM loader — which only sees the named exports its
 * static lexer can detect. `WebClient` is one; `retryPolicies` is not, and
 * naming it failed the daemon at link time. The default export is the whole
 * `module.exports`, so the policy is read from there. Vitest does its own CJS
 * interop and cannot observe this; `scripts/packaged-entry-import-smoke.mjs`
 * imports the built entries under plain Node and does.
 */
const { retryPolicies } = slackWebApi;
const SLACK_WEB_CLIENT_OPTIONS: WebClientOptions = {
  timeout: SLACK_WEB_API_TIMEOUT_MS,
  retryConfig: retryPolicies.fiveRetriesInFiveMinutes,
};

export class SlackConnector implements GatewayConnector {
  readonly channelType: ChannelType = 'slack';

  private web: WebClient;
  private socketMode: SocketModeClient | null = null;
  private socketLogger: SlackSdkLoggerController | null = null;
  private config: SlackConfig;
  private botUserId: string | null = null;

  /** Cache: Slack user ID → profile (email + display name, or null if unavailable). */
  private userProfileCache = new Map<
    string,
    {
      email: string | null;
      displayName: string | null;
      isBot: boolean | null;
      expiresAt: number;
      retryableLookupFailed?: boolean;
    }
  >();
  private inboundEventDedup = new Map<string, number>();

  /** Cache: Slack channel ID → channel name */
  private channelNameCache = new Map<string, { name: string | null; expiresAt: number }>();
  private static USER_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min for successful lookups
  private static USER_CACHE_ERROR_TTL_MS = 60 * 1000; // 1 min for errors (transient recovery)
  private static INBOUND_EVENT_DEDUP_TTL_MS = 5 * 60 * 1000; // Slack may send message + app_mention for one user action

  /**
   * Inbound reaction rate limiting. Each reaction becomes a prompt, so emoji
   * spam must not queue a burst of Tasks: one prompt per
   * (message, user, emoji, added/removed) per cooldown, and at most
   * INBOUND_REACTION_THREAD_MAX prompts per thread per window. Entries are
   * recorded before routing and released if routing fails or rejects, so a retried
   * delivery is not mistaken for spam.
   */
  // Connector instances belong to one tenant-owned gateway channel. Pending
  // occurrences must finish before any durable redelivery can be acknowledged.
  private inboundReactionOccurrences = new Map<string, Promise<void>>();
  private inboundReactionCooldowns = new Map<string, number>();
  private inboundReactionThreadWindows = new Map<string, number[]>();
  private static INBOUND_REACTION_COOLDOWN_MS = 60 * 1000;
  private static INBOUND_REACTION_THREAD_WINDOW_MS = 60 * 1000;
  private static INBOUND_REACTION_THREAD_MAX = 3;
  private static INBOUND_REACTION_EXCERPT_MAX_CHARS = 500;

  /**
   * Cache: Slack channel ID → channel type string (channel/group/mpim/im).
   *
   * Populated from:
   * 1. `message` events (which include reliable `channel_type`)
   * 2. `conversations.info` API calls (fallback for `app_mention` events)
   *
   * This avoids relying on the channel ID prefix (C/G/D) which is unreliable —
   * Slack private channels can have a `C` prefix.
   */
  private channelTypeCache = new Map<string, { type: string; expiresAt: number }>();
  private static CHANNEL_CACHE_TTL_MS = 30 * 60 * 1000; // 30 min
  private static CHANNEL_CACHE_ERROR_TTL_MS = 60 * 1000; // 1 min for API errors

  constructor(config: Record<string, unknown>) {
    this.config = config as unknown as SlackConfig;

    if (!this.config.bot_token) {
      throw new Error('Slack connector requires bot_token in config');
    }

    // Debug: Log token status (not the actual token!)
    // Initialization - tokens validated during startListening

    this.web = new WebClient(this.config.bot_token, SLACK_WEB_CLIENT_OPTIONS);
  }

  /**
   * Build a Slack WebClient for an arbitrary token. Isolated so connection
   * probes can construct a client for the app-level (`xapp-`) token, and so
   * tests can stub the app-token client independently of `this.web`.
   */
  protected createWebClient(token: string): WebClient {
    return new WebClient(token, SLACK_WEB_CLIENT_OPTIONS);
  }

  /**
   * A client for one card write: no retries, and a request deadline no longer
   * than the caller's. See {@link SLACK_REQUEST_TIMEOUT_METADATA_KEY}. Built per
   * send because `WebClient` takes both only at construction; cards are rare
   * enough that this costs nothing that matters.
   */
  protected createSingleAttemptWebClient(timeoutMs: number): WebClient {
    return new WebClient(this.config.bot_token, {
      timeout: Math.min(timeoutMs, SLACK_WEB_API_TIMEOUT_MS),
      retryConfig: { retries: 0 },
    });
  }

  /**
   * Best-effort probe of the configured Slack credentials and reachability.
   *
   * Probes capabilities directly rather than diffing scope-header strings:
   *   - `auth.test()` with the bot token → team + bot identity.
   *   - `apps.connections.open()` with the app-level token → Socket Mode /
   *     `connections:write` validity.
   *   - `conversations.info` on the first whitelisted channel (when any) →
   *     channel reachability.
   *
   * Slack's `missing_scope` needed/provided detail and rate-limit `Retry-After`
   * are surfaced verbatim. Never logs or returns token values.
   */
  async testConnection(): Promise<SlackTestResult> {
    const failures: SlackTestFailure[] = [];
    const notVerifiable = [...SLACK_NOT_VERIFIABLE];

    let team: SlackTestResult['team'];
    let bot: SlackTestResult['bot'];
    let botTokenValid = false;

    try {
      const authTest = await this.web.auth.test();
      if (authTest.ok) {
        botTokenValid = true;
        team = { id: authTest.team_id ?? '', name: authTest.team ?? '' };
        bot = { userId: authTest.user_id ?? '', name: authTest.user ?? '' };
      } else {
        failures.push(
          buildTestFailure('bot_token', extractSlackErrorDetail(authTest), BOT_TOKEN_ERROR_REASONS)
        );
      }
    } catch (error) {
      failures.push(
        buildTestFailure('bot_token', extractSlackErrorDetail(error), BOT_TOKEN_ERROR_REASONS)
      );
    }

    let appTokenValid: boolean;
    const appToken = this.config.app_token;
    if (!appToken) {
      appTokenValid = false;
      failures.push({
        capability: 'app_token',
        reason: 'No app-level token is configured; Socket Mode cannot connect to receive messages.',
      });
    } else {
      try {
        const appClient = this.createWebClient(appToken);
        const res = await appClient.apps.connections.open();
        if (res.ok) {
          appTokenValid = true;
        } else {
          appTokenValid = false;
          failures.push(buildTestFailure('app_token', extractSlackErrorDetail(res), {}));
        }
      } catch (error) {
        appTokenValid = false;
        failures.push(buildTestFailure('app_token', extractSlackErrorDetail(error), {}));
      }
    }

    let channelAccess: SlackTestResult['channelAccess'];
    const allowedChannelIds = normalizeAllowedChannelIds(this.config.allowed_channel_ids);
    if (allowedChannelIds.length > 0) {
      const channelId = allowedChannelIds[0];
      let channelOk = false;
      try {
        const info = await this.web.conversations.info({ channel: channelId });
        if (info.ok) {
          channelOk = true;
        } else {
          failures.push(
            buildTestFailure(
              'channel_access',
              extractSlackErrorDetail(info),
              CHANNEL_ACCESS_ERROR_REASONS
            )
          );
        }
      } catch (error) {
        failures.push(
          buildTestFailure(
            'channel_access',
            extractSlackErrorDetail(error),
            CHANNEL_ACCESS_ERROR_REASONS
          )
        );
      }
      channelAccess = [{ channelId, ok: channelOk }];
      if (allowedChannelIds.length > 1) {
        notVerifiable.push(
          `Only the first of ${allowedChannelIds.length} configured channels was probed; the rest were not checked.`
        );
      }
    } else {
      notVerifiable.push(
        'No channel whitelist is configured, so no specific channel reachability was verified.'
      );
    }

    const channelsOk = !channelAccess || channelAccess.some((c) => c.ok);
    const ok = botTokenValid && appTokenValid && channelsOk && failures.length === 0;

    return {
      ok,
      ...(team ? { team } : {}),
      ...(bot ? { bot } : {}),
      appTokenValid,
      ...(channelAccess ? { channelAccess } : {}),
      failures,
      notVerifiable,
    };
  }

  /**
   * Resolve the Slack app behind the configured bot token: `auth.test` yields
   * the bot id + team id, then `bots.info` (baseline `users:read` scope — no
   * scope beyond what every gateway channel already holds) yields the app id.
   *
   * Best-effort: any failure returns nulls rather than throwing, so the UI can
   * fall back to a generic Slack link. The result never carries token values.
   */
  async getAppInfo(): Promise<SlackAppInfo> {
    let teamId: string | null = null;
    try {
      const authTest = await this.web.auth.test();
      if (!authTest.ok) return { appId: null, teamId: null };
      teamId = authTest.team_id ?? null;
      if (!authTest.bot_id) return { appId: null, teamId };
      const botsInfo = await this.web.bots.info({ bot: authTest.bot_id });
      if (!botsInfo.ok) return { appId: null, teamId };
      return { appId: botsInfo.bot?.app_id ?? null, teamId };
    } catch {
      return { appId: null, teamId };
    }
  }

  /**
   * Look up a Slack user's email address by their user ID.
   *
   * Delegates to lookupUserProfile() and returns just the email.
   */
  async lookupUserEmail(slackUserId: string): Promise<string | null> {
    const profile = await this.lookupUserProfile(slackUserId);
    return profile.email;
  }

  /**
   * Look up a Slack user's profile (email + display name) by their user ID.
   *
   * Caches successful results for 15 minutes and errors for 1 minute
   * (so transient failures recover quickly). Evicts expired entries on
   * each call to prevent unbounded cache growth.
   *
   * Returns null profile fields (including bot identity) if unavailable.
   * Durable reactions opt into throwing on retryable lookup failures and bypassing
   * cached retryable failures so redelivery can recover immediately without
   * admitting bots.
   */
  async lookupUserProfile(
    slackUserId: string,
    retryOnFailure = false
  ): Promise<{ email: string | null; displayName: string | null; isBot: boolean | null }> {
    const now = Date.now();

    // Evict expired entries to prevent unbounded growth
    for (const [key, entry] of this.userProfileCache) {
      if (entry.expiresAt <= now) this.userProfileCache.delete(key);
    }

    const cached = this.userProfileCache.get(slackUserId);
    if (cached && cached.expiresAt > now && !(retryOnFailure && cached.retryableLookupFailed)) {
      return { email: cached.email, displayName: cached.displayName, isBot: cached.isBot };
    }

    try {
      const result = await this.web.users.info({ user: slackUserId });
      const email = result.user?.profile?.email ?? null;
      const isBot = result.user?.is_bot ?? null;
      const displayName =
        result.user?.profile?.display_name ||
        result.user?.profile?.real_name ||
        result.user?.real_name ||
        null;

      this.userProfileCache.set(slackUserId, {
        email,
        displayName,
        isBot,
        expiresAt: now + SlackConnector.USER_CACHE_TTL_MS,
      });

      if (!email) {
        console.log(
          `[slack] User ${slackUserId} has no email (missing users:read.email scope or restricted account)`
        );
      }

      return { email, displayName, isBot };
    } catch (error) {
      console.warn(
        `[slack] Failed to look up profile for user ${slackUserId}: ${sanitizeGatewayProviderError(error)}`
      );
      // Durable reactions retry only temporary identity lookup failures, without
      // a negative cache entry hiding recovery on Slack's next retry.
      const retryable = isRetryableSlackLookupError(error);
      if (retryOnFailure && retryable) {
        this.userProfileCache.delete(slackUserId);
        throw new Error('Slack reaction user profile could not be resolved');
      }
      // Cache permanent refusals too: unknown bot identity stays fail-closed.
      this.userProfileCache.set(slackUserId, {
        email: null,
        displayName: null,
        isBot: null,
        expiresAt: now + SlackConnector.USER_CACHE_ERROR_TTL_MS,
        retryableLookupFailed: retryable,
      });
      return { email: null, displayName: null, isBot: null };
    }
  }

  /**
   * Look up a Slack user by email and return display metadata including a
   * high-resolution avatar URL. Used by Agor's admin-triggered user avatar
   * sync. Prefer image_512 for crisp large/retina rendering, falling back to
   * smaller Slack-provided variants.
   */
  async lookupUserAvatarByEmail(email: string): Promise<SlackUserAvatarProfile | null> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) throw new Error('Slack user email is required');

    const result = await this.web.users
      .lookupByEmail({ email: normalized })
      .catch((error: unknown) => {
        if (extractSlackErrorCode(error) === 'users_not_found') {
          return null;
        }
        throw slackProviderFailure('Slack API failure', error);
      });
    if (!result?.ok || !result.user?.id) {
      return null;
    }

    const profile = result.user.profile as
      | {
          email?: string;
          display_name?: string;
          real_name?: string;
          image_original?: string;
          image_1024?: string;
          image_512?: string;
          image_192?: string;
          image_72?: string;
          image_48?: string;
        }
      | undefined;

    const avatarUrl =
      profile?.image_512 ||
      profile?.image_original ||
      profile?.image_1024 ||
      profile?.image_192 ||
      profile?.image_72 ||
      profile?.image_48 ||
      null;

    return {
      slackUserId: result.user.id,
      email: profile?.email ?? normalized,
      displayName:
        profile?.display_name ||
        profile?.real_name ||
        result.user.real_name ||
        result.user.name ||
        null,
      avatarUrl,
    };
  }

  /**
   * Look up a Slack channel's name by its ID.
   *
   * Often a cache hit because resolveChannelType() populates the
   * channelNameCache when it calls conversations.info.
   * Falls back to its own conversations.info call if not cached.
   */
  async lookupChannelName(channelId: string): Promise<string | null> {
    const now = Date.now();

    // Evict expired entries
    for (const [key, entry] of this.channelNameCache) {
      if (entry.expiresAt <= now) this.channelNameCache.delete(key);
    }

    const cached = this.channelNameCache.get(channelId);
    if (cached && cached.expiresAt > now) {
      return cached.name;
    }

    try {
      const result = await this.web.conversations.info({ channel: channelId });
      const name = result.channel?.name ?? null;

      this.channelNameCache.set(channelId, {
        name,
        expiresAt: now + SlackConnector.CHANNEL_CACHE_TTL_MS,
      });

      return name;
    } catch (error) {
      console.warn(
        `[slack] Failed to look up channel name for ${channelId}: ${sanitizeGatewayProviderError(error)}`
      );
      this.channelNameCache.set(channelId, {
        name: null,
        expiresAt: now + SlackConnector.USER_CACHE_ERROR_TTL_MS,
      });
      return null;
    }
  }

  private async lookupLatestThreadReply(
    event: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const channel = typeof event.channel === 'string' ? event.channel : undefined;
    const message =
      typeof event.message === 'object' && event.message !== null
        ? (event.message as Record<string, unknown>)
        : undefined;
    const threadTs =
      (typeof message?.thread_ts === 'string' ? message.thread_ts : undefined) ??
      (typeof message?.ts === 'string' ? message.ts : undefined) ??
      (typeof event.thread_ts === 'string' ? event.thread_ts : undefined);
    const replies = Array.isArray(message?.replies)
      ? message.replies.filter((reply): reply is Record<string, unknown> => {
          return typeof reply === 'object' && reply !== null;
        })
      : [];
    const latestReplyTs =
      (typeof message?.latest_reply === 'string' ? message.latest_reply : undefined) ??
      (typeof event.latest_reply === 'string' ? event.latest_reply : undefined) ??
      [...replies]
        .reverse()
        .map((reply) => (typeof reply.ts === 'string' ? reply.ts : undefined))
        .find(Boolean);

    if (!channel || !threadTs || !latestReplyTs) return null;

    try {
      const result = await this.web.conversations.replies({
        channel,
        ts: threadTs,
        oldest: latestReplyTs,
        inclusive: true,
        limit: 1,
      });
      const reply =
        result.messages?.find((candidate) => candidate.ts === latestReplyTs) ??
        result.messages?.[0] ??
        null;
      if (!reply) return null;
      return {
        ...reply,
        channel,
        thread_ts: typeof reply.thread_ts === 'string' ? reply.thread_ts : threadTs,
        team: event.team,
      };
    } catch (error) {
      console.warn(
        `[slack] Failed to fetch latest thread reply for message_replied event: ${sanitizeGatewayProviderError(error)}`
      );
      return null;
    }
  }

  private shouldProcessInboundEventOnce(
    channel: string | undefined,
    ts: string | undefined
  ): boolean {
    if (!channel || !ts) return true;

    const now = Date.now();
    for (const [key, expiresAt] of this.inboundEventDedup) {
      if (expiresAt <= now) this.inboundEventDedup.delete(key);
    }

    const key = `${channel}:${ts}`;
    if (this.inboundEventDedup.has(key)) return false;
    this.inboundEventDedup.set(key, now + SlackConnector.INBOUND_EVENT_DEDUP_TTL_MS);
    return true;
  }

  private evictInboundReactionLimits(now: number): void {
    for (const [key, expiresAt] of this.inboundReactionCooldowns) {
      if (expiresAt <= now) this.inboundReactionCooldowns.delete(key);
    }
    const windowStart = now - SlackConnector.INBOUND_REACTION_THREAD_WINDOW_MS;
    for (const [threadId, times] of this.inboundReactionThreadWindows) {
      const live = times.filter((time) => time > windowStart);
      if (live.length === 0) this.inboundReactionThreadWindows.delete(threadId);
      else this.inboundReactionThreadWindows.set(threadId, live);
    }
  }

  private isInboundReactionCoolingDown(key: string): boolean {
    this.evictInboundReactionLimits(Date.now());
    return this.inboundReactionCooldowns.has(key);
  }

  /**
   * Admit one reaction against both limits, or return null when either is
   * exhausted. The returned function releases the admission (used when
   * routing fails or rejects so Slack's redelivery is not rate limited).
   */
  private admitInboundReaction(key: string, threadId: string): (() => void) | null {
    const now = Date.now();
    this.evictInboundReactionLimits(now);
    const times = this.inboundReactionThreadWindows.get(threadId) ?? [];
    if (
      this.inboundReactionCooldowns.has(key) ||
      times.length >= SlackConnector.INBOUND_REACTION_THREAD_MAX
    ) {
      return null;
    }
    this.inboundReactionCooldowns.set(key, now + SlackConnector.INBOUND_REACTION_COOLDOWN_MS);
    this.inboundReactionThreadWindows.set(threadId, [...times, now]);
    return () => {
      if (
        this.inboundReactionCooldowns.get(key) ===
        now + SlackConnector.INBOUND_REACTION_COOLDOWN_MS
      ) {
        this.inboundReactionCooldowns.delete(key);
      }
      const current = this.inboundReactionThreadWindows.get(threadId);
      if (!current) return;
      const index = current.indexOf(now);
      if (index !== -1) current.splice(index, 1);
      if (current.length === 0) this.inboundReactionThreadWindows.delete(threadId);
    };
  }

  /**
   * Resolve a reacted message to its thread root and a short excerpt.
   *
   * Reaction events only carry the reacted message's channel and ts, which
   * may be a thread root, a reply, or a standalone message. The message's own
   * `thread_ts` identifies the thread (absent on a standalone message, whose
   * ts is its own thread root). Returns { status: 'unavailable', retryable } when
   * Slack cannot be read; callers must not assume a reply is a root and split
   * the per-thread budget.
   */
  private async lookupReactedMessage(
    channel: string,
    ts: string
  ): Promise<
    | { status: 'resolved'; threadTs: string; text: string | null }
    | { status: 'unavailable'; retryable: boolean }
  > {
    try {
      const result = await this.web.conversations.replies({
        channel,
        ts,
        oldest: ts,
        inclusive: true,
        limit: 2,
      });
      const messages = result.messages ?? [];
      const target = messages.find((message) => message.ts === ts);
      if (target) {
        return {
          status: 'resolved',
          threadTs: typeof target.thread_ts === 'string' ? target.thread_ts : ts,
          text:
            typeof target.text === 'string'
              ? target.text.slice(0, SlackConnector.INBOUND_REACTION_EXCERPT_MAX_CHARS)
              : null,
        };
      }
      // Only the thread parent came back: the reacted message is one of its replies.
      const parent = messages[0];
      const parentTs =
        typeof parent?.thread_ts === 'string'
          ? parent.thread_ts
          : typeof parent?.ts === 'string'
            ? parent.ts
            : undefined;
      return parentTs
        ? { status: 'resolved', threadTs: parentTs, text: null }
        : { status: 'unavailable', retryable: false };
    } catch (error) {
      console.warn(
        `[slack] Failed to resolve reacted message thread: ${sanitizeGatewayProviderError(error)}`
      );
      const retryable = isRetryableSlackLookupError(error);
      return { status: 'unavailable', retryable };
    }
  }

  /**
   * Route one `reaction_added` / `reaction_removed` event.
   *
   * Reactions are a mapped-thread-only signal: the connector applies the same
   * surface and whitelist filters as messages, drops the bot's own reactions,
   * and rate limits; the gateway then drops any reaction whose thread is not
   * already mapped to a session and applies the usual identity/authority
   * checks. Acknowledgement follows the message path's rules.
   */
  private async handleInboundReactionEvent(args: {
    body: Record<string, unknown>;
    ack: () => Promise<void>;
    eventType: SlackInboundReactionEventType;
    callback: GatewayInboundCallback;
    options: GatewayListenerOptions;
    surfaces: SlackInboundSurfaces;
  }): Promise<void> {
    if (!args.options.durableEventIdempotency) {
      return this.processInboundReactionEvent(args);
    }
    const event = (args.body.event ?? {}) as Record<string, unknown>;
    // event_id is stable across Slack retries. If absent, the provider event
    // timestamp plus its payload identifies the same occurrence.
    const occurrence =
      typeof args.body.event_id === 'string'
        ? args.body.event_id
        : typeof event.event_ts === 'string'
          ? JSON.stringify([args.body.team_id, args.eventType, event])
          : undefined;
    const pending = occurrence ? this.inboundReactionOccurrences.get(occurrence) : undefined;
    if (pending) {
      await pending;
      await args.ack();
      return;
    }
    const processing = this.processInboundReactionEvent({ ...args, ack: async () => {} });
    if (occurrence) this.inboundReactionOccurrences.set(occurrence, processing);
    try {
      await processing;
      await args.ack();
    } finally {
      if (occurrence) this.inboundReactionOccurrences.delete(occurrence);
    }
  }

  private async processInboundReactionEvent(args: {
    body: Record<string, unknown>;
    ack: () => Promise<void>;
    eventType: SlackInboundReactionEventType;
    callback: GatewayInboundCallback;
    options: GatewayListenerOptions;
    surfaces: SlackInboundSurfaces;
  }): Promise<void> {
    const { body, ack, eventType, callback, options, surfaces } = args;
    let acknowledged = false;
    if (!options.durableEventIdempotency) {
      await ack();
      acknowledged = true;
    }

    let routed = false;
    let releaseAdmission: (() => void) | null = null;
    try {
      const event = (body.event ?? {}) as Record<string, unknown>;
      const item =
        typeof event.item === 'object' && event.item !== null
          ? (event.item as Record<string, unknown>)
          : undefined;
      const reactingUser = typeof event.user === 'string' ? event.user : undefined;
      const reaction = normalizeSlackReactionName(event.reaction);
      const channel = typeof item?.channel === 'string' ? item.channel : undefined;
      const itemTs = typeof item?.ts === 'string' ? item.ts : undefined;
      if (item?.type !== 'message' || !reactingUser || !reaction || !channel || !itemTs) {
        return;
      }
      // Without a verified bot identity the bot's own reactions (including
      // those agents add through the reaction tools) cannot be told apart.
      if (!this.botUserId || reactingUser === this.botUserId) {
        return;
      }

      const channelType = await this.resolveChannelType(channel, undefined);
      if (!isSlackInboundSurfaceAllowed(channelType, channel, surfaces)) {
        return;
      }

      const action = eventType === 'reaction_added' ? 'added' : 'removed';
      const cooldownKey = `${channel}:${itemTs}:${reactingUser}:${reaction}:${action}`;
      if (this.isInboundReactionCoolingDown(cooldownKey)) {
        console.debug(
          `[slack] Skipping rate-limited reaction event=${eventType} channel=${channel} ts=${itemTs}`
        );
        return;
      }

      const profile = await this.lookupUserProfile(reactingUser, options.durableEventIdempotency);
      // Verify human identity before spending a thread lookup on another bot.
      if (profile.isBot !== false) return;
      const reacted = await this.lookupReactedMessage(channel, itemTs);
      if (reacted.status === 'unavailable') {
        // No root means no reliable thread budget. Only transient failures
        // warrant redelivery; missing messages and permanent refusals are dropped.
        if (options.durableEventIdempotency && reacted.retryable) {
          throw new Error('Slack reaction thread could not be resolved');
        }
        return;
      }
      const threadTs = reacted.threadTs;
      const threadId = `${channel}-${threadTs}`;
      releaseAdmission = this.admitInboundReaction(cooldownKey, threadId);
      if (!releaseAdmission) {
        console.debug(
          `[slack] Skipping rate-limited reaction event=${eventType} thread=${threadId}`
        );
        return;
      }

      const firstAuthorization = Array.isArray(body.authorizations)
        ? (body.authorizations[0] as { team_id?: unknown } | undefined)
        : undefined;
      const slackTeamId =
        typeof body.team_id === 'string'
          ? body.team_id
          : typeof firstAuthorization?.team_id === 'string'
            ? firstAuthorization.team_id
            : undefined;
      const itemUser = typeof event.item_user === 'string' ? event.item_user : undefined;
      const eventTs = typeof event.event_ts === 'string' ? event.event_ts : undefined;
      const slackChannelName = channelType !== 'im' ? await this.lookupChannelName(channel) : null;

      console.log(
        `[slack] Accepted inbound reaction: event=${eventType} thread=${threadId} channel_type=${channelType} user=${reactingUser}`
      );

      routed = true;
      const outcome = await callback({
        providerEventId: eventTs
          ? `slack:reaction:${slackTeamId ?? 'unknown'}:${channel}:${itemTs}:${reactingUser}:${reaction}:${action}:${eventTs}`
          : typeof body.event_id === 'string'
            ? `slack:event:${body.event_id}`
            : undefined,
        threadId,
        text: `:${reaction}:`,
        userId: reactingUser,
        timestamp: eventTs ?? new Date().toISOString(),
        metadata: {
          channel,
          channel_type: channelType,
          slack_user_id: reactingUser,
          ...(slackTeamId ? { slack_team_id: slackTeamId } : {}),
          slack_bot_user_id: this.botUserId,
          slack_thread_ts: threadTs,
          slack_is_thread_reply: threadTs !== itemTs,
          // A reaction is never a mention; the gateway admits it only into
          // an already-mapped thread.
          slack_has_mention: false,
          slack_event_type: eventType,
          ...(typeof body.event_id === 'string' ? { slack_event_id: body.event_id } : {}),
          slack_reaction: reaction,
          slack_reaction_item_ts: itemTs,
          ...(itemUser ? { slack_reaction_item_user_id: itemUser } : {}),
          ...(reacted?.text ? { slack_reaction_item_text: reacted.text } : {}),
          ...(profile.email ? { slack_user_email: profile.email } : {}),
          ...(profile.displayName ? { slack_user_name: profile.displayName } : {}),
          ...(slackChannelName ? { slack_channel_name: slackChannelName } : {}),
          ...(this.config.align_slack_users ? { align_slack_users: true } : {}),
        },
      });
      if (outcome?.accepted === false) releaseAdmission();
      releaseAdmission = null;
      if (!acknowledged) {
        await ack();
        acknowledged = true;
      }
    } finally {
      releaseAdmission?.();
      if (!routed && !acknowledged) await ack();
    }
  }

  /**
   * Cache a known channel type from a trusted source (e.g. `message` event with explicit `channel_type`).
   */
  private cacheChannelType(channelId: string, type: string): void {
    this.channelTypeCache.set(channelId, {
      type,
      expiresAt: Date.now() + SlackConnector.CHANNEL_CACHE_TTL_MS,
    });
  }

  /**
   * Resolve the Slack channel type for a given channel ID.
   *
   * Resolution order:
   * 1. Explicit `channel_type` from the event (trusted, used by `message` events)
   * 2. In-memory cache (populated from prior `message` events or API calls)
   * 3. `conversations.info` API call (cached on success)
   * 4. Channel ID prefix inference (last resort, unreliable for private channels)
   */
  private async resolveChannelType(
    channelId: string,
    eventChannelType: string | undefined
  ): Promise<string | undefined> {
    // 1. Explicit channel_type from event — always trust it and cache for later
    if (eventChannelType) {
      this.cacheChannelType(channelId, eventChannelType);
      return eventChannelType;
    }

    // 2. Check cache (populated from message events or prior API calls)
    const now = Date.now();

    // Evict expired entries to prevent unbounded growth
    for (const [key, entry] of this.channelTypeCache) {
      if (entry.expiresAt <= now) this.channelTypeCache.delete(key);
    }

    const cached = this.channelTypeCache.get(channelId);
    if (cached) {
      return cached.type;
    }

    // 3. Call conversations.info API
    try {
      const result = await this.web.conversations.info({ channel: channelId });
      if (result.ok && result.channel) {
        const ch = result.channel;
        let resolvedType: string;
        if (ch.is_im) {
          resolvedType = 'im';
        } else if (ch.is_mpim) {
          resolvedType = 'mpim';
        } else if (ch.is_private || ch.is_group) {
          resolvedType = 'group';
        } else {
          resolvedType = 'channel';
        }
        this.cacheChannelType(channelId, resolvedType);

        // Also cache channel name to avoid a second conversations.info call
        // from lookupChannelName() later in the same message path.
        if (ch.name) {
          this.channelNameCache.set(channelId, {
            name: ch.name,
            expiresAt: now + SlackConnector.CHANNEL_CACHE_TTL_MS,
          });
        }

        return resolvedType;
      }
    } catch (error) {
      console.warn(
        `[slack] conversations.info failed for ${channelId}: ${sanitizeGatewayProviderError(error)}`
      );
      // Cache the error briefly so we don't hammer the API
      // Fall through to prefix inference
    }

    // 4. Last resort: prefix inference for unambiguous prefixes only.
    // IMPORTANT: C-prefix is NOT used — private channels can have C-prefix,
    // and misclassifying them as public would recreate the original bug (#826).
    // G → group and D → DM are reliable inferences.
    const prefix = channelId.charAt(0);
    let inferredType: string | undefined;
    if (prefix === 'G') {
      inferredType = 'group';
    } else if (prefix === 'D') {
      inferredType = 'im';
    }
    if (inferredType) {
      console.warn(`[slack] Using prefix inference for channel ${channelId} → ${inferredType}`);
      // Short TTL for prefix-inferred types
      this.channelTypeCache.set(channelId, {
        type: inferredType,
        expiresAt: now + SlackConnector.CHANNEL_CACHE_ERROR_TTL_MS,
      });
    } else {
      console.warn(
        `[slack] Cannot determine channel type for ${channelId} (API failed, prefix ambiguous)`
      );
    }
    return inferredType;
  }

  /**
   * Send a message to a Slack thread.
   *
   * If `blocks` is provided (produced by {@link formatMessage}), it is sent as
   * the rich payload and `text` becomes the notification/fallback string. If
   * Slack rejects the blocks payload with a known block-validation error
   * (e.g. `invalid_blocks`), the call retries once as text-only so a
   * structural quirk in the generated blocks never drops the agent's
   * response on the floor.
   */
  async sendMessage(req: {
    threadId: string;
    text: string;
    blocks?: unknown[];
    metadata?: Record<string, unknown>;
  }): Promise<string> {
    const { channel, thread_ts } = parseThreadId(req.threadId);
    const blocks = req.blocks && req.blocks.length > 0 ? (req.blocks as KnownBlock[]) : undefined;
    const updateTs =
      typeof req.metadata?.slack_update_ts === 'string' ? req.metadata.slack_update_ts : undefined;
    const requestedMessageMetadata = req.metadata?.slack_message_metadata as
      | { event_type?: unknown; event_payload?: { delivery_id?: unknown } }
      | undefined;
    const requestedEventType = requestedMessageMetadata?.event_type;
    const requestTimeoutMs = req.metadata?.[SLACK_REQUEST_TIMEOUT_METADATA_KEY];
    const web =
      typeof requestTimeoutMs === 'number' &&
      Number.isFinite(requestTimeoutMs) &&
      requestTimeoutMs > 0
        ? this.createSingleAttemptWebClient(Math.ceil(requestTimeoutMs))
        : this.web;
    const messageMetadata =
      typeof requestedEventType === 'string' &&
      SLACK_AGOR_MESSAGE_METADATA_EVENT_TYPE_SET.has(requestedEventType) &&
      typeof requestedMessageMetadata?.event_payload?.delivery_id === 'string' &&
      requestedMessageMetadata.event_payload.delivery_id.length <= 128
        ? {
            event_type: requestedEventType,
            event_payload: {
              delivery_id: requestedMessageMetadata.event_payload.delivery_id,
            },
          }
        : undefined;

    const send = (withBlocks: boolean) => {
      const base = {
        channel,
        text: req.text,
        ...(withBlocks && blocks ? { blocks } : {}),
        unfurl_links: false,
        unfurl_media: false,
      };

      if (updateTs) {
        return web.chat.update({
          ...base,
          ts: updateTs,
        });
      }

      return web.chat.postMessage({
        ...base,
        thread_ts,
        ...(messageMetadata ? { metadata: messageMetadata } : {}),
      });
    };

    let result: Awaited<ReturnType<typeof send>>;
    try {
      result = await send(true);
    } catch (err) {
      const code = extractSlackErrorCode(err);
      if (blocks && code && BLOCK_PAYLOAD_ERRORS.has(code)) {
        console.warn(`[slack] Block payload rejected (${code}); retrying as text-only`);
        result = await send(false);
      } else {
        throw slackProviderFailure('Slack API failure', err);
      }
    }

    if (!result.ok || !result.ts) {
      const code = extractSlackErrorCode(result);
      if (blocks && code && BLOCK_PAYLOAD_ERRORS.has(code)) {
        console.warn(`[slack] Block payload rejected (${code}); retrying as text-only`);
        const retry = await send(false);
        if (!retry.ok || !retry.ts) {
          throw slackProviderFailure('Slack API error', retry.error ?? 'unknown error');
        }
        return retry.ts;
      }
      console.error(
        `[slack] Message send failed: ${sanitizeGatewayProviderError(result.error ?? 'unknown error')}`
      );
      throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
    }

    return result.ts;
  }

  async findMessageByMetadata(req: {
    threadId: string;
    eventType: string;
    payloadKey: string;
    payloadValue: string;
    limit?: number;
  }): Promise<string | undefined> {
    const { channel, thread_ts } = parseThreadId(req.threadId);
    if (!isSlackWriteTargetAllowed(this.config as unknown as Record<string, unknown>, channel)) {
      throw new Error(`Slack channel ${channel} is outside the configured allowlist`);
    }
    try {
      const result = await this.web.conversations.replies({
        channel,
        ts: thread_ts,
        limit: Math.min(Math.max(req.limit ?? 100, 1), 100),
        include_all_metadata: true,
      });
      if (!result.ok) return undefined;
      for (const message of result.messages ?? []) {
        const metadata = message.metadata as
          | { event_type?: unknown; event_payload?: Record<string, unknown> }
          | undefined;
        if (
          metadata?.event_type === req.eventType &&
          metadata.event_payload?.[req.payloadKey] === req.payloadValue &&
          typeof message.ts === 'string'
        ) {
          return message.ts;
        }
      }
      return undefined;
    } catch (error) {
      throw slackProviderFailure('Slack metadata reconciliation failed', error);
    }
  }

  /**
   * Send directly to a Slack channel or thread. Used for proactive outbound
   * emits where no gateway thread_session_map exists yet.
   */
  async sendSlackMessage(req: {
    channel: string;
    text: string;
    blocks?: unknown[];
    thread_ts?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ ts: string; channel: string; thread_ts: string; permalink?: string | null }> {
    const blocks = req.blocks && req.blocks.length > 0 ? (req.blocks as KnownBlock[]) : undefined;
    const send = (withBlocks: boolean) =>
      this.web.chat.postMessage({
        channel: req.channel,
        text: req.text,
        ...(withBlocks && blocks ? { blocks } : {}),
        ...(req.thread_ts ? { thread_ts: req.thread_ts } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });

    let result: Awaited<ReturnType<typeof send>>;
    try {
      result = await send(true);
    } catch (err) {
      const code = extractSlackErrorCode(err);
      if (blocks && code && BLOCK_PAYLOAD_ERRORS.has(code)) {
        console.warn(`[slack] Block payload rejected (${code}); retrying direct send as text-only`);
        result = await send(false);
      } else {
        throw slackProviderFailure('Slack API failure', err);
      }
    }

    if (!result.ok || !result.ts) {
      const code = extractSlackErrorCode(result);
      if (blocks && code && BLOCK_PAYLOAD_ERRORS.has(code)) {
        const retry = await send(false);
        if (!retry.ok || !retry.ts) {
          throw slackProviderFailure('Slack API error', retry.error ?? 'unknown error');
        }
        result = retry;
      } else {
        throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
      }
    }

    const sentTs = result.ts;
    if (!sentTs) {
      throw new Error('Slack API error: missing message timestamp');
    }
    let permalink: string | null = null;
    try {
      const link = await this.web.chat.getPermalink({ channel: req.channel, message_ts: sentTs });
      permalink = link.ok ? (link.permalink ?? null) : null;
    } catch {
      permalink = null;
    }

    return {
      ts: sentTs,
      channel: req.channel,
      thread_ts: req.thread_ts ?? sentTs,
      permalink,
    };
  }

  /**
   * Provider-neutral direct-send adapter. Target resolution and Slack write
   * allowlisting live here; GatewayService retains authorization, audit, and
   * outbound seed orchestration.
   */
  async sendDirectMessage(req: {
    target: string;
    text: string;
    blocks?: unknown[];
    threadId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{
    messageId: string;
    platformChannelId: string;
    platformThreadId: string;
    permalink?: string | null;
    metadata: Record<string, unknown>;
  }> {
    const parsedTarget = parseSlackOutboundTarget(req.target);
    let resolvedChannel: string;
    const resolvedTargetMetadata: Record<string, unknown> = {
      target: req.target,
      target_kind: parsedTarget.kind,
    };
    if (parsedTarget.kind === 'channel_id') {
      resolvedChannel = parsedTarget.channel as string;
    } else if (parsedTarget.kind === 'channel_name') {
      const resolved = await this.resolveChannelByName(parsedTarget.name as string);
      resolvedChannel = resolved.channel;
      resolvedTargetMetadata.resolved_channel_id = resolved.channel;
      resolvedTargetMetadata.resolved_channel_name = resolved.name;
    } else {
      const resolved = await this.openDmByEmail(parsedTarget.email as string);
      resolvedChannel = resolved.channel;
      resolvedTargetMetadata.resolved_channel_id = resolved.channel;
      resolvedTargetMetadata.resolved_user_id = resolved.user_id;
    }
    if (
      !isSlackWriteTargetAllowed(this.config as unknown as Record<string, unknown>, resolvedChannel)
    ) {
      throw new Error(
        `Gateway outbound denied: target ${req.target} resolves to Slack conversation ${resolvedChannel}, which is not in this gateway channel's allowed_channel_ids whitelist.`
      );
    }
    const threadTs = req.threadId
      ? req.threadId.includes('-')
        ? parseThreadId(req.threadId).thread_ts
        : req.threadId
      : undefined;
    const sent = await this.sendSlackMessage({
      channel: resolvedChannel,
      text: req.text,
      blocks: req.blocks,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      metadata: { ...(req.metadata ?? {}), ...resolvedTargetMetadata },
    });
    const platformThreadId = `${sent.channel}-${sent.thread_ts || sent.ts}`;
    return {
      messageId: sent.ts,
      platformChannelId: sent.channel,
      platformThreadId,
      permalink: sent.permalink,
      metadata: resolvedTargetMetadata,
    };
  }

  /** Add an emoji reaction to a Slack message. */
  async addReaction(req: { channel: string; timestamp: string; name: string }): Promise<void> {
    const result = await this.web.reactions.add({
      channel: req.channel,
      timestamp: req.timestamp,
      name: req.name,
    });
    if (!result.ok) {
      throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
    }
  }

  /** Remove an emoji reaction from a Slack message. */
  async removeReaction(req: { channel: string; timestamp: string; name: string }): Promise<void> {
    const result = await this.web.reactions.remove({
      channel: req.channel,
      timestamp: req.timestamp,
      name: req.name,
    });
    if (!result.ok) {
      throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
    }
  }

  /**
   * Upload a file to a Slack channel or thread via `files.uploadV2`.
   *
   * Cast to a minimal local shape because `@slack/web-api`'s `uploadV2`
   * argument type is a discriminated union that doesn't narrow cleanly over
   * a conditionally-spread object, and its declared result is a bare
   * `WebAPICallResult`. At runtime `uploadV2` runs getUploadURLExternal →
   * upload → completeUploadExternal and returns `{ ok, files: completion }`,
   * where each `completion` entry is a whole `files.completeUploadExternal`
   * response: the uploaded files sit one level down, at `files[i].files[j]`.
   * completeUploadExternal returns only id and title, so `permalink` is
   * usually null (fetching it would need `files:read`, which `file_upload`
   * does not grant).
   */
  async uploadFile(req: {
    channel: string;
    threadTs?: string;
    file: NodeJS.ReadableStream | Buffer;
    filename: string;
    comment?: string;
  }): Promise<{ id: string; permalink: string | null; name: string }> {
    type UploadedFile = { id?: string; permalink?: string; name?: string; title?: string };
    const files = this.web.files as unknown as {
      uploadV2: (args: Record<string, unknown>) => Promise<{
        ok?: boolean;
        error?: string;
        files?: Array<{ files?: UploadedFile[] }>;
      }>;
    };
    const result = await files.uploadV2({
      channel_id: req.channel,
      file: req.file,
      filename: req.filename,
      ...(req.threadTs ? { thread_ts: req.threadTs } : {}),
      ...(req.comment ? { initial_comment: req.comment } : {}),
    });
    if (!result.ok) {
      throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
    }
    const uploaded = result.files?.[0]?.files?.[0];
    if (!uploaded?.id) {
      throw new Error('Slack API error: upload response missing file id');
    }
    return {
      id: uploaded.id,
      permalink: uploaded.permalink ?? null,
      name: uploaded.name ?? uploaded.title ?? req.filename,
    };
  }

  /**
   * Fetch a Slack file's metadata (including its bot-token-authenticated
   * `url_private_download`) via `files.info`. The returned {@link InboundFile}
   * is for server-side download plumbing only — callers exposing file data to
   * agents must strip the URL (see {@link SlackHistoryFile}).
   * `sourceConversationIds` preserves where the file is shared
   * (channels + groups + ims) so the gateway can enforce its
   * `allowed_channel_ids` whitelist ({@link isSlackFileSourceAllowed});
   * it must not be exposed to agents either.
   */
  async getFileInfo(fileId: string): Promise<SlackFileInfo> {
    const result = await this.web.files.info({ file: fileId });
    if (!result.ok) {
      throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
    }
    const [file] = extractSlackInboundFiles([result.file]);
    if (!file) {
      throw new Error(`Slack files.info returned no downloadable file for ${fileId}`);
    }
    const raw = result.file as { channels?: unknown; groups?: unknown; ims?: unknown };
    const sourceConversationIds = [raw.channels, raw.groups, raw.ims].flatMap((ids) =>
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
    );
    return { file, sourceConversationIds };
  }

  /** Resolve a Slack channel by its human name (with or without #). */
  async resolveChannelByName(name: string): Promise<{ channel: string; name: string }> {
    const normalized = name.replace(/^#/, '').trim().toLowerCase();
    if (!normalized) throw new Error('Slack channel name is required');

    let cursor: string | undefined;
    do {
      const result = await this.web.conversations.list({
        types: 'public_channel,private_channel',
        limit: 1000,
        ...(cursor ? { cursor } : {}),
      });

      if (!result.ok) {
        throw slackProviderFailure('Slack API error', result.error ?? 'unknown error');
      }

      const channels = (result.channels ?? []) as Array<{
        id?: string;
        name?: string;
        name_normalized?: string;
        is_archived?: boolean;
      }>;
      const match = channels.find((channel) => {
        if (channel.is_archived) return false;
        return (channel.name_normalized ?? channel.name ?? '').toLowerCase() === normalized;
      });
      if (match?.id) {
        return { channel: match.id, name: match.name ?? normalized };
      }

      cursor = result.response_metadata?.next_cursor || undefined;
    } while (cursor);

    throw new Error(`Slack channel not found: #${normalized}`);
  }

  /** Resolve a Slack user email to a DM channel with that user. */
  async openDmByEmail(email: string): Promise<{ channel: string; user_id: string }> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) throw new Error('Slack user email is required');

    const userResult = await this.web.users.lookupByEmail({ email: normalized });
    if (!userResult.ok || !userResult.user?.id) {
      throw new Error(`Slack user lookup failed: ${userResult.error ?? 'user_not_found'}`);
    }

    const dmResult = await this.web.conversations.open({ users: userResult.user.id });
    if (!dmResult.ok || !dmResult.channel?.id) {
      throw new Error(`Slack DM open failed: ${dmResult.error ?? 'unknown error'}`);
    }

    return { channel: dmResult.channel.id, user_id: userResult.user.id };
  }

  /**
   * Shared pagination + normalization loop behind {@link fetchThreadHistory}
   * and {@link fetchChannelHistory}. Collects up to `req.limit` normalized
   * messages in the order the Slack API returns pages, over-fetching raw pages
   * when bot messages are filtered out.
   */
  private async collectHistoryMessages(
    fetchPage: (page: { limit: number; cursor?: string }) => Promise<{
      ok?: boolean;
      error?: string;
      messages?: unknown[];
      has_more?: boolean;
      response_metadata?: { next_cursor?: string };
    }>,
    req: Pick<SlackThreadHistoryRequest, 'limit' | 'includeBotMessages' | 'triggerTs'>,
    errorLabel: string
  ): Promise<{ messages: SlackThreadHistoryMessage[]; hasMore: boolean }> {
    const requestedLimit = Math.min(Math.max(req.limit ?? 50, 1), 200);
    const messages: SlackThreadHistoryMessage[] = [];
    let cursor: string | undefined;
    let hasMore = false;

    do {
      const rawLimit = req.includeBotMessages
        ? requestedLimit
        : Math.min(Math.max(requestedLimit * 4, requestedLimit), 200);
      let result: Awaited<ReturnType<typeof fetchPage>>;
      try {
        result = await fetchPage({ limit: rawLimit, ...(cursor ? { cursor } : {}) });
      } catch (error) {
        throw slackProviderFailure(errorLabel, error);
      }

      if (!result.ok) {
        throw slackProviderFailure(errorLabel, result.error ?? 'unknown error');
      }

      const rawMessages = (result.messages ?? []) as Array<Record<string, unknown>>;
      let stoppedAtRequestedLimitWithMoreRaw = false;
      for (let i = 0; i < rawMessages.length; i++) {
        const raw = rawMessages[i];
        if (!raw) continue;
        const ts = typeof raw.ts === 'string' ? raw.ts : undefined;
        if (!ts) continue;
        const botId = typeof raw.bot_id === 'string' ? raw.bot_id : undefined;
        const subtype = typeof raw.subtype === 'string' ? raw.subtype : undefined;
        const isBot = !!botId || subtype === 'bot_message';
        if (isBot && !req.includeBotMessages) continue;

        const userId = typeof raw.user === 'string' ? raw.user : undefined;
        let userName: string | undefined;
        if (userId) {
          const profile = await this.lookupUserProfile(userId);
          userName = profile.displayName ?? undefined;
        }
        const botProfile = raw.bot_profile as Record<string, unknown> | undefined;
        const botName =
          typeof botProfile?.name === 'string'
            ? botProfile.name
            : typeof raw.username === 'string'
              ? raw.username
              : undefined;
        const actorLabel = userName ?? botName ?? userId ?? botId ?? 'unknown';
        const topLevelText = typeof raw.text === 'string' ? raw.text : '';
        // Integrations often post with no top-level text; read those
        // messages from their blocks and attachments instead.
        const text =
          topLevelText.trim() !== ''
            ? topLevelText
            : [slackBlocksText(raw.blocks), slackAttachmentsText(raw.attachments)]
                .filter((part) => part !== '')
                .join('\n\n') || topLevelText;
        const files = extractSlackInboundFiles(raw.files).map(({ id, name, mimetype, size }) => ({
          id,
          name,
          mimetype,
          size,
        }));
        messages.push({
          ts,
          iso_time: slackTsToIso(ts),
          ...(userId ? { user_id: userId } : {}),
          ...(userName ? { user_name: userName } : {}),
          actor_label: actorLabel,
          text,
          is_bot: isBot,
          is_trigger: req.triggerTs === ts,
          is_mention: this.botUserId ? text.includes(`<@${this.botUserId}>`) : false,
          ...(files.length > 0 ? { files } : {}),
        });
        if (messages.length >= requestedLimit) {
          stoppedAtRequestedLimitWithMoreRaw = i < rawMessages.length - 1;
          break;
        }
      }

      cursor = result.response_metadata?.next_cursor || undefined;
      hasMore = result.has_more === true || !!cursor || stoppedAtRequestedLimitWithMoreRaw;
    } while (!req.includeBotMessages && messages.length < requestedLimit && cursor);

    return { messages: messages.slice(0, requestedLimit), hasMore };
  }

  async fetchThreadHistory(req: SlackThreadHistoryRequest): Promise<SlackThreadHistoryResult> {
    const { channel, thread_ts } = parseThreadId(req.threadId);
    const { messages, hasMore } = await this.collectHistoryMessages(
      (page) =>
        this.web.conversations.replies({
          channel,
          ts: thread_ts,
          limit: page.limit,
          ...(page.cursor ? { cursor: page.cursor } : {}),
          ...(req.oldestTs ? { oldest: req.oldestTs } : {}),
          ...(req.latestTs ? { latest: req.latestTs } : {}),
          ...(req.inclusive !== undefined ? { inclusive: req.inclusive } : {}),
        }),
      req,
      'Slack thread history error'
    );

    return {
      threadId: req.threadId,
      channel,
      thread_ts,
      messages,
      has_more: hasMore,
    };
  }

  /**
   * Optional provider-neutral adapter for the gateway catch-up seam. Keep the
   * established Slack method above untouched: MCP history tools and the legacy
   * Slack prompt policy continue to use its exact result shape and limits.
   */
  async fetchProviderHistory(
    req: GatewayProviderHistoryRequest
  ): Promise<GatewayProviderHistoryResult> {
    const history = await this.fetchThreadHistory({
      threadId: req.threadId,
      ...(req.afterProviderCursor ? { oldestTs: req.afterProviderCursor } : {}),
      latestTs: req.throughProviderCursor,
      inclusive: true,
      limit: 200,
      // Preserve the established Slack mention catch-up policy: bot messages
      // are not added to the provider-neutral adapter either.
      includeBotMessages: false,
      triggerTs: req.triggerProviderCursor,
    });
    const messages = req.afterProviderCursor
      ? history.messages.filter(
          (message) => compareSlackHistoryCursor(message.ts, req.afterProviderCursor!) > 0
        )
      : history.messages;
    return {
      threadId: history.threadId,
      complete: history.has_more !== true,
      messages: messages.map((message) => ({
        providerMessageId: message.ts,
        timestamp: message.iso_time,
        actorLabel: message.actor_label,
        text: message.text,
        isBot: message.is_bot,
        isSystem: false,
        isRich: (message.files?.length ?? 0) > 0,
        isTrigger: message.is_trigger,
        isMention: message.is_mention,
      })),
    };
  }

  /**
   * Fetch recent messages from a whole Slack conversation (not just one
   * thread). Enforces the channel's `allowed_channel_ids` whitelist when one
   * is configured. Slack returns newest-first pages, so `limit` selects the
   * most recent matching messages; the result is reversed into chronological
   * order for transcript-style consumption.
   */
  async fetchChannelHistory(req: SlackChannelHistoryRequest): Promise<SlackChannelHistoryResult> {
    const allowedChannelIds = normalizeAllowedChannelIds(this.config.allowed_channel_ids);
    if (allowedChannelIds.length > 0 && !allowedChannelIds.includes(req.channelId)) {
      throw new Error(
        `Slack channel ${req.channelId} is not in this gateway channel's allowed_channel_ids whitelist.`
      );
    }

    const { messages, hasMore } = await this.collectHistoryMessages(
      (page) =>
        this.web.conversations.history({
          channel: req.channelId,
          limit: page.limit,
          ...(page.cursor ? { cursor: page.cursor } : {}),
          ...(req.oldestTs ? { oldest: req.oldestTs } : {}),
          ...(req.latestTs ? { latest: req.latestTs } : {}),
          ...(req.inclusive !== undefined ? { inclusive: req.inclusive } : {}),
        }),
      req,
      'Slack channel history error'
    );
    messages.reverse();

    return {
      channel: req.channelId,
      messages,
      has_more: hasMore,
    };
  }

  async startStream(req: {
    threadId: string;
    text?: string;
    recipientUserId?: string;
    recipientTeamId?: string;
  }): Promise<string> {
    const { channel, thread_ts } = parseThreadId(req.threadId);
    const chat = this.web.chat as unknown as {
      startStream: (
        args: Record<string, unknown>
      ) => Promise<{ ok?: boolean; ts?: string; error?: string }>;
    };
    const result = await chat.startStream({
      channel,
      thread_ts,
      markdown_text: req.text?.trim() ? req.text : ' ',
      ...(req.recipientUserId ? { recipient_user_id: req.recipientUserId } : {}),
      ...(req.recipientTeamId ? { recipient_team_id: req.recipientTeamId } : {}),
    });
    if (!result.ok || !result.ts) {
      throw slackProviderFailure('Slack stream start error', result.error ?? 'unknown error');
    }
    return result.ts;
  }

  async appendStream(req: { threadId: string; ts: string; text: string }): Promise<void> {
    const { channel } = parseThreadId(req.threadId);
    const chat = this.web.chat as unknown as {
      appendStream: (args: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string }>;
    };
    const result = await chat.appendStream({
      channel,
      ts: req.ts,
      markdown_text: req.text,
    });
    if (!result.ok) {
      throw slackProviderFailure('Slack stream append error', result.error ?? 'unknown error');
    }
  }

  async stopStream(req: { threadId: string; ts: string; text?: string }): Promise<void> {
    const { channel } = parseThreadId(req.threadId);
    const chat = this.web.chat as unknown as {
      stopStream: (args: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string }>;
    };
    const result = await chat.stopStream({
      channel,
      ts: req.ts,
      ...(req.text ? { markdown_text: req.text } : {}),
    });
    if (!result.ok) {
      throw slackProviderFailure('Slack stream stop error', result.error ?? 'unknown error');
    }
  }

  async deleteMessage(req: { threadId: string; messageId: string }): Promise<void> {
    const { channel } = parseThreadId(req.threadId);
    const result = await this.web.chat.delete({
      channel,
      ts: req.messageId,
    });
    if (!result.ok) {
      throw slackProviderFailure('Slack delete error', result.error ?? 'unknown error');
    }
  }

  async setThreadStatus(req: {
    threadId: string;
    status: string;
    loadingMessages?: string[];
    iconEmoji?: string;
  }): Promise<void> {
    const { channel, thread_ts } = parseThreadId(req.threadId);
    const web = this.web as unknown as {
      assistant?: {
        threads?: {
          setStatus?: (args: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string }>;
        };
      };
      apiCall?: (
        method: string,
        args: Record<string, unknown>
      ) => Promise<{ ok?: boolean; error?: string }>;
    };
    const args = {
      channel_id: channel,
      thread_ts,
      status: req.status,
      ...(req.loadingMessages?.length ? { loading_messages: req.loadingMessages } : {}),
      ...(req.iconEmoji ? { icon_emoji: req.iconEmoji } : {}),
    };
    const result = web.assistant?.threads?.setStatus
      ? await web.assistant.threads.setStatus(args)
      : await web.apiCall?.('assistant.threads.setStatus', args);
    if (!result?.ok) {
      throw slackProviderFailure('Slack assistant status error', result?.error ?? 'unknown error');
    }
  }

  /**
   * Start listening for inbound messages via Socket Mode
   *
   * Requires app_token in config. Filters messages based on config:
   * - Direct messages (always enabled)
   * - Public channels (if enable_channels = true)
   * - Private channels (if enable_groups = true)
   * - Group DMs (if enable_mpim = true)
   * - Explicit mention requirement for channel-like conversations
   * - Channel whitelist (if allowed_channel_ids is set)
   */
  async startListening(
    callback: GatewayInboundCallback,
    options: GatewayListenerOptions = {}
  ): Promise<void> {
    if (!this.config.app_token) {
      throw new GatewayListenerError(
        'slack_app_token_missing',
        'permanent',
        'Configure a Slack app-level token with connections:write.'
      );
    }

    // Validate the bot token before constructing Socket Mode. A listener without
    // a bot identity cannot enforce mentions safely and must not partially start.
    let botMentionPattern: RegExp | null = null;
    let botMentionReplacePattern: RegExp | null = null;
    try {
      const authTest = await this.web.auth.test();
      this.botUserId = authTest.user_id as string;
      // Precompile regex patterns for performance
      botMentionPattern = new RegExp(`<@${this.botUserId}>`);
      botMentionReplacePattern = new RegExp(`<@${this.botUserId}>\\s*`, 'g');
    } catch (error) {
      const code = extractSlackErrorDetail(error).code;
      if (
        code &&
        [
          'invalid_auth',
          'not_authed',
          'token_revoked',
          'token_expired',
          'account_inactive',
          'missing_scope',
          'no_permission',
        ].includes(code)
      ) {
        throw new GatewayListenerError(
          'slack_bot_token_invalid',
          'permanent',
          'Replace the Slack bot token and verify the required bot scopes.'
        );
      }
      throw new GatewayListenerError(
        'slack_api_unavailable',
        'transient',
        'Slack is unavailable; Agor will retry automatically.'
      );
    }

    const socketLogger = createSlackSdkLoggerController();
    // Deliberately WITHOUT `clientOptions`, unlike every WebClient this
    // connector builds (see SLACK_WEB_CLIENT_OPTIONS).
    //
    // Do not "tidy this up" by giving it the bounded policy for consistency.
    // SocketModeClient defaults its internal client to `{retries: 100,
    // factor: 1.3}`, and that is a RECONNECT policy for a long-lived
    // listener, not a per-request deadline: disconnects are regular and
    // expected in Socket Mode, so those retries are how the listener comes
    // back. Capping them converts a recoverable disconnect into a permanently
    // dead listener — the channel simply stops receiving messages, with no
    // error anyone is watching.
    //
    // Its liveness is already bounded, by mechanisms of its own: a 5s
    // `clientPingTimeout` and a 30s `serverPingTimeout`, either of which
    // triggers a reconnect. It does not need, and must not be given, the
    // request deadline the Web API clients take.
    const socketMode = new SocketModeClient({
      appToken: this.config.app_token,
      logger: socketLogger.logger,
    });
    this.socketLogger = socketLogger;
    this.socketMode = socketMode;

    // Read config options (with defaults matching UI)
    const enableChannels = this.config.enable_channels ?? false;
    const enableGroups = this.config.enable_groups ?? false;
    const enableMpim = this.config.enable_mpim ?? false;
    // Slack gateway now treats channel/group/MPIM mentions as the only trigger.
    // The legacy require_mention=false and allow_thread_replies_without_mention
    // knobs are intentionally ignored for channel-like conversations; ordinary
    // thread replies are picked up via catch-up the next time the bot is mentioned.
    const requireMention = true;

    // Normalize allowed_channel_ids to string[] (handle malformed config)
    let allowedChannelIds: string[] | undefined;
    if (this.config.allowed_channel_ids) {
      if (Array.isArray(this.config.allowed_channel_ids)) {
        allowedChannelIds = this.config.allowed_channel_ids.filter(
          (id): id is string => typeof id === 'string'
        );
      } else if (typeof this.config.allowed_channel_ids === 'string') {
        // Handle case where config was persisted as string instead of array
        allowedChannelIds = [this.config.allowed_channel_ids];
      } else {
        console.warn(
          '[slack] Invalid allowed_channel_ids config (not array or string). Ignoring whitelist.'
        );
        allowedChannelIds = undefined;
      }
    }

    // Handle incoming Slack events
    socketMode.on('slack_event', async ({ type, body, ack }) => {
      // Event received - process based on type

      // Handle both 'message' events (DMs, threads) and 'app_mention' events (channel mentions)
      if (type !== 'events_api') {
        await ack();
        return;
      }

      const eventType = body?.event?.type;
      if (isSlackInboundReactionEventType(eventType)) {
        if (this.config.inbound_reactions !== true) {
          await ack();
          return;
        }
        await this.handleInboundReactionEvent({
          body,
          ack,
          eventType,
          callback,
          options,
          surfaces: { enableChannels, enableGroups, enableMpim, allowedChannelIds },
        });
        return;
      }
      if (eventType !== 'message' && eventType !== 'app_mention') {
        await ack();
        return;
      }

      // Preserve standalone behavior: Socket Mode was historically acked
      // before user/profile lookups and routing. Distributed mode deliberately
      // withholds accepted-event acknowledgement until the durable callback.
      let acknowledged = false;
      if (!options.durableEventIdempotency) {
        await ack();
        acknowledged = true;
      }

      // Ignore paths are acknowledged in finally. Accepted messages are
      // acknowledged only after the gateway callback durably completes; if it
      // fails, Slack may redeliver and the provider-event key reconciles it.
      let routed = false;
      try {
        let event = body.event;
        // Existing apps may still subscribe to all channel messages.
        // Reject them before logging, cache scans, or Slack API calls. This is a
        // negative-only fast path: C/G distinguish channel-like surfaces from
        // DMs, never public from private. Accepted events still resolve their
        // actual type and pass the source/allowlist checks below.
        const knownChannelLike =
          event.channel_type === 'channel' ||
          event.channel_type === 'group' ||
          event.channel_type === 'mpim' ||
          (!event.channel_type && /^[CG]/.test(event.channel ?? ''));
        if (eventType === 'message' && knownChannelLike) {
          // message_replied is parent bookkeeping, not a command occurrence.
          // Addressed channel replies arrive separately as app_mention events.
          return;
        }
        const slackTeamId =
          typeof event.team === 'string'
            ? event.team
            : typeof body.team_id === 'string'
              ? body.team_id
              : Array.isArray(body.authorizations) &&
                  typeof body.authorizations[0]?.team_id === 'string'
                ? body.authorizations[0].team_id
                : undefined;
        console.log(
          `[slack] Processing ${eventType} event - channel: ${event.channel}, channel_type: ${event.channel_type}`
        );

        // Skip bot messages to avoid loops
        if (event.bot_id || event.subtype === 'bot_message') {
          return;
        }

        // Skip message edits, deletes, and other subtypes — only handle new messages
        // Note: app_mention events don't have subtypes
        if (eventType === 'message' && event.subtype) {
          if (event.subtype === 'message_replied') {
            const replyEvent = await this.lookupLatestThreadReply(event);
            if (!replyEvent) {
              console.log(
                `[slack] Skipping message_replied event without fetchable latest reply channel=${event.channel ?? '(none)'} ts=${event.ts ?? '(none)'}`
              );
              return;
            }
            event = {
              ...replyEvent,
              type: 'message',
              channel_type: event.channel_type,
            };
            console.log(
              `[slack] Resolved message_replied event to latest reply thread_ts=${event.thread_ts ?? '(none)'} ts=${event.ts ?? '(none)'}`
            );
          } else if (event.subtype === 'file_share' && this.config.ingest_files === true) {
            // Messages with uploaded files arrive as subtype `file_share` rather
            // than a plain message. When file ingestion is enabled, treat them
            // as normal new messages so the attachments (and any accompanying
            // text) reach the gateway.
          } else {
            console.debug(
              `[slack] Skipping message subtype=${event.subtype} user=${event.user ?? '(none)'} thread_ts=${event.thread_ts ?? '(none)'} ts=${event.ts ?? '(none)'}`
            );
            return;
          }
        }

        // Skip bot replies resolved from message_replied events to avoid loops.
        if (event.bot_id || event.subtype === 'bot_message') {
          console.debug(
            `[slack] Skipping resolved bot message subtype=${event.subtype ?? '(none)'} thread_ts=${event.thread_ts ?? '(none)'} ts=${event.ts ?? '(none)'}`
          );
          return;
        }

        // Resolve channel type early — needed for both dedup and filtering.
        // Uses cache (populated from prior message events) + conversations.info fallback.
        // This replaces the unreliable channel ID prefix inference that misclassified
        // private channels with C-prefix as public channels.
        const channelType = event.channel
          ? await this.resolveChannelType(event.channel, event.channel_type)
          : undefined;

        // IMPORTANT: Prevent duplicate processing
        // When a bot is mentioned, Slack sends BOTH 'app_mention' and 'message' events.
        // This happens for top-level messages AND thread replies.
        //
        // Strategy:
        // - Use `app_mention` as the only trigger for channel-like Slack surfaces.
        //   Slack `message` events include thread bookkeeping (`message_replied`) and
        //   can carry root-message text from the originally mentioned message.
        // - Use `message` events for direct messages, where Slack does not dispatch
        //   app_mention events.
        // - Skip `app_mention` events where the mention is only inside code blocks.
        const isThreadReply = !!event.thread_ts;
        const isChannelLikeMessage =
          channelType === 'channel' || channelType === 'group' || channelType === 'mpim';

        if (isChannelLikeMessage && eventType !== 'app_mention') {
          console.debug(
            `[slack] Skipping non-app_mention event in channel-like conversation type=${eventType} channel=${event.channel} ts=${event.ts}`
          );
          return;
        }

        // CRITICAL: Prevent duplicates in channel-like conversations when bot ID unavailable.
        // Since channel-like conversations always require mentions, prefer app_mention
        // when we cannot verify mentions in raw message events.
        if (isChannelLikeMessage && !botMentionPattern) {
          if (eventType === 'message' && requireMention) {
            // Can't detect mentions - let app_mention handle (which Slack guarantees is a mention)
            return;
          }
        }

        if (isChannelLikeMessage && botMentionPattern) {
          const mentionOutsideCodeBlock = hasActiveMention(event.text ?? '', botMentionPattern);

          if (eventType === 'app_mention' && !mentionOutsideCodeBlock) {
            // app_mention fired but the mention is only inside a code block.
            // Skip — the parallel message event will handle it as a non-mention
            // (correctly rejected).
            return;
          }
        }

        // Channel type filtering based on config. Fail closed when channel type
        // cannot be resolved; otherwise unknown channel-like messages could be
        // mistaken for DMs and bypass mention enforcement.
        if (!channelType) {
          console.warn(`[slack] Cannot determine channel_type for channel=${event.channel}`);
          return;
        }
        if (channelType === 'im') {
          // Direct messages are always allowed
        } else if (channelType === 'channel' && !enableChannels) {
          return; // Public channels not enabled
        } else if (channelType === 'group' && !enableGroups) {
          return; // Private channels not enabled
        } else if (channelType === 'mpim' && !enableMpim) {
          return; // Group DMs not enabled
        } else if (
          channelType !== 'im' &&
          channelType !== 'channel' &&
          channelType !== 'group' &&
          channelType !== 'mpim'
        ) {
          console.warn(`[slack] Unknown channel_type="${channelType}"`);
          return;
        }

        // Channel whitelist governs channel-like surfaces only; DMs always pass.
        if (!isChannelAllowedByWhitelist(channelType, event.channel, allowedChannelIds)) {
          return;
        }

        // Mention requirement handling
        let messageText = event.text ?? '';
        let hasMention = false;
        const allowedViaThreadReplyException = false;

        const requiresExplicitMention = channelType !== 'im';
        if (requireMention && requiresExplicitMention) {
          if (!botMentionPattern || !botMentionReplacePattern) {
            // app_mention events are inherently mentions (Slack guarantees this).
            if (eventType === 'app_mention') {
              hasMention = true;
            } else {
              console.warn(
                '[slack] Cannot enforce mention requirement (bot user ID not available). Rejecting message event.'
              );
              return;
            }
          } else {
            hasMention = hasActiveMention(messageText, botMentionPattern);
            if (!hasMention) {
              return;
            }
            messageText = messageText.replace(botMentionReplacePattern, '').trim();
          }
        } else if (botMentionPattern && botMentionReplacePattern) {
          hasMention = hasActiveMention(messageText, botMentionPattern);
          if (hasMention) {
            messageText = messageText.replace(botMentionReplacePattern, '').trim();
          }
        }

        if (
          !options.durableEventIdempotency &&
          !this.shouldProcessInboundEventOnce(event.channel, event.ts)
        ) {
          console.log(
            `[slack] Skipping duplicate inbound event type=${eventType} channel=${event.channel} ts=${event.ts}`
          );
          return;
        }

        const threadId = event.thread_ts
          ? `${event.channel}-${event.thread_ts}`
          : `${event.channel}-${event.ts}`;

        console.log(
          `[slack] Accepted inbound message: thread=${threadId} channel_type=${channelType} user=${event.user}`
        );

        // Resolve Slack user profile (email + display name)
        let slackUserEmail: string | null = null;
        let slackUserDisplayName: string | null = null;
        if (event.user) {
          // Always look up profile for context injection; email is needed
          // for user alignment but display name is useful regardless.
          const profile = await this.lookupUserProfile(event.user);
          slackUserEmail = profile.email;
          slackUserDisplayName = profile.displayName;
        }

        // Resolve channel name for context injection
        let slackChannelName: string | null = null;
        if (event.channel && channelType !== 'im') {
          slackChannelName = await this.lookupChannelName(event.channel);
        }

        const inboundFiles =
          this.config.ingest_files === true ? extractSlackInboundFiles(event.files) : [];

        routed = true;
        await callback({
          providerEventId:
            typeof event.channel === 'string' && typeof event.ts === 'string'
              ? `slack:message:${slackTeamId ?? 'unknown'}:${event.channel}:${event.ts}`
              : typeof body.event_id === 'string'
                ? `slack:event:${body.event_id}`
                : undefined,
          threadId,
          text: messageText,
          userId: event.user ?? 'unknown',
          timestamp: event.ts ?? new Date().toISOString(),
          ...(inboundFiles.length > 0 ? { files: inboundFiles } : {}),
          metadata: {
            channel: event.channel,
            channel_type: channelType,
            ...(event.user ? { slack_user_id: event.user } : {}),
            ...(slackTeamId ? { slack_team_id: slackTeamId } : {}),
            requires_mapping_verification: allowedViaThreadReplyException,
            ...(this.botUserId ? { slack_bot_user_id: this.botUserId } : {}),
            ...(typeof event.ts === 'string' ? { slack_message_ts: event.ts } : {}),
            ...(typeof event.thread_ts === 'string'
              ? { slack_thread_ts: event.thread_ts }
              : typeof event.ts === 'string'
                ? { slack_thread_ts: event.ts }
                : {}),
            slack_is_thread_reply: isThreadReply,
            slack_has_mention: hasMention,
            slack_event_type: eventType,
            ...(typeof body.event_id === 'string' ? { slack_event_id: body.event_id } : {}),
            ...(slackUserEmail ? { slack_user_email: slackUserEmail } : {}),
            ...(slackUserDisplayName ? { slack_user_name: slackUserDisplayName } : {}),
            ...(slackChannelName ? { slack_channel_name: slackChannelName } : {}),
            // Signal that user alignment was attempted so the gateway can
            // reject (instead of silently falling back to channel owner)
            // when the email couldn't be resolved.
            ...(this.config.align_slack_users ? { align_slack_users: true } : {}),
          },
        });
        if (!acknowledged) {
          await ack();
          acknowledged = true;
        }
      } finally {
        if (!routed && !acknowledged) await ack();
      }
    });

    try {
      await socketMode.start();
      socketLogger.setLifecycleState(
        this.socketMode === socketMode && this.socketLogger === socketLogger ? 'active' : 'stopped'
      );
    } catch (error) {
      socketLogger.setLifecycleState('stopped');
      if (this.socketLogger === socketLogger) this.socketLogger = null;
      if (this.socketMode === socketMode) this.socketMode = null;
      const code =
        typeof error === 'object' && error !== null
          ? `${String((error as { code?: unknown }).code ?? '')} ${String(
              (error as { data?: { error?: unknown } }).data?.error ?? ''
            )}`
          : '';
      if (/invalid_auth|not_authed|token_revoked|account_inactive/i.test(code)) {
        throw new GatewayListenerError(
          'slack_app_token_invalid',
          'permanent',
          'Replace the Slack app-level token and verify connections:write.'
        );
      }
      throw new GatewayListenerError(
        'slack_socket_unavailable',
        'transient',
        'Slack Socket Mode is unavailable; Agor will retry automatically.'
      );
    }
  }

  /**
   * Stop Socket Mode listener
   */
  async stopListening(): Promise<void> {
    const socketMode = this.socketMode;
    const socketLogger = this.socketLogger;
    if (socketMode) {
      socketLogger?.setLifecycleState('stopping');
      try {
        await socketMode.disconnect();
      } finally {
        socketLogger?.setLifecycleState('stopped');
        if (this.socketLogger === socketLogger) this.socketLogger = null;
        if (this.socketMode === socketMode) this.socketMode = null;
      }
    }
  }

  /**
   * Convert markdown to a Slack outbound payload.
   *
   * Returns `{ text, blocks? }`. `text` is the mrkdwn fallback used for
   * notifications and clients that don't render Block Kit; `blocks` is set
   * when the message contains tables that can benefit from Slack's native
   * markdown/table blocks.
   */
  formatMessage(markdown: string): OutboundPayload {
    return markdownToSlackPayload(markdown);
  }
}
