/**
 * Query Builder for Claude Agent SDK
 *
 * Handles query setup, configuration, and session initialization.
 * Manages MCP server configuration, resume/fork/spawn logic, and working directory validation.
 */

import * as fs from 'node:fs/promises';
import { loadManagedAgenticToolSdk } from '@agor/core/agentic-integrations';
import { shortId } from '@agor/core/db';
import { validateDirectory } from '@agor/core/lib/validation';
import {
  renderAgorSessionIdentity,
  renderAgorSystemPrompt,
} from '@agor/core/templates/session-context';
import {
  hasPrescribedMCPAuthHeader,
  mergeMCPRemoteHeaders,
} from '@agor/core/tools/mcp/http-headers';
import type {
  MCPRuntimeRefreshRequest,
  MCPRuntimeReprojection,
  MCPServer,
  PromptOrigin,
  ToolPermission,
} from '@agor/core/types';
import { isGatewaySession, MCP_CLIENT_HINT_HEADER, MCP_CLIENT_HINTS } from '@agor/core/types';
import type * as ClaudeSdk from '@anthropic-ai/claude-agent-sdk';
import { McpAuthDiagnosticAccumulator } from '../../diagnostics/mcp-auth-diagnostic-accumulator.js';

type PermissionMode = ClaudeSdk.PermissionMode;
type Options = ClaudeSdk.Options;

import {
  AGOR_MCP_SERVER_NAME,
  getMcpServersForSession,
  listMcpToolsWithPermission,
  MCPSignInNoticeCollector,
  PERMISSIONS_BLOCKED_WITHOUT_PROMPT,
  resolveScopedMCPAuthHeaders,
  sanitizeMCPExternalError,
} from '@agor/core/mcp';
import { getDaemonUrl } from '../../config.js';
import type {
  BranchRepository,
  MCPOAuthAuthHeadersRepository,
  MCPServerRepository,
  MessagesRepository,
  RepoRepository,
  SessionMCPServerRepository,
  SessionRepository,
  UsersRepository,
} from '../../db/feathers-repositories.js';
import type { PermissionService } from '../../permissions/permission-service.js';
import type { MCPServersConfig, SessionID, TaskID } from '../../types.js';
import { resolveExecutorWorkingDirectory } from '../../user-runtime-paths.js';
import { resolveContextUserId } from '../base/context-user.js';
import type { MessagesService, SessionsPatchClient, TasksService } from '../base/index.js';
import { createMcpToolPermissionHook } from '../base/mcp-tool-permission-hook.js';
import {
  buildMcpToolPermissionIndex,
  EMPTY_MCP_TOOL_PERMISSION_INDEX,
  mcpToolNameAliasesForServer,
  mcpToolNameAliasesForTool,
} from '../base/mcp-tool-permissions.js';
import { createCanUseToolCallback } from '../base/permission-hooks.js';
import { AgorSetupError, sanitizeClaudeExecutionError } from './claude-error.js';
import { CLAUDE_CODE_DISALLOWED_TOOLS, CLAUDE_CODE_TODO_TOOLS } from './constants.js';
import { DEFAULT_CLAUDE_MODEL } from './models.js';

export function formatListForLog(items: string[], maxItems = 5): string {
  if (items.length <= maxItems) {
    return items.join(', ');
  }
  return `${items.slice(0, maxItems).join(', ')} +${items.length - maxItems} more`;
}

/**
 * Log prompt start with context
 */
function logPromptStart(sessionId: SessionID) {
  console.log(`🤖 Prompting Claude for session ${shortId(sessionId)}...`);
}

export interface QuerySetupDeps {
  sessionsRepo: SessionRepository;
  reposRepo?: RepoRepository;
  messagesRepo?: MessagesRepository;
  apiKey?: string;
  sessionMCPRepo?: SessionMCPServerRepository;
  mcpServerRepo?: MCPServerRepository;
  mcpOAuthAuthHeadersRepo?: MCPOAuthAuthHeadersRepository;
  permissionService?: PermissionService;
  tasksService?: TasksService;
  sessionsService?: SessionsPatchClient;
  messagesService?: MessagesService;
  branchesRepo?: BranchRepository;
  usersRepo?: UsersRepository;
  permissionLocks: Map<SessionID, Promise<void>>;
  mcpEnabled?: boolean;
}

/**
 * Setup and configure query for Claude Agent SDK
 * Handles session loading, CWD resolution, MCP configuration, and resume/fork/spawn logic
 */
/**
 * Type for Claude SDK Query object - an AsyncGenerator with interrupt() method
 * Note: We use `any` for the iterator type because the SDK returns complex union types
 * that include user messages, assistant messages, stream events, results, etc.
 * The actual runtime type is validated by SDKMessageProcessor.
 */
export interface InterruptibleQuery {
  interrupt(): Promise<void>;
  setMcpServers(
    servers: Record<string, ClaudeSdk.McpServerConfig>
  ): Promise<ClaudeSdk.McpSetServersResult>;
  getContextUsage(): Promise<import('@agor/core/sdk').SDKControlGetContextUsageResponse>;
  /**
   * Signal that post-result control requests (like getContextUsage) are done.
   * This releases the held AsyncIterable, allowing the SDK to close stdin.
   * Must be called after the result event is fully processed.
   */
  releaseInput(): void;
  /**
   * Finalize the Query. The SDK Query's own `return()` runs `cleanup()` FIRST —
   * closing the transport/stdin — and only then delegates to the inner message
   * generator's `return()`. Closing the transport is what resolves an
   * outstanding `next()` read, so this (unlike `[Symbol.asyncIterator]().return()`,
   * which is serialized behind that pending read) is the correct teardown when a
   * held read never settles on its own. Bounded by callers because
   * `cleanup()` awaits the subprocess exit.
   */
  return(value?: unknown): Promise<IteratorResult<unknown>>;
  // biome-ignore lint/suspicious/noExplicitAny: SDK returns complex union of message types
  [Symbol.asyncIterator](): AsyncIterator<any>;
}

function replaceMcpPermissionIndex(
  target: { byServer: Map<string, ReadonlyMap<string, ToolPermission>> },
  servers: MCPServer[]
): void {
  target.byServer.clear();
  for (const [name, tools] of buildMcpToolPermissionIndex(servers).byServer) {
    target.byServer.set(name, tools);
  }
}

function projectedClaudeMcpConfig(servers: MCPServer[], alwaysLoad: boolean): MCPServersConfig {
  const config: MCPServersConfig = {};
  for (const server of servers) {
    if (server.name === AGOR_MCP_SERVER_NAME || server.transport !== 'http' || !server.url)
      continue;
    config[server.name] = {
      type: 'http',
      url: server.url,
      headers: server.headers,
      ...(alwaysLoad ? { alwaysLoad: true } : {}),
    };
  }
  return config;
}

/**
 * Where a resumed query looked for its transcript. Kept for diagnostics when the
 * CLI reports the conversation missing: the id is the only way back to it.
 */
export interface ClaudeResumeTarget {
  sdkSessionId: string;
  /** Set when the query forked the parent's conversation instead of resuming its own. */
  forkedFromSessionId?: SessionID;
  /** The CLI keys transcripts by working directory, so a moved branch path hides them. */
  cwd: string;
}

export async function setupQuery(
  sessionId: SessionID,
  prompt: string,
  deps: QuerySetupDeps,
  options: {
    taskId?: TaskID;
    permissionMode?: PermissionMode;
    resume?: boolean;
    abortController?: AbortController;
    promptOrigin?: PromptOrigin;
  } = {}
): Promise<{
  query: InterruptibleQuery;
  resolvedModel: string;
  getStderrMetadata: () => { hasStderr: boolean; byteLength: number };
  refreshMcp?: (request: MCPRuntimeRefreshRequest) => Promise<MCPRuntimeReprojection>;
  /** The saved conversation this query asked the CLI to resume, if any. */
  resumeTarget?: ClaudeResumeTarget;
}> {
  const { taskId, permissionMode, resume = true, abortController, promptOrigin } = options;

  const session = await deps.sessionsRepo.findById(sessionId);
  if (!session) {
    throw new AgorSetupError(`Session not found: ${sessionId}`);
  }
  const shouldBlockOnMcpStartup = isGatewaySession(session);

  // Determine which user's context to use for environment variables and API
  // keys: the task creator (prompter) when known, else the session owner.
  const contextUserId = await resolveContextUserId({
    session,
    taskId,
    tasksService: deps.tasksService,
  });

  // Determine model to use (session config or default)
  // `[1m]` is a first-class Claude Code model-selection suffix. Keep it on
  // the SDK model option so Claude Code can apply provider/account entitlement,
  // compaction, and routing consistently; it strips the suffix at the provider
  // boundary itself.
  const modelConfig = session.model_config;
  const model = modelConfig?.model || DEFAULT_CLAUDE_MODEL;

  // Determine CWD from branch (if session has one)
  let cwd = process.cwd();
  if (session.branch_id && deps.branchesRepo) {
    try {
      const branch = await deps.branchesRepo.findById(session.branch_id);
      if (branch) {
        cwd = resolveExecutorWorkingDirectory(branch.path);
      } else {
        console.warn(
          `⚠️  Session ${sessionId} references non-existent branch ${session.branch_id}, using process.cwd(): ${cwd}`
        );
      }
    } catch (error) {
      console.error(`❌ Failed to fetch branch ${session.branch_id}:`, error);
      console.warn(`   Falling back to process.cwd(): ${cwd}`);
    }
  } else {
    console.warn(`⚠️  Session ${sessionId} has no branch_id, using process.cwd(): ${cwd}`);
  }

  logPromptStart(sessionId);

  // Validate CWD exists before calling SDK
  try {
    await validateDirectory(cwd, 'Working directory');
    // List directory contents for debugging (helps diagnose bare repo issues)
    try {
      const files = await fs.readdir(cwd);
      const fileCount = files.length;
      const hasGit = files.includes('.git');
      const hasClaude = files.includes('.claude');
      const hasCLAUDEmd = files.includes('CLAUDE.md');
      if (fileCount === 0) {
        console.warn(`⚠️  Working directory is EMPTY - branch may be from bare repo!`);
      } else if (!hasGit) {
        console.warn(`⚠️  Working directory has no .git - not a valid branch!`);
      }
      if (!hasCLAUDEmd && !hasClaude) {
        console.warn(`⚠️  No CLAUDE.md or .claude/ directory found - SDK may not load properly`);
      }
    } catch (listError) {
      console.warn(`⚠️  Could not list directory contents:`, listError);
    }
  } catch {
    console.error('[claude.query] working_directory_unavailable');
    const branchSuffix = session.branch_id
      ? ` Session references branch ${session.branch_id} which may not be initialized.`
      : ' The branch may not be initialized.';
    throw new AgorSetupError(`Working directory for this session is unavailable.${branchSuffix}`);
  }

  // Get Claude Code path

  // Provider stderr may contain MCP URLs/headers, credentials, or reflected
  // payloads. Retain only bounded scalar metadata; raw bytes never cross this
  // callback or become available to later logging code.
  let stderrByteLength = 0;

  // Keep orientation stable; refresh identity on every query, including fork/resume.
  // Use SDK system instructions so native user slash commands remain unchanged.
  const agorSystemPrompt = await renderAgorSystemPrompt();

  const queryOptions: Record<string, unknown> = {
    cwd,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: `${agorSystemPrompt}\n\n${renderAgorSessionIdentity(sessionId)}`,
    },
    settingSources: ['user', 'project', 'local'], // Load user + project + local permissions, auto-loads CLAUDE.md
    // SDK 0.3.233+ omits task-list tools on newer model families unless the
    // embedding application opts in. Agor reads their calls for the sticky
    // task-list UI, so use the SDK's targeted opt-in rather than rolling back.
    allowedTools: [...CLAUDE_CODE_TODO_TOOLS],
    // Defensive copy — the const is readonly but the SDK option is typed `string[]`.
    disallowedTools: [...CLAUDE_CODE_DISALLOWED_TOOLS],
    model, // Use configured model or default
    // Allow access to common directories outside CWD (e.g., /tmp)
    additionalDirectories: ['/tmp', '/var/tmp'],
    // Enable token-level streaming (yields partial messages as tokens arrive)
    includePartialMessages: true,
    stderr: (data: unknown) => {
      const chunkByteLength =
        typeof data === 'string'
          ? Buffer.byteLength(data)
          : Buffer.isBuffer(data)
            ? data.length
            : 0;
      stderrByteLength = Math.min(Number.MAX_SAFE_INTEGER, stderrByteLength + chunkByteLength);
    },
  };

  // Pass AbortController to SDK for proper cancellation support
  // This is the officially supported way to stop a query mid-execution
  // See: https://platform.claude.com/docs/en/agent-sdk/typescript
  if (abortController) {
    queryOptions.abortController = abortController;
  }

  // Add permissionMode if provided, otherwise fall back to session's permission_config
  // For Claude Code sessions, the UI should pass Claude SDK permission modes directly:
  // 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
  const effectivePermissionMode = permissionMode || session.permission_config?.mode;
  if (effectivePermissionMode) {
    queryOptions.permissionMode = effectivePermissionMode;
  }

  // Configure effort level — controls reasoning depth via SDK's effort parameter
  // Matches Claude Code CLI's --effort flag (low/medium/high/max)
  const effort = session.model_config?.effort;
  if (effort) {
    queryOptions.effort = effort;
  }

  // Configure Claude Code's server-side advisor tool model when a session-level
  // override is present. Pass it through the CLI's first-class `--advisor` flag
  // (via the SDK's `extraArgs`) — NOT through the `settings` object.
  //
  // Why not `settings`: passing `settings` as an object makes the Agent SDK emit
  // `--settings '<inline JSON>'`, which the Claude CLI can materialize into a
  // CONTENT-ADDRESSED temp file at `${os.tmpdir()}/claude-settings-<hash>.json`
  // when it hands the resolved flag-settings layer to its workers. In the daemon,
  // `os.tmpdir()` resolves to the shared, sticky-bit `/tmp` (the daemon runs with
  // TMPDIR stripped), so every session with identical advisor settings targets the
  // SAME path. The first writer owns it mode 0600; later sessions — or other Unix
  // users in separate execution homes — then fail to open it with
  // `EACCES ... claude-settings-*.json`, crashing the CLI before the first message.
  // `--advisor <model>` is the CLI's dedicated, server-validated flag (Claude Code
  // >= 2.1.175) and writes no settings file, so it sidesteps the collision entirely.
  const rawAdvisorModel = session.model_config?.advisorModel?.trim();
  if (rawAdvisorModel) {
    const extraArgs = (queryOptions.extraArgs as Record<string, string | null> | undefined) ?? {};
    extraArgs.advisor = rawAdvisorModel;
    queryOptions.extraArgs = extraArgs;
  }

  // Add optional apiKey if provided
  // NOTE: Don't require API key - user may have used `claude login` (OAuth)
  // API keys are already resolved by base-executor with proper precedence (user → config → env)
  // If deps.apiKey is provided, use it directly (no need to check process.env)
  if (deps.apiKey) {
    queryOptions.apiKey = deps.apiKey;
  }

  // Handle resume, fork, and spawn cases
  if (resume) {
    // IMPORTANT DISTINCTION:
    // - FORK (forked_from_session_id) = should resume from parent SDK session with forkSession:true
    // - SPAWN (parent_session_id only) = should start FRESH, no resume, no fork

    const forkedFromSessionId = session.genealogy?.forked_from_session_id;
    const parentSessionId = session.genealogy?.parent_session_id;

    // CASE 1: Fork on first prompt (has forked_from_session_id, no sdk_session_id yet)
    if (forkedFromSessionId && !session.sdk_session_id && deps.sessionsRepo) {
      // This is a FORK - load parent's sdk_session_id and fork from it
      const parentSession = await deps.sessionsRepo.findById(forkedFromSessionId);

      if (parentSession?.sdk_session_id) {
        queryOptions.resume = parentSession.sdk_session_id;
        queryOptions.forkSession = true; // SDK will create new session ID from parent's history
      } else {
        console.warn(
          `⚠️  Parent session ${shortId(forkedFromSessionId)} has no sdk_session_id - starting fresh`
        );
      }
    }
    // CASE 1b: Spawn on first prompt (has parent_session_id but NOT forked_from_session_id)
    else if (parentSessionId && !forkedFromSessionId && !session.sdk_session_id) {
      // This is a SPAWN - start FRESH, do NOT resume from parent
      // Don't set queryOptions.resume - let it start completely fresh
    }
    // CASE 2: Normal resume (session has its own sdk_session_id)
    else if (session?.sdk_session_id) {
      // Check if MCP servers were added after session creation
      // Claude Agent SDK locks in MCP configuration at session creation time
      // If MCP servers were added later, we need to start fresh to pick them up
      let mcpServersAddedAfterCreation = false;
      if (deps.sessionMCPRepo) {
        try {
          const sessionMCPServers = await deps.sessionMCPRepo.listServersWithMetadata(
            sessionId,
            true
          );
          const sessionCreatedAt = new Date(session.created_at).getTime();
          const sessionLastUpdated = session.last_updated
            ? new Date(session.last_updated).getTime()
            : sessionCreatedAt;
          const sessionReferenceTime = Math.max(sessionCreatedAt, sessionLastUpdated);

          for (const sms of sessionMCPServers) {
            if (sms.enabled && sms.added_at > sessionReferenceTime) {
              mcpServersAddedAfterCreation = true;
              const minutesAfterReference = Math.round(
                (sms.added_at - sessionReferenceTime) / 1000 / 60
              );
              console.warn(
                `⚠️  [MCP] Server "${sms.server.name}" was added ${minutesAfterReference} minute(s) after the session last updated`
              );
              break;
            }
          }
        } catch {
          console.warn('⚠️  Failed to check MCP server timestamps');
        }
      }

      if (mcpServersAddedAfterCreation) {
        console.warn(
          `⚠️  [MCP] MCP servers were added after the last SDK sync - current session won't see them!`
        );
        console.warn(`   🔧 SOLUTION: Clearing sdk_session_id to force fresh session start`);
        console.warn(`   Previous SDK session: ${session.sdk_session_id} (will be discarded)`);

        // Clear SDK session ID to force fresh start with new MCP config
        if (deps.sessionsRepo) {
          await deps.sessionsRepo.update(sessionId, { sdk_session_id: null });
          // Update in-memory session object to match database
          session.sdk_session_id = undefined;
        }
        // Don't set queryOptions.resume - start fresh
      } else {
        // Check if session might be stale (prevents exit code 1 errors)
        const hoursSinceUpdate = session.last_updated
          ? (Date.now() - new Date(session.last_updated).getTime()) / (1000 * 60 * 60)
          : 999;

        const isLikelyStale =
          hoursSinceUpdate > 24 || // Session older than 24 hours
          !session.branch_id; // No branch = can't resume properly

        if (isLikelyStale) {
          console.warn(
            `⚠️  Resume session ${session.sdk_session_id} appears stale (${Math.round(hoursSinceUpdate)}h old) - starting fresh`
          );

          // Clear stale session ID to prevent exit code 1
          if (deps.sessionsRepo) {
            await deps.sessionsRepo.update(sessionId, { sdk_session_id: null });
          }
          // Don't set queryOptions.resume - start fresh
        } else {
          queryOptions.resume = session.sdk_session_id;
        }
      }
    }
    // CASE 3: Fresh session (no genealogy, no sdk_session_id)
    // -> queryOptions.resume not set, SDK will start fresh and return new session ID
  }

  // Configure Agor MCP server (self-access to daemon) - only if MCP is enabled.
  // Its bearer is applied over the SDK control channel before the first prompt,
  // never in `options.mcpServers`, which the SDK serializes onto the CLI's argv.
  let agorMcpServer: Record<string, unknown> | undefined;
  if (deps.mcpEnabled !== false) {
    const mcpToken = session.mcp_token;

    if (mcpToken) {
      // Get daemon URL from config
      const daemonUrl = await getDaemonUrl();

      agorMcpServer = {
        type: 'http' as const,
        url: `${daemonUrl}/mcp`,
        headers: {
          Authorization: `Bearer ${mcpToken}`,
          [MCP_CLIENT_HINT_HEADER]: MCP_CLIENT_HINTS.claude,
        },
        ...(shouldBlockOnMcpStartup ? { alwaysLoad: true } : {}),
      };
    } else {
      console.warn(
        `⚠️  No MCP token found for session ${shortId(sessionId)} - MCP tools unavailable`
      );
    }
  }

  // Whether this query will have a live approval channel back to the UI.
  // Decided up front because MCP `tool_permissions` need it: an "ask" tool with
  // nowhere to ask has to fail closed rather than silently become "allow".
  const canPromptForPermission = Boolean(
    deps.permissionService &&
      taskId &&
      deps.sessionMCPRepo &&
      deps.mcpServerRepo &&
      effectivePermissionMode !== 'bypassPermissions'
  );

  // Fetch and configure MCP servers for this session
  const mcpToolPermissions: {
    byServer: Map<string, ReadonlyMap<string, ToolPermission>>;
  } = { byServer: new Map(EMPTY_MCP_TOOL_PERMISSION_INDEX.byServer) };
  if (deps.sessionMCPRepo && deps.mcpServerRepo) {
    try {
      // Use shared MCP scoping utility
      // Pass forUserId to enable per-user OAuth token injection
      const serversWithSource = await getMcpServersForSession(
        sessionId,
        {
          sessionMCPRepo: deps.sessionMCPRepo,
          mcpServerRepo: deps.mcpServerRepo,
          mcpOAuthAuthHeadersRepo: deps.mcpOAuthAuthHeadersRepo,
          forUserId: contextUserId,
        },
        { toolFiltering: 'exclude' }
      );

      // The built-in Agor server carries this session's daemon bearer token and
      // is auto-approved by name in canUseTool. Drop any DB server claiming that
      // name before anything reads the list, so it can neither be configured nor
      // contribute permissions that would gate the genuine built-in's tools.
      const attachableServers = serversWithSource.filter(({ server }) => {
        if (server.name !== AGOR_MCP_SERVER_NAME) return true;
        console.warn(
          `   ⚠️  Skipping MCP server "${server.name}": reserved for the built-in Agor MCP server`
        );
        return false;
      });

      replaceMcpPermissionIndex(
        mcpToolPermissions,
        attachableServers.map(({ server }) => server)
      );

      if (attachableServers.length > 0) {
        // Convert to SDK format
        const mcpConfig: MCPServersConfig = {};
        const deniedTools: string[] = [];
        const authDiagnostics = new McpAuthDiagnosticAccumulator();
        const signIn = new MCPSignInNoticeCollector();

        for (const scoped of attachableServers) {
          const { server } = scoped; // Infer transport if missing (backwards compatibility)
          const transport = server.transport || (server.url ? 'sse' : 'stdio');

          // Build server config (convert 'transport' field to 'type' for Claude Code)
          const serverConfig: Record<string, unknown> = {
            type: transport,
            env: server.env,
          };
          let canAlwaysLoad =
            shouldBlockOnMcpStartup || (transport !== 'stdio' && server.auth?.type === 'oauth');

          // Add transport-specific fields
          if (transport === 'stdio') {
            serverConfig.command = server.command;
            serverConfig.args = server.args || [];
          } else {
            // http and sse both use url
            serverConfig.url = server.url;
          }

          try {
            // Pass mcpUrl for OAuth token cache lookup
            const authHeaders = await resolveScopedMCPAuthHeaders(scoped, {
              surfaceAuthorityError: true,
            });
            const missingRequiredAuth =
              transport !== 'stdio' && !hasPrescribedMCPAuthHeader(server.auth, authHeaders);
            const headers = mergeMCPRemoteHeaders({ custom: server.headers, auth: authHeaders });
            if (headers && transport !== 'stdio') {
              serverConfig.headers = headers;
            }
            if (missingRequiredAuth) {
              // Auth-backed remote server but no usable token. Track one concise summary below.
              authDiagnostics.recordUnavailable();
              canAlwaysLoad = false;
              // Without a grant, Claude Code would run its own OAuth discovery
              // and fail on Dynamic Client Registration a pre-registered client
              // never uses. Withhold it and point the agent at Agor's Connect
              // flow, which attaches the server once the grant lands.
              if (signIn.recordMissingGrant(scoped)) continue;
            }
          } catch {
            authDiagnostics.recordResolutionFailure();
            canAlwaysLoad = false;
            // Same withholding when the credential lookup itself failed.
            if (transport !== 'stdio' && signIn.recordResolutionFailure(scoped)) continue;
          }

          if (canAlwaysLoad) {
            serverConfig.alwaysLoad = true;
          }

          mcpConfig[server.name] = serverConfig;

          // Denied tools are blocked at the SDK layer as well as in canUseTool,
          // so the model is never even offered a tool the user switched off.
          // Without an approval channel an "ask" tool is unanswerable, so it
          // joins them rather than degrading to "allow".
          const blocked = canPromptForPermission
            ? (['deny'] as const)
            : PERMISSIONS_BLOCKED_WITHOUT_PROMPT;
          for (const tool of listMcpToolsWithPermission(server, blocked)) {
            // The CLI rewrites BOTH halves into the tool-name alphabet before a
            // name reaches a rule, so either half carrying punctuation would
            // never match if only the raw form were listed. Every combination is
            // emitted; a rule that matches nothing is inert.
            for (const serverAlias of new Set(mcpToolNameAliasesForServer(server.name))) {
              for (const toolAlias of new Set(mcpToolNameAliasesForTool(tool))) {
                deniedTools.push(`mcp__${serverAlias}__${toolAlias}`);
              }
            }
          }
        }

        queryOptions.mcpServers = mcpConfig;
        authDiagnostics.emitSummary('claude');
        const signInNotice = signIn.render();
        if (signInNotice) {
          const systemPrompt = queryOptions.systemPrompt as { append: string };
          systemPrompt.append = `${systemPrompt.append}\n\n${signInNotice}`;
        }
        if (deniedTools.length > 0) {
          queryOptions.disallowedTools = [
            ...(queryOptions.disallowedTools as string[]),
            ...deniedTools,
          ];
        }
      }
    } catch (error) {
      const safe = sanitizeMCPExternalError(error, { stage: 'runtime' });
      console.warn(
        `⚠️  Failed to fetch MCP servers for session category=${safe.category} type=${safe.diagnostic.type}`
      );
      // Continue without MCP servers - non-fatal error
    }
  }

  // PreToolUse runs ahead of settings.json rule matching, so this is what stops
  // a stale persisted `allow` rule from skipping an `ask` gate entirely.
  if (mcpToolPermissions.byServer.size > 0) {
    queryOptions.hooks = {
      ...(queryOptions.hooks as Record<string, unknown> | undefined),
      PreToolUse: [
        { hooks: [createMcpToolPermissionHook(mcpToolPermissions, canPromptForPermission)] },
      ],
    };
  }

  // Add canUseTool callback if permission service is available and taskId provided.
  // This enables Agor's custom permission UI (WebSocket-based) when the SDK would
  // show a prompt. Fires AFTER the SDK checks settings.json — respects user's
  // existing Claude CLI permissions.
  //
  // Skip in bypassPermissions mode: the SDK skips canUseTool there anyway, and
  // we no longer need a workaround to intercept AskUserQuestion (now disallowed).
  if (
    deps.permissionService &&
    taskId &&
    deps.sessionMCPRepo &&
    deps.mcpServerRepo &&
    effectivePermissionMode !== 'bypassPermissions'
  ) {
    queryOptions.canUseTool = createCanUseToolCallback(sessionId, taskId, {
      permissionService: deps.permissionService,
      tasksService: deps.tasksService!,
      messagesRepo: deps.messagesRepo!,
      messagesService: deps.messagesService,
      sessionsService: deps.sessionsService,
      permissionLocks: deps.permissionLocks,
      mcpServerRepo: deps.mcpServerRepo,
      sessionMCPRepo: deps.sessionMCPRepo,
      mcpToolPermissions,
    });
  }

  // Wrap the string prompt in an AsyncIterable so the SDK treats this as a
  // streaming-input query.  When a plain string is passed, the SDK sets
  // `isSingleUserTurn = true` and closes stdin right after the first result
  // event.  Even with an iterable, the SDK calls `transport.endInput()` once
  // the iterable is fully consumed (after streamInput finishes).  So we must
  // keep the iterable alive until AFTER post-result control requests like
  // `getContextUsage()` complete.
  //
  // The iterable yields the user message, then blocks on a Promise that is
  // resolved by calling `releaseInput()`.  This keeps stdin open until we
  // explicitly signal that we're done with control requests.
  let releaseInputResolve: (() => void) | undefined;
  const inputHeldPromise = new Promise<void>((resolve) => {
    releaseInputResolve = resolve;
  });

  // Every MCP server (and its credentials) is applied over the control channel
  // as one set, like a refresh, so none of it reaches the CLI argv.
  const startupMcpServers: MCPServersConfig = {
    ...((queryOptions.mcpServers as MCPServersConfig | undefined) ?? {}),
    ...(agorMcpServer ? { [AGOR_MCP_SERVER_NAME]: agorMcpServer } : {}),
  };
  delete queryOptions.mcpServers;
  // The CLI handles a pending set before the next user message, so only these hold the first turn.
  //
  // A resumed (or forked) conversation is the exception: its transcript already
  // announced every server's tools on an earlier turn. Each task is a fresh CLI
  // process, and the CLI diffs its live tool set against that transcript when
  // it takes the first message, so any server applied only after that message
  // is announced to the model as removed, then re-added seconds later — a
  // disconnect/reconnect on every prompt. Holding the first message on the full
  // set keeps the tools stable when connections succeed.
  const resumesConversation = typeof queryOptions.resume === 'string' && queryOptions.resume !== '';
  if (resumesConversation) {
    // The outer race only releases our iterable; it cannot cancel CLI startup.
    // Bound connections inside the CLI too, below the control-channel wait.
    // Copy the task-scoped executor environment; never mutate it across queries.
    queryOptions.env = { ...process.env, MCP_TIMEOUT: '8000' };
  }
  const blockingMcpServers: MCPServersConfig = resumesConversation
    ? startupMcpServers
    : Object.fromEntries(
        Object.entries(startupMcpServers).filter(
          ([name, config]) =>
            name === AGOR_MCP_SERVER_NAME ||
            (config as { alwaysLoad?: boolean }).alwaysLoad === true
        )
      );
  let refreshApplyTail: Promise<unknown> = Promise.resolve();
  const MCP_SET_SERVERS_TIMEOUT_MS = 15_000;
  // The SDK starts reading the prompt inside query(), before it returns the Query.
  let resolveQueryReady: (query: InterruptibleQuery) => void = () => {};
  const queryReady = new Promise<InterruptibleQuery>((resolve) => {
    resolveQueryReady = resolve;
  });
  const applyStartupMcpServers = async (servers: MCPServersConfig): Promise<void> => {
    if (Object.keys(servers).length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const query = await queryReady;
      // Observe the provider result even if our wait expires first. A slow
      // unrelated server must not hide a later Agor connection failure.
      const providerApply = query
        .setMcpServers(servers as unknown as Record<string, ClaudeSdk.McpServerConfig>)
        .then((result) => {
          if (result.errors[AGOR_MCP_SERVER_NAME]) {
            console.warn(
              '⚠️  [executor.mcp] event=agor_mcp_connect_failed - Agor MCP tools unavailable'
            );
          }
        });
      await Promise.race([
        providerApply,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), MCP_SET_SERVERS_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      // Releasing the iterable does not cancel a pending CLI control request.
      const reason = error instanceof Error && error.message === 'timeout' ? 'timeout' : 'error';
      console.warn(`⚠️  [executor.mcp] event=mcp_startup_apply_failed reason=${reason}`);
    } finally {
      clearTimeout(timer);
    }
  };

  async function* asUserMessageIterable(text: string) {
    // Connect Agor and alwaysLoad servers before the first message so the first turn
    // sees their tools. The SDK reads the prompt inside query(), so this is queued
    // before any refresh can be.
    const blockingApply = applyStartupMcpServers(blockingMcpServers);
    // The full set joins the refresh queue now, ahead of any refresh, and runs once the
    // CLI has taken the first message, so it no longer holds that message.
    let markFirstMessageSent: () => void = () => {};
    const firstMessageSent = new Promise<void>((resolve) => {
      markFirstMessageSent = resolve;
    });
    refreshApplyTail =
      Object.keys(startupMcpServers).length > Object.keys(blockingMcpServers).length
        ? blockingApply
            .then(() => firstMessageSent)
            .then(() => applyStartupMcpServers(startupMcpServers))
        : blockingApply;
    await blockingApply;
    yield {
      type: 'user' as const,
      message: { role: 'user' as const, content: [{ type: 'text' as const, text }] },
      parent_tool_use_id: null,
      // Agent SDK 0.3.259 treats an omitted origin as unattributed at strict
      // human-trust gates. The daemon derives this value from durable Task and
      // Session state; synthesized prompts deliberately leave it undefined.
      ...(promptOrigin ? { origin: promptOrigin } : {}),
    };
    markFirstMessageSent();
    // Hold the iterable open until releaseInput() is called, keeping stdin alive
    await inputHeldPromise;
  }

  let Claude: typeof ClaudeSdk;
  try {
    Claude = await loadManagedAgenticToolSdk<typeof ClaudeSdk>('claude-code');
  } catch {
    throw new AgorSetupError(
      'Claude Code runtime could not be loaded. Ask your administrator to check the managed runtime installation.'
    );
  }
  let result: AsyncGenerator<unknown>;
  try {
    result = Claude.query({
      prompt: asUserMessageIterable(prompt),
      // queryOptions uses Record<string,unknown> to accommodate apiKey, which is valid at
      // runtime but not in the public Options type.
      options: queryOptions as unknown as Options,
    });
  } catch (syncError) {
    // This is rare - SDK usually returns AsyncGenerator that throws later.
    // Query setup failures are logged authoritatively by the calling prompt service.
    throw sanitizeClaudeExecutionError(syncError);
  }

  const getStderrMetadata = () => ({
    hasStderr: stderrByteLength > 0,
    byteLength: stderrByteLength,
  });

  // Attach releaseInput() so callers can signal when post-result control requests are done.
  // The SDK's query() returns an AsyncGenerator with interrupt()/getContextUsage() methods.
  const queryObj = result as unknown as InterruptibleQuery;
  queryObj.releaseInput = () => {
    releaseInputResolve?.();
  };
  resolveQueryReady(queryObj);

  let mcpRefreshTransportUncertain = false;
  let appliedRefreshAwaitingSettlement:
    | { identity: string; projection: MCPRuntimeReprojection }
    | undefined;
  const serializeRefreshApply = <T>(apply: () => Promise<T>): Promise<T> => {
    const result = refreshApplyTail.then(apply, apply);
    refreshApplyTail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };

  const refreshMcp =
    taskId && deps.sessionMCPRepo
      ? async (request: MCPRuntimeRefreshRequest): Promise<MCPRuntimeReprojection> => {
          // Projection/claim failures are daemon authority failures. They must
          // never be mislabeled as provider transport failures because the SDK
          // has not been contacted yet.
          const projected = await deps.sessionMCPRepo!.reproject(taskId, request);
          if (
            projected.request_id !== request.request_id ||
            projected.recovery_generation !== request.expected_generation
          ) {
            throw new Error('MCP reprojection identity did not match the requested authority');
          }
          return serializeRefreshApply(async () => {
            if (mcpRefreshTransportUncertain) {
              await deps
                .sessionMCPRepo!.reportRefresh(taskId, {
                  request_id: request.request_id,
                  expected_generation: request.expected_generation,
                  ok: false,
                  failure: 'transport_outcome_uncertain',
                })
                .catch(() => {
                  console.warn(
                    `[executor.mcp] event=refresh_uncertain_report_failed task_id=${shortId(taskId)}`
                  );
                });
              throw new Error(
                'Claude MCP transport outcome is uncertain after a timeout; no later live refresh will be applied in this turn.'
              );
            }
            // The durable claim, not a process-local response cache, fences an
            // older projection immediately before provider transport apply.
            await deps.sessionMCPRepo!.validateReprojection(taskId, request);
            const refreshIdentity = `${request.expected_generation}:${request.request_id}`;
            if (appliedRefreshAwaitingSettlement?.identity === refreshIdentity) {
              await deps
                .sessionMCPRepo!.reportRefresh(taskId, {
                  request_id: request.request_id,
                  expected_generation: request.expected_generation,
                  ok: true,
                })
                .catch(() => {
                  console.warn(
                    `[executor.mcp] event=refresh_ack_failed task_id=${shortId(taskId)}`
                  );
                });
              return appliedRefreshAwaitingSettlement.projection;
            }
            const dynamic = projectedClaudeMcpConfig(projected.servers, shouldBlockOnMcpStartup);
            if (deps.mcpEnabled !== false && session.mcp_token) {
              const daemonUrl = await getDaemonUrl();
              dynamic[AGOR_MCP_SERVER_NAME] = {
                type: 'http',
                url: `${daemonUrl}/mcp`,
                headers: {
                  Authorization: `Bearer ${session.mcp_token}`,
                  [MCP_CLIENT_HINT_HEADER]: MCP_CLIENT_HINTS.claude,
                },
                ...(shouldBlockOnMcpStartup ? { alwaysLoad: true } : {}),
              };
            }

            let result: ClaudeSdk.McpSetServersResult;
            try {
              const providerApply = queryObj.setMcpServers(
                dynamic as unknown as Record<string, ClaudeSdk.McpServerConfig>
              );
              result = await Promise.race([
                providerApply,
                new Promise<never>((_, reject) => {
                  const timer = setTimeout(() => {
                    mcpRefreshTransportUncertain = true;
                    reject(new Error('Claude MCP transport refresh timed out'));
                  }, MCP_SET_SERVERS_TIMEOUT_MS);
                  void providerApply.finally(() => clearTimeout(timer)).catch(() => undefined);
                }),
              ]);
            } catch (error) {
              await deps
                .sessionMCPRepo!.reportRefresh(taskId, {
                  request_id: request.request_id,
                  expected_generation: request.expected_generation,
                  ok: false,
                  ...(mcpRefreshTransportUncertain
                    ? { failure: 'transport_outcome_uncertain' as const }
                    : {}),
                })
                .catch(() => undefined);
              throw error;
            }

            const failedNames = new Set(Object.keys(result.errors));
            replaceMcpPermissionIndex(
              mcpToolPermissions,
              projected.servers.filter((server) => !failedNames.has(server.name))
            );
            if (failedNames.size > 0) {
              await deps
                .sessionMCPRepo!.reportRefresh(taskId, {
                  request_id: request.request_id,
                  expected_generation: request.expected_generation,
                  ok: false,
                })
                .catch(() => undefined);
              throw new Error(
                'Claude partially applied the refreshed MCP transport set. Gateway authority remains enforced; reconnect MCP before continuing.'
              );
            }

            appliedRefreshAwaitingSettlement = { identity: refreshIdentity, projection: projected };
            await deps
              .sessionMCPRepo!.reportRefresh(taskId, {
                request_id: request.request_id,
                expected_generation: request.expected_generation,
                ok: true,
              })
              .catch(() => {
                // Transport replacement already succeeded. An availability-only
                // acknowledgement failure must not be relabeled as an SDK apply
                // failure or trigger a false provider-refresh result.
                console.warn(`[executor.mcp] event=refresh_ack_failed task_id=${shortId(taskId)}`);
              });
            return projected;
          });
        }
      : undefined;

  return {
    query: queryObj,
    resolvedModel: model,
    getStderrMetadata,
    refreshMcp,
    resumeTarget:
      typeof queryOptions.resume === 'string'
        ? {
            sdkSessionId: queryOptions.resume,
            ...(queryOptions.forkSession === true && session.genealogy?.forked_from_session_id
              ? { forkedFromSessionId: session.genealogy.forked_from_session_id }
              : {}),
            cwd,
          }
        : undefined,
  };
}
