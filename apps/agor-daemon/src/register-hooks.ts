import { KNOWLEDGE_TRANSFER, OWNERSHIP_TRANSFER_SERVICES } from '@agor/core/types';
/**
 * Service Hooks Registration
 *
 * Registers all FeathersJS service hooks (before/after/error)
 * for authentication, authorization, RBAC, and business logic.
 * Extracted from index.ts for maintainability.
 */

import { resolveOpenCodeCapabilities } from '@agor/agentic-tool-opencode/daemon';
import { AGENTIC_TOOL_DISPLAY_NAMES } from '@agor/agentic-tools';
import { projectClaudeResultResponse, projectNormalizedSdkResponse } from '@agor/core';
import { analyticsLogger } from '@agor/core/analytics';
import {
  type AgorConfig,
  type ResolvedDeploymentConfig,
  resolveExecutionSecurityMode,
  resolveMultiTenancyConfig,
  resolveMultiTenancyDatabaseDialect,
  resolveTenantContext,
  TenantResolutionError,
  type UnknownJson,
  validateRepoEnvironment,
  wrapV1AsV2,
} from '@agor/core/config';
import {
  AmbiguousIdError,
  ArtifactRepository,
  assertTenantWritable,
  attachHiddenTenant,
  BoardCommentsRepository,
  BoardObjectRepository,
  BoardObjectValidationError,
  BoardRepository,
  type BranchRepository,
  CapabilityPolicyRepository,
  CardRepository,
  getMCPEgressGatewayMode,
  requireCurrentTenantId,
  retryOnTransientDbError,
  runWithTenantDatabaseScope,
  ScheduleRepository,
  SessionMCPServerRepository,
  type SessionRepository,
  shortId,
  TaskRepository,
  type TenantScopeAwareDatabase,
  TenantWriteGateActiveError,
  type UsersRepository,
} from '@agor/core/db';
import {
  MANAGED_ENV_EXECUTION_MODE_DEFAULT,
  validateManagedEnvLifecyclePolicy,
  validateRenderedManagedEnvUrlFields,
  validateRepoEnvironmentLifecyclePolicy,
} from '@agor/core/environment/webhook';
import type { Application, FeathersService } from '@agor/core/feathers';
import {
  BadRequest,
  Forbidden,
  NotAuthenticated,
  NotFound,
  Unavailable,
} from '@agor/core/feathers';
import { redactGatewayChannelSecrets } from '@agor/core/gateway';
import { isValidUUID } from '@agor/core/ids';
import {
  boardCommentQueryValidator,
  boardObjectQueryValidator,
  boardQueryValidator,
  branchQueryValidator,
  knowledgeDocumentQueryValidator,
  mcpCatalogQueryValidator,
  mcpServerQueryValidator,
  messageQueryValidator,
  repoQueryValidator,
  sessionQueryValidator,
  taskQueryValidator,
  typedValidateQuery,
  userQueryValidator,
} from '@agor/core/lib/feathers-validation';
import {
  assertValidMCPServerWrite,
  isMCPServerUsableBy,
  isMCPServerUsableInSession,
} from '@agor/core/mcp';
import { escapePromptProvenanceSentinels } from '@agor/core/templates/prompt-provenance';
import type {
  AuthenticatedParams,
  Board,
  BoardID,
  BoardImportResult,
  Branch,
  DeepReadonly,
  GatewayChannel,
  HookContext,
  MCPServer,
  Message,
  MessageID,
  Paginated,
  Params,
  Session,
  Task,
  TaskID,
  User,
  UserID,
  UUID,
} from '@agor/core/types';
import {
  assertPublicMCPOAuthCompatibilityMode,
  BRANCH_CLEANUP_REPORT_SERVICE,
  BRANCH_DELETION_REPORT_SERVICE,
  ENVIRONMENT_COMMAND_REPORT_SERVICE,
  GATEWAY_CHANNEL_WRITE_FIELDS,
  GATEWAY_REDACTED_SENTINEL,
  hasMinimumRole,
  normalizeBoardTabOrder,
  ROLES,
  SCHEDULE_CREATE_WRITE_FIELDS,
  SCHEDULE_PATCH_WRITE_FIELDS,
  TaskStatus,
} from '@agor/core/types';
import {
  isTaskScopedExecutorRequest,
  requireTaskScopedExecutorRuntimeToken,
} from './auth/executor-runtime-scope.js';
import type {
  BoardsServiceImpl,
  MessagesServiceImpl,
  SessionsServiceImpl,
  TasksServiceImpl,
} from './declarations.js';
import { rejectInConstrainedHa } from './ha-support.js';
import { filterBoardArtifactObjects } from './hooks/board-artifact-visibility.js';
import {
  classifyMissingCredentialFailure,
  protectExternalProviderFailureMetadata,
} from './hooks/classify-missing-credential.js';
import { gatewayRouteHook } from './hooks/gateway-route.js';
import { validateMessageCreate } from './hooks/validate-message-create.js';
import { coordinateMCPServerMutationAfterWrite } from './mcp-egress/coordination.js';
import { protectExternalPermissionMessageWrites } from './permissions/permission-message-boundary.js';
import type { RedisRealtimeRuntime } from './realtime/redis-realtime.js';
import { BRANCH_REVOCATION_SCOPE } from './realtime/routing.js';
import type { ArtifactsService } from './services/artifacts.js';
import {
  publicBoardCommentCreateInput,
  publicBoardCommentPatchInput,
  rejectPublicBoardCommentUpdate,
} from './services/board-comments.js';
import { BOARD_FILES_SERVICE_PATH } from './services/board-files.js';
import { CODEX_AUTH_DEFER_USER_REALTIME } from './services/codex-auth-shared.js';
import type { GatewayService } from './services/gateway.js';
import { groupMembershipsHooks, groupsHooks } from './services/groups.js';
import { presentMCPServerOAuthPolicies } from './services/mcp-server-presentation.js';
import {
  assertSessionArchiveStateUsesDedicatedOperation,
  isRemoteRelationshipsEnrichedResult,
  markRemoteRelationshipsEnrichedResult,
} from './services/sessions.js';
import { isAuthenticationUserLookup, isLocalAuthenticationLookup } from './services/users.js';
import { resolveWebTerminalCapability } from './terminal-capability.js';
import { buildSessionCreatedAnalyticsProperties } from './utils/analytics-payloads.js';
import {
  ensureMinimumRole,
  rejectNonScalarExternalId,
  requireAdminForEnvConfig,
  requireMinimumRole,
} from './utils/authorization.js';
import { authorizeCallerBoard } from './utils/board-route-authorization.js';
import {
  cacheBranchAccess,
  ensureBranchPermission,
  ensureCanCreateSession,
  ensureCanPromptInSession,
  ensureCanView,
  ensureSessionImmutability,
  loadBranch,
  loadBranchFromSession,
  loadScheduleAndBranch,
  loadSession,
  loadSessionBranch,
  protectGatewaySourceMetadata,
  protectScheduledRunMetadata,
  resolveSessionContext,
  scopeFindToAccessibleBoardsSql,
  scopeFindToAccessibleBranchesSql,
  scopeFindToAccessibleSessionsSql,
  scopeReadToAccessibleBoardsSql,
  scopeScheduleQuery,
  setSessionUnixUsername,
  stampCallbackPrincipal,
  validateSessionUnixUsername,
} from './utils/branch-authorization.js';
import { classifyBranchBoardMoveInvalidation } from './utils/branch-board-move-invalidation.js';
import { captureBranchRemovalRealtimeVisibility as captureBranchRemovalVisibility } from './utils/branch-removal-realtime.js';
import { emitServiceEvent, publishCommittedServiceEvent } from './utils/emit-service-event.js';
import { bindPrimaryOwnerToCreatedBy, injectCreatedBy } from './utils/inject-created-by.js';
import {
  captureMarketplaceInvalidationTargets as captureMarketplaceTargets,
  publishCapturedMarketplaceInvalidation,
} from './utils/marketplace-invalidation.js';
import {
  redactMCPServerSecrets,
  shouldExposeMCPServerSecrets,
} from './utils/mcp-header-secrets.js';
import {
  redactMcpRecoveryTopology,
  stripMcpSlackRecoveryNotice,
  stripWidgetSlackConnectDelivery,
} from './utils/mcp-recovery-redaction.js';
import {
  didMcpPrincipalRoleChange,
  isMcpRuntimeRecoveryEnabled,
  scheduleMcpRuntimeHint,
} from './utils/mcp-runtime-hints.js';
import {
  createMcpServerWriteAuthorizationHook,
  resolveMcpCaller,
} from './utils/mcp-server-authorization.js';
import { realignRepoOriginAfterPatchHook } from './utils/realign-repo-origin.js';
import {
  bindRealtimeAccessCacheInvalidation,
  type RealtimeAccessBranchRepository,
  RealtimeAccessCache,
  type RealtimeAccessSessionRepository,
} from './utils/realtime-access-cache.js';
import {
  configureRealtimePublish,
  type RealtimeAccessBoardRepository,
  setBoardRemovalRealtimeVisibility,
} from './utils/realtime-publish.js';
import {
  resolveSandboxProtectedDataRoots,
  validateFilesystemHomeOverride,
} from './utils/sandbox-context.js';
import {
  ensureCurrentScheduleLoaded,
  ensureScheduleRunsAsCaller,
  recomputeNextRunAt,
  validateScheduleConfig,
} from './utils/schedule-hooks.js';
import { createSessionMcpTokenHook } from './utils/session-mcp-token-hook.js';
import { deferWithSessionQueueTenantScope } from './utils/session-queue-tenant-scope.js';
import {
  isTerminalQueueProcessingSuppressed,
  sessionCanStartTask,
} from './utils/session-task-state.js';
import { createTenantScopedAuthenticatedRouteRegistrar } from './utils/tenant-authenticated-route.js';
import {
  createTenantDatabaseScopeAroundHook,
  createTenantWriteAdmissionAroundHook,
  deferWithTenantContext,
  enforceTenantWriteGateForHook,
} from './utils/tenant-db-scope.js';
import { visibleBoardEntityPositions } from './utils/visible-board-entity-positions.js';
import { enforcePublicWriteFields, markWriteDataPrepared } from './utils/write-data-boundary.js';
import { protectExternalWidgetMessageWrites } from './widgets/message-boundary.js';

const DEBUG_MCP_TOKENS =
  process.env.AGOR_DEBUG_MCP_TOKENS === '1' || process.env.DEBUG?.includes('mcp-tokens');

function mcpTokenDebug(...args: unknown[]): void {
  if (DEBUG_MCP_TOKENS) {
    console.debug(...args);
  }
}

const BRANCH_ENV_FIELDS = [
  'start_command',
  'stop_command',
  'nuke_command',
  'logs_command',
  'health_check_url',
  'app_url',
] as const;

function itemHasAnyField(item: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.some((field) => Object.hasOwn(item, field));
}

export function shouldValidateRepoEnvironmentPayload(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function getManagedEnvExecutionMode(config: DeepReadonly<AgorConfig>) {
  return config.execution?.managed_envs_execution_mode ?? MANAGED_ENV_EXECUTION_MODE_DEFAULT;
}

function validateRepoEnvPolicyHook(config: DeepReadonly<AgorConfig>) {
  return async (context: HookContext) => {
    const mode = getManagedEnvExecutionMode(config);
    const items = Array.isArray(context.data) ? context.data : [context.data];

    for (const item of items as Array<Record<string, unknown>>) {
      if (
        Object.hasOwn(item, 'environment') &&
        shouldValidateRepoEnvironmentPayload(item.environment)
      ) {
        try {
          const env = validateRepoEnvironment(item.environment);
          validateRepoEnvironmentLifecyclePolicy(env, mode);
        } catch (error) {
          throw new BadRequest(error instanceof Error ? error.message : 'Invalid repo environment');
        }
      }

      if (
        Object.hasOwn(item, 'environment_config') &&
        shouldValidateRepoEnvironmentPayload(item.environment_config)
      ) {
        try {
          const env = wrapV1AsV2(item.environment_config as Parameters<typeof wrapV1AsV2>[0]);
          if (env) validateRepoEnvironmentLifecyclePolicy(env, mode, 'legacy repo environment');
        } catch (error) {
          throw new BadRequest(
            error instanceof Error ? error.message : 'Invalid legacy repo environment'
          );
        }
      }
    }

    return context;
  };
}

function branchEnvFieldsFromItem(item: Partial<Branch>) {
  return {
    start: item.start_command,
    stop: item.stop_command,
    nuke: item.nuke_command,
    logs: item.logs_command,
  };
}

export function validateBranchEnvPolicyHook(config: DeepReadonly<AgorConfig>) {
  return async (context: HookContext) => {
    const items = Array.isArray(context.data) ? context.data : [context.data];
    const shouldValidate = (items as Array<Record<string, unknown>>).some((item) =>
      itemHasAnyField(item, BRANCH_ENV_FIELDS)
    );
    if (!shouldValidate) return context;

    const mode = getManagedEnvExecutionMode(config);
    for (const raw of items as Array<Partial<Branch>>) {
      let item = raw;
      if (context.method === 'patch' && context.id !== null && context.id !== undefined) {
        const existing = (await context.service.get(context.id, context.params)) as Branch;
        item = { ...existing, ...raw };
      }

      try {
        validateManagedEnvLifecyclePolicy(
          branchEnvFieldsFromItem(item),
          mode,
          'branch environment'
        );
        // The app URL is rendered metadata consumed directly by clients, so it
        // must be safe before persistence. The health URL is outbound runtime
        // configuration: validate it at the observation boundary instead of
        // making branch materialization depend on an inactive environment.
        validateRenderedManagedEnvUrlFields({
          app: item.app_url,
        });
      } catch (error) {
        throw new BadRequest(error instanceof Error ? error.message : 'Invalid branch environment');
      }
    }

    return context;
  };
}

/**
 * Session fields written as runtime bookkeeping during the prompt/execution
 * lifecycle, on behalf of the session's authenticated user. These are NOT
 * session metadata (name, model_config, permission_config, callback_config).
 *
 * Sources:
 *   - `/sessions/:id/stop`    → `status`, `ready_for_prompt`
 *   - executor status updates → `status`, `ready_for_prompt`
 *     (claude/copilot permission-hooks, see packages/executor)
 *   - executor opencode init   → `sdk_session_id` (SDK session handle)
 *
 * When a `patch` touches ONLY these fields, the sessions hook chain downgrades
 * the required branch permission from `'all'` to the same tier that
 * {@link ensureCanPromptInSession} enforces:
 *   - `'prompt'` or `'all'` → can patch any session's prompt-flow fields
 *   - `'session'`           → can patch own session's prompt-flow fields
 *   - `'view'` or `'none'`  → denied
 *
 * `tasks` is not among them: it is server-managed (dispatch appends it in the
 * Task repository) and the sessions service rejects it from every caller.
 *
 * Any mixed-field patch (e.g. `{ status: 'idle', name: 'x' }`) fails the
 * `isPromptFlowPatchOnly` check and falls through to the strict `'all'` path,
 * so widening the whitelist here cannot accidentally leak metadata writes.
 *
 * NOTE: `sdk_session_id` is on this list because a task executor authenticates
 * as the initiating user and reports the SDK handle during that user's prompt
 * lifecycle. This exception does not grant service-account access; task result
 * writes are independently bound to the exact signed task context.
 */
export const PROMPT_FLOW_PATCH_FIELDS: readonly string[] = [
  'status',
  'ready_for_prompt',
  'sdk_session_id',
];

export function isPromptFlowPatchOnly(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const keys = Object.keys(data);
  if (keys.length === 0) return false;
  return keys.every((key) => PROMPT_FLOW_PATCH_FIELDS.includes(key));
}

export function shouldRunSessionPostTurnHooks(
  session: Pick<Session, 'status' | 'ready_for_prompt'>
): boolean {
  return sessionCanStartTask(session.status, session.ready_for_prompt);
}

export function shouldDrainQueueAfterSessionPostTurnPatch(
  session: Pick<Session, 'status' | 'ready_for_prompt'>,
  params?: Params
): boolean {
  return (
    shouldRunSessionPostTurnHooks(session) &&
    session.ready_for_prompt === true &&
    !isTerminalQueueProcessingSuppressed(params)
  );
}

export function getTrustedSessionTenantId(session: unknown): string | undefined {
  const tenantId = (session as { tenant_id?: unknown } | undefined)?.tenant_id;
  return typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : undefined;
}

export async function enrichSessionFindResultWithRemoteRelationships(
  result: Paginated<Session> | Session[],
  sessionsService: Pick<SessionsServiceImpl, 'enrichRemoteRelationships'>
): Promise<Paginated<Session> | Session[]> {
  if (isRemoteRelationshipsEnrichedResult(result)) return result;

  if (Array.isArray(result)) {
    return markRemoteRelationshipsEnrichedResult(
      await sessionsService.enrichRemoteRelationships(result)
    );
  }

  return markRemoteRelationshipsEnrichedResult({
    ...result,
    data: await sessionsService.enrichRemoteRelationships(result.data),
  });
}

/**
 * Extended Params with route ID parameter (needed by artifact routes in hooks).
 */
interface RouteParams extends Params {
  route?: {
    id?: string;
    messageId?: string;
    mcpId?: string;
    requestId?: string;
  };
  user?: User;
}

/**
 * Interface for dependencies needed by hook registration.
 */
export interface RegisterHooksContext {
  db: TenantScopeAwareDatabase;
  app: Application & { io?: import('socket.io').Server };
  config: AgorConfig;
  jwtSecret: string;
  requireAuth: (context: HookContext) => Promise<HookContext>;
  superadminOpts: { allowSuperadmin: boolean };
  realtimeRelay?: Pick<RedisRealtimeRuntime, 'relay' | 'setRelayHandler'>;
  deployment: ResolvedDeploymentConfig;

  // Service instances from registerServices()
  sessionsService: SessionsServiceImpl;
  messagesService: MessagesServiceImpl;
  boardsService: BoardsServiceImpl | undefined;
  /** Test seam; production constructs one repository over the trusted scoped DB. */
  boardRepository?: BoardRepository & RealtimeAccessBoardRepository;
  branchRepository: BranchRepository;
  usersRepository: UsersRepository;
  sessionsRepository: SessionRepository;
}

/**
 * RBAC services whose authorization hooks consume the authenticated principal.
 *
 * Socket.IO supplies `params.user` from immutable connection authority, while
 * REST supplies only `params.authentication` until the shared authentication
 * hook runs. Keep that transport normalization at one boundary so nested RBAC
 * services cannot accidentally work over Socket.IO while rejecting or running
 * without tenant authority over REST.
 */
export const AUTHENTICATED_RBAC_SERVICE_PATHS = [
  ...Object.values(OWNERSHIP_TRANSFER_SERVICES),
  'groups',
  'group-memberships',
  'branches/:id/permissions',
  'branches/:id/effective-access',
  'branches/:id/fs-access-users',
  'boards/:id/permissions',
  'boards/:id/effective-access',
  'boards/:id/aligned-branches',
  BOARD_FILES_SERVICE_PATH,
  'workspace-preferences',
] as const;

/**
 * Register all FeathersJS service hooks.
 */
export const TENANT_OWNED_SERVICE_PATHS = [
  BRANCH_DELETION_REPORT_SERVICE,
  BRANCH_CLEANUP_REPORT_SERVICE,
  ENVIRONMENT_COMMAND_REPORT_SERVICE,
  'sessions',
  'sessions/:id/mcp-servers',
  'tasks/:id/mcp-reprojection',
  'tasks/:id/mcp-reprojection-validate',
  'tasks/:id/mcp-reconnect',
  'tasks/:id/mcp-refresh-result',
  'session-relationships',
  'tasks',
  'messages',
  'boards',
  'boards/:id/archive',
  'boards/:id/unarchive',
  'repos',
  'branches',
  'schedules',
  'users',
  ...AUTHENTICATED_RBAC_SERVICE_PATHS,
  'app-variables',
  'agentic-tool-settings',
  'agentic-tool-presets',
  'mcp-servers',
  'mcp-servers/oauth-attempt-status',
  'mcp-servers/oauth-disconnect',
  'mcp-servers/oauth-client-registration-reset',
  'mcp-servers/oauth-status',
  'mcp-catalog/readiness',
  'mcp-marketplace',
  'mcp-marketplace/remove-unattached',
  'mcp-marketplace/tool-permission',
  'card-types',
  'cards',
  'artifacts',
  'artifact-trust-grants',
  'board-objects',
  'session-mcp-servers',
  'user-mcp-oauth-tokens',
  'board-comments',
  'gateway',
  'thread-session-map',
  'gateway-outbound-messages',
  'session-env-selections',
  KNOWLEDGE_TRANSFER.path,
  'kb/namespaces',
  'kb/documents',
  'kb/graph',
  'kb/document-edits',
  'kb/versions',
  'kb/search',
  'kb/settings',
  'kb/indexing/status',
  'kb/indexing/reindex',
  'leaderboard',
  'branch-counts',
  'session-counts',
];

// These endpoints perform network/process work after their tenant DB reads,
// so they carry tenant identity for the full request and open short database
// units of work at the call site instead of holding an HTTP-long transaction.
export const TENANT_IDENTITY_ONLY_SERVICE_PATHS = [
  'check-auth',
  // This command-scoped capability opens one short owner-bound read after
  // verifying the executor token; it must not inherit an HTTP-long DB scope.
  'executor-git-environment',
  // File browsing delegates to the executor after bounded repository reads.
  // Keep request-wide tenant identity while each service opens only a short
  // database unit of work before crossing the executor boundary.
  'file',
  'files',
  // Global catalog: no tenant column to scope, no writes to stamp.
  'mcp-catalog',
  'codex-auth/device',
  'codex-auth/import',
  'codex-auth/logout',
  // Same shape as codex-auth/device: it exchanges a pasted code against
  // Anthropic and opens short tenant units of work at the call site, then reads
  // getCurrentTenantId(); without ambient tenant identity its create/find throw
  // "Missing active tenant context for Claude OAuth".
  'claude-auth/oauth',
  // Delete-only logout — reads getCurrentTenantId() to resolve the target home
  // and clear the stored method; needs the same ambient identity.
  'claude-auth/logout',
  'opencode-auth',
  'opencode-models',
  'claude-models',
  'copilot-models',
  'cursor-models',
  'terminals',
  // These OAuth/discovery endpoints perform provider network I/O or wait for
  // a browser callback. Their durable one-shot claim must commit before any
  // authorization-code exchange, so they must never inherit an HTTP-long
  // tenant transaction. Each DB access opens a short tenant unit of work.
  'mcp-servers/discover',
  'mcp-servers/oauth-complete',
  'mcp-servers/oauth-start',
  'mcp-servers/oauth-auth-headers',
  'mcp-servers/oauth-refresh',
  'mcp-servers/test-oauth',
  // Gateway channel authority writes may probe a provider. The service opens
  // short tenant DB units around metadata phases and never holds one across
  // that provider call.
  'gateway-channels',
  // Gateway probes carry tenant identity while their repository opens a short
  // read unit before provider I/O; they must not inherit an HTTP-long transaction.
  'gateway-channels/test',
  'gateway-channels/app-info',
] as const;

/** Identity-only Claude endpoints that must clear the tenant freeze before side effects. */
export const CLAUDE_CREDENTIAL_WRITE_ADMISSION_SERVICE_PATHS = [
  'claude-auth/oauth',
  'claude-auth/logout',
] as const;

/**
 * Closed MCP-server transport contract. Public REST/Socket.IO callers receive
 * the narrow editor schema; trusted in-process catalog/import/discovery calls
 * use the explicit internal schema that includes provenance/capabilities.
 */
export function validateMcpServerWriteInput(context: HookContext, create: boolean): HookContext {
  const items = Array.isArray(context.data) ? context.data : [context.data];
  const catalogEntryName = (
    context.params as typeof context.params & {
      mcpCatalogInstall?: { entry_name?: string };
    }
  ).mcpCatalogInstall?.entry_name;
  try {
    for (const item of items) {
      // Marketplace connect is a public request that deliberately calls this
      // service through a daemon-owned params capability. Validate the exact
      // provenance stamp that the following authorization hook will inject;
      // ordinary REST/Socket.IO callers cannot manufacture params fields.
      const validatedItem =
        catalogEntryName && item && typeof item === 'object' && !Array.isArray(item)
          ? { ...item, catalog_entry_name: catalogEntryName }
          : item;
      assertValidMCPServerWrite(validatedItem, {
        operation: create ? 'create' : 'mutation',
        // Lack of a transport provider is not itself an authorization
        // capability: built-in MCP tools and other in-process callers still
        // operate on behalf of a user. The catalog's daemon-owned stamp is the
        // only current path that may write protected provenance fields.
        trusted: Boolean(catalogEntryName),
        requireConfiguredCredentials: create && !catalogEntryName,
      });
    }
  } catch (error) {
    throw new BadRequest(error instanceof Error ? error.message : 'Invalid MCP server input');
  }
  return context;
}

/** Caller-specific Knowledge command responses must never become service events. */
export function suppressKnowledgeCommandRealtimeEvent(context: HookContext): HookContext {
  context.event = null;
  return context;
}

/**
 * Service endpoints whose implementation retains process-local credentials,
 * provider handshakes, or native runtime state. Keep this inventory exported
 * so the constrained HA fail-closed boundary has direct regression coverage.
 * MCP discovery is deliberately absent: its ordinary capability probe is HA
 * safe, while its optional OAuth escalation is stopped inside the endpoint
 * before provider discovery or flow creation.
 */
export const CONSTRAINED_HA_PROCESS_AFFINE_SERVICE_GATES = [
  ['codex-auth/device', 'codexDeviceAuth'],
  ['codex-auth/import', 'codexAuth'],
  ['codex-auth/logout', 'codexAuth'],
  // Claude is admitted only when the resolved HA capability proves its durable
  // attempt authority plus exact-user generation-fenced writer route.
  ['claude-auth/oauth', 'claudeOAuth'],
  // Claude logout enforces mode-aware cleanup internally, including unavailable backend grants.
  ['opencode-auth', 'openCodeAuth'],
  ['opencode-models', 'openCodeAuth'],
] as const satisfies ReadonlyArray<readonly [string, Parameters<typeof rejectInConstrainedHa>[1]]>;

/** Hosted OpenCode keeps no daemon-local native state, so any replica may serve its settings. */
export function constrainedHaGateApplies(
  feature: (typeof CONSTRAINED_HA_PROCESS_AFFINE_SERVICE_GATES)[number][1],
  config: Parameters<typeof resolveOpenCodeCapabilities>[0]
): boolean {
  return (
    feature !== 'openCodeAuth' || resolveOpenCodeCapabilities(config).mode !== 'managed-projection'
  );
}

const taskFieldSet = (...fields: (keyof Task)[]) => new Set<string>(fields);

const EXECUTOR_TASK_PATCH_FIELDS = new Set([
  ...taskFieldSet(
    'status',
    'completed_at',
    'git_state',
    'message_range',
    'model',
    'raw_sdk_response',
    'normalized_sdk_response',
    'computed_context_window',
    'duration_ms',
    'agent_session_id',
    'error_message',
    'report',
    'permission_request'
  ),
  // Transport-only: TasksService.patch consumes it and accepts the checkpoint with completion.
  'opencode_checkpoint',
]);

const EXTERNAL_TASK_CREATE_FIELDS = taskFieldSet('session_id', 'full_prompt', 'status');

/** Keep the documented two-step create/run API dormant until the explicit run call. */
export function protectExternalTaskCreate(context: HookContext): HookContext {
  if (!context.params.provider) return context;

  const data =
    context.data && typeof context.data === 'object' && !Array.isArray(context.data)
      ? (context.data as Record<string, unknown>)
      : undefined;
  if (!data) throw new BadRequest('Task creation requires one task');

  const unsupported = Object.keys(data).find((field) => !EXTERNAL_TASK_CREATE_FIELDS.has(field));
  if (unsupported) throw new BadRequest(`Task create field is not client-managed: ${unsupported}`);
  if (typeof data.session_id !== 'string' || !data.session_id) {
    throw new BadRequest('session_id is required when creating a task');
  }
  if (typeof data.full_prompt !== 'string') {
    throw new BadRequest('full_prompt is required when creating a task');
  }
  if (data.status !== undefined && data.status !== TaskStatus.CREATED) {
    throw new BadRequest('Externally created tasks must use status created');
  }

  data.status = TaskStatus.CREATED;
  data.metadata = { source: 'agor' };
  // The `<agor_prompt_provenance>` tag is reserved on every admitted prompt.
  // This dormant create/run path writes `full_prompt` without passing the
  // prompt route, so it applies the same neutralization here.
  data.full_prompt = escapePromptProvenanceSentinels(data.full_prompt).text;
  return context;
}

/** Prevent callers on a Feathers transport from forging executor-owned task state. */
export async function protectServerManagedTaskWrites(context: HookContext): Promise<HookContext> {
  if (!context.params.provider) return context;

  if (typeof context.id !== 'string' || !isTaskScopedExecutorRequest(context, context.id)) {
    throw new Forbidden('Task patches require an executor token scoped to this task');
  }

  const write =
    context.data && typeof context.data === 'object' && !Array.isArray(context.data)
      ? (context.data as Record<string, unknown>)
      : undefined;
  if (!write || Object.keys(write).some((field) => !EXECUTOR_TASK_PATCH_FIELDS.has(field))) {
    throw new Forbidden('Task patch contains fields that are not executor-managed');
  }

  return context;
}

/**
 * Defense in depth at the executor -> daemon persistence/realtime boundary.
 * The executor projects Claude results first, but an old or compromised
 * executor must not be able to reintroduce provider result/error prose or SDK
 * extension objects into Task state.
 */
export function projectExecutorTaskSdkResponse(
  tasks: Pick<TaskRepository, 'findById'>,
  sessions: Pick<SessionRepository, 'findById'>
) {
  return async (context: HookContext): Promise<HookContext> => {
    if (!context.params.provider || typeof context.id !== 'string') return context;
    const write =
      context.data && typeof context.data === 'object' && !Array.isArray(context.data)
        ? (context.data as Record<string, unknown>)
        : undefined;
    if (!write) return context;

    // Normalized responses are independently executor-owned input. An old or
    // compromised executor can omit raw_sdk_response entirely, so close this
    // object before any persistence/realtime path without conditioning it on
    // agent type or a raw response being present.
    if (Object.hasOwn(write, 'normalized_sdk_response')) {
      const projected = projectNormalizedSdkResponse(write.normalized_sdk_response);
      if (projected) write.normalized_sdk_response = projected;
      else delete write.normalized_sdk_response;
    }

    if (!Object.hasOwn(write, 'raw_sdk_response')) return context;

    const task = await tasks.findById(context.id as Task['task_id']);
    if (!task) throw new NotFound('Task not found');
    const session = await sessions.findById(task.session_id);
    if (!session) throw new NotFound('Session not found');

    if (session.agentic_tool === 'claude-code') {
      write.raw_sdk_response = projectClaudeResultResponse(write.raw_sdk_response) ?? {
        type: 'result',
        subtype: 'unknown',
      };
    }
    return context;
  };
}

/** Run an identity-only service's database-reading before hooks in one short unit of work. */
export function createTenantScopedBeforeHookChain(
  db: TenantScopeAwareDatabase,
  ...hooks: Array<(context: HookContext) => HookContext | Promise<HookContext>>
) {
  return async (context: HookContext): Promise<HookContext> => {
    const tenantId = requireCurrentTenantId(
      `Missing active tenant context for ${context.path} authorization`
    );
    return runWithTenantDatabaseScope(db, tenantId, async () => {
      let current = context;
      for (const hook of hooks) current = await hook(current);
      return current;
    });
  };
}

export function authorizeUsersGet(context: HookContext): HookContext {
  const params = context.params as AuthenticatedParams;

  if (isAuthenticationUserLookup(params)) {
    return context;
  }

  // The user directory is a tenant-owned read model used by every workspace
  // surface for attribution. Viewers already receive its redacted realtime
  // events tenant-wide, so the initial find/get must use the same read floor or
  // a legitimate read-only login can never hydrate the application.
  ensureMinimumRole(params, ROLES.VIEWER, 'view users');
  return context;
}

/** Protect and canonicalize the admin-owned host path used for sandbox homes. */
export function protectFilesystemHomeWrite(context: HookContext, config: AgorConfig): HookContext {
  const records = Array.isArray(context.data) ? context.data : [context.data];
  const writesFilesystemHome = records.some(
    (record) => record && Object.hasOwn(record as object, 'filesystem_home')
  );
  if (!writesFilesystemHome) return context;

  const params = context.params as AuthenticatedParams;
  if (params.provider && !hasMinimumRole(params.user?.role, ROLES.ADMIN)) {
    throw new Forbidden('Only admins can modify filesystem_home');
  }

  const protectedDataRoots = resolveSandboxProtectedDataRoots(config);
  for (const record of records) {
    if (!record || !Object.hasOwn(record as object, 'filesystem_home')) continue;
    const writable = record as Record<string, unknown>;
    const value = writable.filesystem_home;
    if (value === null) continue;
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new BadRequest('filesystem_home must be a non-empty absolute path or null');
    }
    try {
      let validated = value.trim();
      for (const root of protectedDataRoots) {
        validated = validateFilesystemHomeOverride(validated, root);
      }
      writable.filesystem_home = validated;
    } catch (error) {
      throw new BadRequest(error instanceof Error ? error.message : String(error));
    }
  }
  return context;
}

/**
 * Strip the owner-only fields from one user row. Pure.
 *
 * `agentic_tools_public_values` is decrypted plaintext that `rowToUser` fills
 * in ONLY when `requesterId === row.user_id` (`services/users.ts`). The
 * contract on `AGENTIC_TOOLS_PUBLIC_FIELDS` is explicit that it goes to the
 * field's owner and to nobody else — not even to an admin reading someone
 * else's profile — because a base URL can name an internal host.
 */
// biome-ignore lint/suspicious/noExplicitAny: hook results are untyped payloads
function redactUserOwnerOnlyFields(user: any): any {
  if (!user || typeof user !== 'object' || user.agentic_tools_public_values === undefined) {
    return user;
  }
  const { agentic_tools_public_values: _ownerOnly, ...rest } = user;
  return rest;
}

/** Apply the user redaction to whatever shape the payload arrived in. */
// biome-ignore lint/suspicious/noExplicitAny: hook results are untyped payloads
function redactUserPayload(result: any): any {
  if (Array.isArray(result)) return result.map(redactUserOwnerOnlyFields);
  if (result?.data && Array.isArray(result.data)) {
    return { ...result, data: result.data.map(redactUserOwnerOnlyFields) };
  }
  if (result?.user_id) return redactUserOwnerOnlyFields(result);
  return result;
}

/**
 * Keep owner-only user fields out of the realtime broadcast.
 *
 * `users` is a tenant-wide fan-out path — `useAgorData` keeps the whole
 * directory current so any row can be named in attribution — and Feathers
 * dispatches `context.dispatch ?? context.result`. Without this hook a
 * SELF-patch satisfies `requesterId === row.user_id`, so the result carries
 * decrypted `agentic_tools_public_values`, and that object is what every other
 * socket in the tenant receives. `GET /users/:id` by those same users returns
 * the field as `undefined`, so the socket was handing over precisely what the
 * REST path withholds.
 *
 * Same split as `redactMCPServerSecretFields`: `context.result` is the CALLER's
 * copy and stays intact, because the caller is the owner and legitimately asked
 * for their own value. `context.dispatch` is by definition everyone else, so
 * redacting it is unconditional.
 *
 * Keyed off `context.event` so it only fires for the methods Feathers actually
 * broadcasts (`created`/`updated`/`patched`/`removed`; `null` for find/get) —
 * leaving find/get alone keeps the owner's own reads working.
 *
 * Module scope rather than a closure inside `registerHooks` so tests can drive
 * the real hook instead of reproducing its body.
 */
export const redactUserOwnerOnlyFieldsForBroadcast = async (context: HookContext) => {
  if (context.event) {
    context.dispatch = redactUserPayload(context.result);
  }
  return context;
};

/**
 * Redact every MCP server row in a service payload, whatever shape it arrived
 * in. Pure — callers decide what to do with the copy.
 */
// biome-ignore lint/suspicious/noExplicitAny: hook results are untyped payloads
function redactMCPServerPayload(result: any): any {
  if (Array.isArray(result)) return result.map(redactMCPServerSecrets);
  if (result?.data && Array.isArray(result.data)) {
    return { ...result, data: result.data.map(redactMCPServerSecrets) };
  }
  if (result?.mcp_server_id) return redactMCPServerSecrets(result);
  return result;
}

/**
 * Strip secret-bearing MCP server fields from anything on its way out.
 *
 * `result` and `dispatch` answer different questions and get different
 * answers:
 *
 * - `context.result` is what the CALLER receives. An in-process call, explicit
 *   daemon service account, or exact task-executor scope may legitimately need
 *   raw values to start servers and resolve templates, which is what
 *   `shouldExposeMCPServerSecrets` decides.
 * - `context.dispatch` is what EVERYONE ELSE receives — Feathers builds the
 *   channel broadcast from `dispatch ?? result`, and `mcp-servers` events go
 *   to the tenant-wide authenticated channel. Its audience is by definition
 *   not the caller, so no fact about the caller can entitle it to secrets.
 *   Redacting it is therefore unconditional.
 *
 * Without that split, an internal or service-account write fanned the raw row
 * out to every connected socket precisely because the caller was trusted.
 *
 * Only set for methods Feathers actually emits an event for — `context.event`
 * is `created`/`updated`/`patched`/`removed` there and `null` for find/get.
 * Keying off it rather than a hard-coded method list keeps this from drifting
 * out of step with what gets broadcast, and leaves find/get alone: those emit
 * nothing, so a redacted `dispatch` there would only strip the values out of
 * the executor's own socket reads and break execution.
 *
 * Module scope rather than a closure inside `registerHooks` so tests can drive
 * the real hook against a real service instead of reproducing its body — a
 * replica passes whatever the replica does, which is exactly the wrong
 * property for a redaction gate. Which methods it is registered on is pinned
 * separately in `register-hooks.mcp-headers-redaction.test.ts`.
 */
/**
 * Keep the authoritative Message result intact while projecting the external
 * caller response without the widget's Slack connect delivery state.
 *
 * Mirrors `createRedactTaskMcpRecoveryAfter`: `context.dispatch` is what the
 * external caller receives, while `context.result` stays whole for
 * audience-specific publishers (which do their own strip).
 */
export const redactMessageSlackConnect = async (context: HookContext): Promise<HookContext> => {
  if (!context.params.provider) return context;
  const project = (value: unknown): unknown =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? stripWidgetSlackConnectDelivery(value as Message)
      : value;
  let dispatch: unknown = context.result;
  if (Array.isArray(context.result)) {
    dispatch = (context.result as Message[]).map(project);
  } else if (
    context.result &&
    typeof context.result === 'object' &&
    Array.isArray((context.result as { data?: unknown }).data)
  ) {
    const page = context.result as { data: Message[] } & Record<string, unknown>;
    dispatch = { ...page, data: page.data.map(project) };
  } else {
    dispatch = project(context.result);
  }
  context.dispatch = dispatch;
  return context;
};

export const redactMCPServerSecretFields = async (context: HookContext) => {
  if (context.event) {
    context.dispatch = redactMCPServerPayload(context.result);
  }

  if (shouldExposeMCPServerSecrets(context.params)) return context;

  context.result = redactMCPServerPayload(context.result);

  return context;
};

/** Keep the authoritative Task result intact while projecting the external caller response. */
export function createRedactTaskMcpRecoveryAfter(
  sessionsRepository: Pick<SessionRepository, 'findById'>
): (context: HookContext) => Promise<HookContext> {
  return async (context: HookContext): Promise<HookContext> => {
    if (!context.params.provider) return context;
    const isAdmin = hasMinimumRole(context.params.user?.role, ROLES.ADMIN);
    const viewerId = context.params.user?.user_id;
    const sessions = new Map<string, Session | null>();
    const redact = async (task: Task): Promise<Task> => {
      const stripped = stripMcpSlackRecoveryNotice(task);
      if (isAdmin || !stripped.metadata?.mcp_recovery) return stripped;
      if (!sessions.has(task.session_id)) {
        sessions.set(
          task.session_id,
          await sessionsRepository.findById(task.session_id).catch(() => null)
        );
      }
      return sessions.get(task.session_id)?.created_by === viewerId
        ? stripped
        : redactMcpRecoveryTopology(stripped);
    };
    let dispatch = context.result;
    if (Array.isArray(context.result)) {
      dispatch = await Promise.all((context.result as Task[]).map(redact));
    } else if (
      context.result &&
      typeof context.result === 'object' &&
      Array.isArray((context.result as { data?: unknown }).data)
    ) {
      const page = context.result as { data: Task[] } & Record<string, unknown>;
      dispatch = { ...page, data: await Promise.all(page.data.map(redact)) };
    } else if (context.result && typeof context.result === 'object') {
      dispatch = await redact(context.result as Task);
    }
    // Keep the authoritative result intact for audience-specific publishers.
    // `dispatch` is only the direct external caller's response projection.
    context.dispatch = dispatch;
    return context;
  };
}

/** Redact gateway channel results for both REST callers and realtime dispatch. */
export function redactGatewayChannelResultsForTransport(context: HookContext): HookContext {
  const redact = (channel: Record<string, unknown>) =>
    Object.assign(channel, redactGatewayChannelSecrets(channel as unknown as GatewayChannel));
  const result = context.result as
    | Record<string, unknown>[]
    | { data?: Record<string, unknown>[] }
    | Record<string, unknown>
    | undefined;
  if (Array.isArray(result)) {
    for (const item of result) redact(item);
  } else if (Array.isArray(result?.data)) {
    for (const item of result.data) redact(item);
  } else if (result) {
    redact(result);
  }
  // Feathers realtime and the Redis relay prefer dispatch over result.
  context.dispatch = context.result;
  return context;
}

/**
 * `branch` is a targeted revocation for a write that can change only one
 * branch's effective ACL; see `RealtimeAuthorizationInvalidation.revocationScope`.
 */
export type RealtimeAuthorizationInvalidationMode = 'none' | 'cache' | 'branch' | 'evict';

/** Only a successful single-branch write can narrow an invalidation's scope. */
export function authorizationInvalidationBranchId(
  context: Pick<HookContext, 'path' | 'params' | 'result'>
): string | undefined {
  // The service's validated mutation target, never a caller's proposed scope
  // field. Bulk/unknown results deliberately stay tenant-wide.
  const id =
    context.path === 'branches' && context.result && !Array.isArray(context.result)
      ? context.result.branch_id
      : undefined;
  return typeof id === 'string' && isValidUUID(id) ? id.toLowerCase() : undefined;
}

const PRIMARY_TEAMMATE_INVALIDATION_MODE = Symbol('primaryTeammateInvalidationMode');

type PrimaryTeammateAuthorizationState = Pick<Board, 'board_id' | 'primary_teammate_id'>;
type PrimaryTeammateBranchState = Pick<Branch, 'branch_id' | 'board_id'>;

/**
 * Decide whether replacing/clearing a primary-teammate pointer can revoke the
 * board visibility it currently provides.
 *
 * A null pointer is additive/no-op. An attached primary is redundant with the
 * branch's normal board reference, so removing the pointer cannot narrow
 * access. A detached or unresolved primary can be the caller's only remaining
 * visibility anchor and must therefore trigger full capability eviction.
 */
export function classifyPrimaryTeammateAuthorizationInvalidation(
  board: PrimaryTeammateAuthorizationState,
  primaryBranch: PrimaryTeammateBranchState | null
): Exclude<RealtimeAuthorizationInvalidationMode, 'none'> {
  if (!board.primary_teammate_id) return 'cache';
  return primaryBranch?.branch_id === board.primary_teammate_id &&
    primaryBranch.board_id === board.board_id
    ? 'cache'
    : 'evict';
}

/**
 * Classify authorization mutations by the capability they can stale.
 *
 * True record creates are usually additive. Group membership is the exception:
 * joining a group creates a match, which suppresses Others and can therefore
 * reduce access when that group's role is lower. Membership changes always
 * evict; other revocation-capable writes do the same.
 */
export function classifyRealtimeAuthorizationInvalidation(
  context: Pick<HookContext, 'path' | 'method' | 'data'> & {
    params?: HookContext['params'];
    result?: unknown;
  }
): RealtimeAuthorizationInvalidationMode {
  if (!['create', 'update', 'patch', 'remove'].includes(context.method)) return 'none';

  if (context.path === 'group-memberships') {
    return 'evict';
  }

  if (
    [
      ...Object.values(OWNERSHIP_TRANSFER_SERVICES),
      'branches/:id/permissions',
      'boards/:id/permissions',
    ].includes(context.path)
  ) {
    return 'evict';
  }

  if (context.path === 'groups') {
    // An empty group has no authority. Later membership/grant writes carry
    // their own distributed invalidation.
    return context.method === 'create' ? 'none' : 'evict';
  }

  // Board-object rows are authorized through their referenced board/branch;
  // creating or removing a spatial representation does not change either ACL.
  if (context.path === 'board-objects') return 'none';

  const data =
    context.data && typeof context.data === 'object' && !Array.isArray(context.data)
      ? (context.data as Record<string, unknown>)
      : {};

  if (context.path === 'branches') {
    if (context.method === 'create') return 'none';
    if (context.method === 'remove') return 'evict';
    // Either field can change only this branch's effective ACL. Revoke that
    // branch's capabilities instead of reconnecting every tenant socket.
    if (Object.hasOwn(data, 'permission_binding')) return 'branch';
    return Object.hasOwn(data, 'board_id')
      ? classifyBranchBoardMoveInvalidation(context.params, context.result)
      : 'none';
  }

  if (context.path === 'boards') {
    if (context.method === 'create') return 'none';
    if (context.method === 'remove') return 'evict';
    return [
      'access_mode',
      'primary_teammate_id',
      'default_others_can',
      'default_others_fs_access',
      // Archiving removes a board from active presence subscriptions. Evict
      // passive room capabilities across replicas so stale tabs cannot retain
      // or publish an archived board association.
      'archived',
    ].some((field) => Object.hasOwn(data, field))
      ? 'evict'
      : 'none';
  }

  if (context.path === 'users') {
    if (context.method === 'create') return 'none';
    if (context.method === 'remove') return 'evict';
    return ['password', 'role', 'tokens_valid_after', 'must_change_password'].some((field) =>
      Object.hasOwn(data, field)
    )
      ? 'evict'
      : 'none';
  }

  return 'none';
}

/**
 * Name the user whose own authority an eviction concerns. User-level changes
 * (role, credentials, removal) must also retire that user's running agent
 * executors, whose Feathers projection froze the previous role at handshake.
 * Other evictions leave executors connected; their branch/board ACL checks hit
 * the DB on every call.
 */
export function realtimeAuthorizationInvalidationSubject(
  context: Pick<HookContext, 'path' | 'id'> & { result?: unknown },
  mode: Exclude<RealtimeAuthorizationInvalidationMode, 'none'>
): { userId?: string } {
  if (mode !== 'evict' || context.path !== 'users') return {};
  // The users repository also resolves short-ID prefixes, so prefer the full
  // user_id from the result over the caller-supplied id.
  const resultUserId = (context.result as { user_id?: unknown } | null | undefined)?.user_id;
  const userId = typeof resultUserId === 'string' ? resultUserId : context.id;
  return typeof userId === 'string' ? { userId } : {};
}

/** Board object style validation failures are the caller's input, not a server error. */
function boardObjectValidationAsBadRequest(context: HookContext): HookContext {
  if (context.error instanceof BoardObjectValidationError) {
    context.error = new BadRequest(context.error.message);
  }
  return context;
}

export function registerHooks(ctx: RegisterHooksContext): void {
  const {
    db,
    app,
    config,
    jwtSecret,
    requireAuth,
    superadminOpts,
    sessionsService,
    messagesService,
    boardsService,
    branchRepository,
    usersRepository,
    sessionsRepository,
    realtimeRelay,
    deployment,
  } = ctx;
  const redactMCPServerSecretFieldsForGatewayMode = async (context: HookContext) => {
    if (
      context.params.provider &&
      context.params.tenant?.tenant_id &&
      ['compatibility', 'enforced'].includes(await getMCPEgressGatewayMode(db))
    ) {
      if (context.event) context.dispatch = redactMCPServerPayload(context.result);
      context.result = redactMCPServerPayload(context.result);
      return context;
    }
    return redactMCPServerSecretFields(context);
  };
  const abortMcpInFlightAfterWrite = async (context: HookContext) => {
    const gateway = (
      app as unknown as {
        mcpEgressGateway?: {
          abortServer(
            tenantId: string,
            serverId: string,
            reason?: 'server_detached' | 'stale_capability'
          ): number;
        };
      }
    ).mcpEgressGateway;
    coordinateMCPServerMutationAfterWrite(context, gateway);
    const serverId = (context.result as { mcp_server_id?: unknown } | undefined)?.mcp_server_id;
    if (typeof serverId === 'string') {
      const exactTasks = (context.params as HookContext['params'] & { _mcpRemovalTargets?: Task[] })
        ._mcpRemovalTargets;
      scheduleMcpRuntimeHint(
        db,
        context.params.tenant?.tenant_id,
        'server_authority_changed',
        () =>
          (
            app as unknown as {
              signalMcpServerAuthorityChange?: (
                serverId: string,
                params: HookContext['params'],
                affectedCredentialUserId?: string,
                exactTasks?: Task[],
                code?: 'stale_capability' | 'tool_permission_changed'
              ) => Promise<void>;
            }
          ).signalMcpServerAuthorityChange?.(
            serverId,
            context.params,
            undefined,
            exactTasks,
            context.method !== 'remove' &&
              (context.data as { tool_permissions?: unknown } | undefined)?.tool_permissions
              ? 'tool_permission_changed'
              : 'stale_capability'
          ) ?? Promise.resolve()
      );
    }
    return context;
  };

  const captureMcpRemovalTargets = async (context: HookContext): Promise<HookContext> => {
    if (!context.id) return context;
    try {
      if (!(await isMcpRuntimeRecoveryEnabled(db))) {
        (
          context.params as HookContext['params'] & { _mcpRemovalTargets?: Task[] }
        )._mcpRemovalTargets = [];
        return context;
      }
      const server = await app.service('mcp-servers').get(context.id, {
        ...context.params,
        provider: undefined,
      });
      const repository = new TaskRepository(db);
      const targetTasks: Task[] = [];
      const sessions = new Map<string, Session | null>();
      const attached = new Map<string, boolean>();
      let beforeTaskId: TaskID | undefined;
      let visited = 0;
      // One newest-first page only. This pre-delete snapshot is an accelerator;
      // gateway admission remains correct for tasks outside the bounded page.
      const limit = 100;
      while (visited < limit) {
        const page = await repository
          .findActiveMCPRefreshPage({
            beforeTaskId,
            ...(server.scope === 'session'
              ? { attachedServerId: server.mcp_server_id }
              : server.owner_user_id
                ? { credentialUserId: server.owner_user_id }
                : {}),
            limit: Math.min(100, limit - visited),
          })
          .catch(() => null);
        if (!page) {
          console.warn(
            `[MCP Runtime] event=remove_target_page_failed code=server_removed continuation_task_id=${beforeTaskId ? shortId(beforeTaskId) : 'start'}`
          );
          break;
        }
        for (const task of page.tasks) {
          try {
            if (!sessions.has(task.session_id)) {
              sessions.set(task.session_id, await sessionsRepository.findById(task.session_id));
            }
            const session = sessions.get(task.session_id);
            if (!session) continue;
            if (!attached.has(task.session_id)) {
              attached.set(
                task.session_id,
                await new SessionMCPServerRepository(db)
                  .listServers(task.session_id, false)
                  .then((servers) =>
                    servers.some((item) => item.mcp_server_id === server.mcp_server_id)
                  )
              );
            }
            if (
              attached.get(task.session_id) ||
              (server.scope === 'global' && isMCPServerUsableInSession(server, session))
            ) {
              targetTasks.push(task);
            }
          } catch {
            console.warn(
              `[MCP Runtime] event=remove_target_failed task_id=${shortId(task.task_id)} code=server_removed`
            );
          }
        }
        visited += page.tasks.length;
        if (!page.nextTaskId) break;
        beforeTaskId = page.nextTaskId;
      }
      if (visited >= limit && beforeTaskId) {
        console.warn(
          `[MCP Runtime] event=remove_target_truncated code=server_removed limit=${limit} continuation_task_id=${shortId(beforeTaskId)}`
        );
      }
      (
        context.params as HookContext['params'] & { _mcpRemovalTargets?: Task[] }
      )._mcpRemovalTargets = targetTasks;
      return context;
    } catch {
      // This pre-scan is an availability hint only. Never fail the
      // authoritative server deletion when capture is unavailable.
      console.warn('[MCP Runtime] event=remove_target_capture_failed code=server_removed');
      return context;
    }
  };

  // Used by classifyMissingCredentialFailure to look up the acting user for
  // a failed task (no service-layer equivalent already in ctx).
  const taskRepository = new TaskRepository(db);

  // Helper: safely get a service (returns undefined if not registered due to tier=off)
  const safeService = (path: string) => {
    try {
      return app.service(path);
    } catch {
      return undefined;
    }
  };

  if (deployment.mode === 'ha') {
    for (const [path, feature] of CONSTRAINED_HA_PROCESS_AFFINE_SERVICE_GATES) {
      if (!constrainedHaGateApplies(feature, config)) continue;
      safeService(path)?.hooks({ before: { all: [rejectInConstrainedHa(deployment, feature)] } });
    }
  }

  const multiTenancy = resolveMultiTenancyConfig(config);
  const tenantColumnsEnabled = resolveMultiTenancyDatabaseDialect(config) === 'postgresql';
  const registerTenantScopedAuthenticatedRoute = createTenantScopedAuthenticatedRouteRegistrar({
    db,
    config,
    jwtSecret,
  });
  const executionMode = resolveExecutionSecurityMode(config);
  const sessionMcpTokenGetHook = createSessionMcpTokenHook({
    app,
    config,
    onAttached: (session) =>
      mcpTokenDebug(`🔄 Resolved MCP token for session ${shortId(session.session_id)}`),
  });

  const tenantOwnedServicePaths = TENANT_OWNED_SERVICE_PATHS;

  const stripTenantData = (data: unknown): unknown => {
    if (Array.isArray(data)) return data.map(stripTenantData);
    if (!data || typeof data !== 'object') return data;
    const clone = { ...(data as Record<string, unknown>) };
    delete clone.tenant_id;
    return clone;
  };

  const resultBelongsToTenant = (result: unknown, tenantId: string): boolean => {
    if (Array.isArray(result)) return result.every((item) => resultBelongsToTenant(item, tenantId));
    if (!result || typeof result !== 'object') return true;
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.data))
      return record.data.every((item) => resultBelongsToTenant(item, tenantId));
    if (!('tenant_id' in record)) return true;
    return record.tenant_id === tenantId;
  };

  const tenantDatabaseScopeAround = createTenantDatabaseScopeAroundHook({
    db,
    config,
    jwtSecret,
  });
  const tenantIdentityAround = createTenantDatabaseScopeAroundHook({
    db,
    config,
    jwtSecret,
    transaction: false,
  });
  const tenantWriteAdmissionAround = createTenantWriteAdmissionAroundHook(db);

  const ensureTenantContext = async (context: HookContext): Promise<HookContext> => {
    try {
      context.params.tenant = resolveTenantContext(multiTenancy, { params: context.params });
      return context;
    } catch (error) {
      if (error instanceof TenantResolutionError) {
        throw new NotAuthenticated(error.message);
      }
      throw error;
    }
  };

  const scopeTenantBefore = async (context: HookContext): Promise<HookContext> => {
    await ensureTenantContext(context);
    const tenantId = context.params.tenant?.tenant_id;
    if (!tenantId) return context;

    if (context.method === 'update' || context.method === 'patch') {
      context.data = stripTenantData(context.data) as typeof context.data;
    }

    // Do not inject tenant_id into Feathers find queries. Several services
    // intentionally omit tenant_id from their public DTOs; the generic in-memory
    // adapter would then filter every row out after RLS already did the DB-level
    // isolation. Tenant isolation for reads is enforced by the transaction-local
    // Postgres RLS setting plus the after-hook assertion below.
    return context;
  };

  const assertTenantAfter = async (context: HookContext): Promise<HookContext> => {
    const tenantId = context.params.tenant?.tenant_id;
    if (tenantId && !resultBelongsToTenant(context.result, tenantId)) {
      throw new NotAuthenticated('Tenant isolation check failed');
    }
    return context;
  };

  // This shared gate is also installed by the custom-route registrar. Custom
  // routes are registered after this function and therefore cannot rely on the
  // static service-path loop below to receive tenant write fencing.
  const writeGateBefore = (context: HookContext) => enforceTenantWriteGateForHook(db, context);

  const registerTenantHooks = (): void => {
    for (const path of tenantOwnedServicePaths) {
      const service = safeService(path);
      if (!service) continue;
      service.hooks({
        around: {
          all: [
            async (context: HookContext, next: () => Promise<void>) => {
              const external =
                path === 'gateway' ||
                path === BRANCH_DELETION_REPORT_SERVICE ||
                path === BRANCH_CLEANUP_REPORT_SERVICE ||
                (path === 'branches' && context.method === 'clean') ||
                // Avatar sync opens short tenant units around Slack I/O;
                // ordinary users CRUD and settings mutations remain scoped.
                (path === 'users' && context.method === 'syncAvatars');
              return (external ? tenantIdentityAround : tenantDatabaseScopeAround)(context, next);
            },
          ],
        },
        before: { all: [scopeTenantBefore, writeGateBefore] },
        after: { all: [assertTenantAfter] },
      });
    }
  };

  const registerTenantIdentityHooks = (): void => {
    for (const path of TENANT_IDENTITY_ONLY_SERVICE_PATHS) {
      safeService(path)?.hooks({ around: { all: [tenantIdentityAround] } });
    }
    // These caller-bound credential endpoints cross the executor/provider
    // boundary. Reject a frozen tenant in a short transaction before any file
    // or network side effect; later users-service writes perform their own gate
    // check and OAuth compensates if a freeze begins during the external I/O.
    for (const path of CLAUDE_CREDENTIAL_WRITE_ADMISSION_SERVICE_PATHS) {
      safeService(path)?.hooks({ around: { create: [tenantWriteAdmissionAround] } });
    }
  };

  // Without tenant columns (SQLite / single-tenant), tenant-owned services skip
  // the Postgres RLS/tenant-column mechanics (data stamping, transaction-local
  // RLS GUC) — but they must still enter a tenant DATABASE scope, not merely
  // tenant identity. The scope guard is armed in every mode now, so a
  // tenant-owned request that touched `this.db` with identity alone would trip
  // `MissingTenantDatabaseScopeError`. On SQLite `runWithTenantDatabaseScope`
  // opens no transaction — the scope is a cheap AsyncLocalStorage store — so
  // this satisfies the guard at zero runtime cost and stamps/writes nothing.
  // (`required_from_auth` still runs the full `registerTenantHooks` path.)
  const registerTenantDatabaseScopeForOwnedServices = (): void => {
    for (const path of tenantOwnedServicePaths) {
      safeService(path)?.hooks({
        around: {
          all: [
            async (context: HookContext, next: () => Promise<void>) => {
              const scope =
                path === 'users' && context.method === 'syncAvatars'
                  ? tenantIdentityAround
                  : tenantDatabaseScopeAround;
              return scope(context, next);
            },
          ],
        },
      });
    }
  };

  const realtimeAccessCache = new RealtimeAccessCache({
    branchRepository: branchRepository as unknown as RealtimeAccessBranchRepository,
    sessionsRepository: sessionsRepository as unknown as RealtimeAccessSessionRepository,
  });
  bindRealtimeAccessCacheInvalidation(app, realtimeAccessCache);
  const boardRepository =
    ctx.boardRepository ??
    (new BoardRepository(db) as BoardRepository & RealtimeAccessBoardRepository);
  const boardCommentsRepository = new BoardCommentsRepository(db);
  const boardObjectsRepository = new BoardObjectRepository(db);
  const cardRepository = new CardRepository(db);

  const authorizeExternalBoard = async (
    context: HookContext,
    boardId: string | undefined,
    mode: 'view' | 'mutate',
    action: string
  ): Promise<HookContext> => {
    await authorizeCallerBoard(boardRepository, context.params, boardId, mode, action);
    return context;
  };

  const boardObjectAccess =
    (action: string) =>
    async (context: HookContext): Promise<HookContext> => {
      if (!context.params.provider) return context;
      const user = context.params.user;
      if (!user) throw new NotAuthenticated('Authentication required');
      const data = context.data as
        | { board_id?: BoardID; branch_id?: import('@agor/core/types').BranchID }
        | undefined;
      if (user._isServiceAccount || hasMinimumRole(user.role, ROLES.ADMIN)) {
        // The bypass skips RBAC, not tenancy: a new placement's board and branch must be in this tenant.
        if (context.method === 'create') {
          const [board, branch] = await Promise.all([
            data?.board_id ? boardRepository.findById(data.board_id).catch(() => null) : null,
            data?.branch_id ? branchRepository.findById(data.branch_id).catch(() => null) : null,
          ]);
          if (!board || !branch) throw new Forbidden(`Board resource is unavailable to ${action}`);
        }
        return context;
      }

      if (context.method === 'create') {
        if (!data?.board_id || !data.branch_id) {
          throw new Forbidden(`Board resource is unavailable to ${action}`);
        }
        const [canMutateBoard, canViewBranch] = await Promise.all([
          boardRepository.canMutate(data.board_id, user.user_id as UUID).catch(() => false),
          boardObjectsRepository
            .canViewBranchReference(user.user_id as UUID, data.branch_id)
            .catch(() => false),
        ]);
        if (!canMutateBoard || !canViewBranch) {
          throw new Forbidden(`Board resource is unavailable to ${action}`);
        }
        return context;
      }

      const existing =
        typeof context.id === 'string'
          ? await boardObjectsRepository.findVisibleByObjectId(user.user_id as UUID, context.id)
          : null;
      if (!existing) throw new Forbidden(`Board resource is unavailable to ${action}`);
      await authorizeExternalBoard(context, existing.board_id, 'mutate', action);
      return context;
    };

  const boardCommentAccess =
    (mode: 'view' | 'author', action: string) =>
    async (context: HookContext): Promise<HookContext> => {
      const user = context.params.user;
      if (!context.params.provider) return context;
      if (!user) throw new NotAuthenticated('Authentication required');
      if (user._isServiceAccount || hasMinimumRole(user.role, ROLES.ADMIN)) return context;

      const data = context.data as Partial<import('@agor/core/types').BoardComment> | undefined;
      const existing =
        typeof context.id === 'string'
          ? await boardCommentsRepository.findVisibleById(user.user_id as UUID, context.id)
          : undefined;
      // Every non-create comment method authorizes the stored comment.
      if (context.method !== 'create' && !existing) {
        throw new Forbidden(`Board resource is unavailable to ${action}`);
      }
      if (existing) context.id = existing.comment_id;
      if (context.method === 'create') {
        const allowed = data
          ? await boardCommentsRepository.canViewReferences(user.user_id as UUID, data)
          : false;
        if (!allowed) throw new Forbidden(`Board resource is unavailable to ${action}`);
      }

      // A comment's authorization anchor is immutable. Moving an existing
      // thread to a different board/branch/session/task/message would turn an
      // author-only content edit into an ACL mutation and risks publication to
      // a resource the caller could not previously address.
      if (existing && data) {
        for (const field of [
          'board_id',
          'branch_id',
          'session_id',
          'task_id',
          'message_id',
          'parent_comment_id',
        ] as const) {
          if (Object.hasOwn(data, field) && data[field] !== existing[field]) {
            throw new Forbidden(
              `Board comment attachments cannot be changed while trying to ${action}`
            );
          }
        }
      }
      if (mode === 'author' && existing?.created_by !== user.user_id) {
        throw new Forbidden(`Only the comment author may ${action}`);
      }
      return context;
    };

  const enforcePublicBoardCommentCreate = async (context: HookContext): Promise<HookContext> => {
    if (context.params.provider) {
      context.data = publicBoardCommentCreateInput(context.data) as typeof context.data;
    }
    return context;
  };

  const enforcePublicBoardCommentPatch = async (context: HookContext): Promise<HookContext> => {
    if (context.params.provider) {
      context.data = publicBoardCommentPatchInput(context.data) as typeof context.data;
    }
    return context;
  };

  const rejectExternalBoardCommentUpdate = async (context: HookContext): Promise<HookContext> => {
    if (context.params.provider) {
      // Complete row replacement has no public use case and would require a
      // client to submit server-owned identity/audience/reaction state.
      rejectPublicBoardCommentUpdate();
    }
    return context;
  };

  const cardAccess =
    (mode: 'view' | 'mutate', action: string) =>
    async (context: HookContext): Promise<HookContext> => {
      const requestedBoardId = (context.data as { board_id?: string } | undefined)?.board_id;
      const user = context.params.user;
      const requiresVisibleResolution =
        Boolean(context.params.provider) &&
        user &&
        !user._isServiceAccount &&
        !hasMinimumRole(user.role, ROLES.ADMIN);
      const existing =
        typeof context.id === 'string'
          ? requiresVisibleResolution
            ? await cardRepository.findVisibleById(user.user_id as UUID, context.id)
            : await cardRepository.findById(context.id)
          : undefined;
      // Every non-create card method authorizes the stored card, never only the payload board.
      if (requiresVisibleResolution && context.method !== 'create' && !existing) {
        throw new Forbidden(`Board resource is unavailable to ${action}`);
      }
      if (existing) context.id = existing.card_id;
      const existingBoardId = existing?.board_id;
      await authorizeExternalBoard(context, existingBoardId ?? requestedBoardId, mode, action);
      if (existingBoardId && requestedBoardId && requestedBoardId !== existingBoardId) {
        await authorizeExternalBoard(context, requestedBoardId, mode, action);
      }
      return context;
    };

  const invalidateRealtimeBranchAccess = async (branchId: unknown): Promise<void> => {
    if (typeof branchId !== 'string' || branchId.length === 0) return;
    realtimeAccessCache.invalidateBranch(branchId);
    try {
      const branch = await branchRepository.findById(branchId);
      if (branch) realtimeAccessCache.invalidateBranch(branch.branch_id);
    } catch {
      // Best-effort cache invalidation only.
    }
  };

  const invalidateRealtimeBranchFromResult = async (context: HookContext): Promise<HookContext> => {
    const branchId =
      (context.result as { branch_id?: unknown } | undefined)?.branch_id ?? context.id;
    await invalidateRealtimeBranchAccess(branchId);
    return context;
  };

  const captureBranchRemovalRealtimeVisibility = async (
    context: HookContext
  ): Promise<HookContext> => {
    const loadedBranch = (context.params as AuthenticatedParams & { branch?: Branch }).branch;
    const branch =
      loadedBranch ??
      (typeof context.id === 'string' ? await branchRepository.findById(context.id) : null);
    if (!branch) {
      throw new NotFound(`Branch not found: ${String(context.id)}`);
    }

    await captureBranchRemovalVisibility({
      params: context.params,
      branchRepository,
      branchId: branch.branch_id,
      realtimeAccessCache,
    });
    return context;
  };

  const captureBoardRemovalRealtimeVisibility = async (
    context: HookContext
  ): Promise<HookContext> => {
    if (typeof context.id !== 'string') throw new BadRequest('Board ID is required');
    const board = await boardRepository.findBySlugOrId(context.id);
    if (!board) throw new NotFound(`Board not found: ${String(context.id)}`);
    const visibleUserIds = new Set<UserID>(
      (await boardRepository.findRealtimeViewUserIds(board.board_id as BoardID)) as UserID[]
    );
    setBoardRemovalRealtimeVisibility(context.params, board.board_id as BoardID, {
      mode: 'explicitUsers',
      userIds: visibleUserIds,
    });
    return context;
  };

  safeService('agentic-tool-settings')?.hooks({
    before: {
      patch: [requireMinimumRole(ROLES.ADMIN, 'manage workspace agentic tools')],
    },
  });

  safeService('agentic-tool-presets')?.hooks({
    before: {
      create: [requireMinimumRole(ROLES.ADMIN, 'manage agentic tool presets')],
      patch: [requireMinimumRole(ROLES.ADMIN, 'manage agentic tool presets')],
      remove: [requireMinimumRole(ROLES.ADMIN, 'manage agentic tool presets')],
    },
  });

  const invalidateRealtimeBranchFromRoute = async (context: HookContext): Promise<HookContext> => {
    await invalidateRealtimeBranchAccess(context.params.route?.id);
    return context;
  };

  const clearRealtimeBranchVisibility = (context: HookContext): HookContext => {
    realtimeAccessCache.clearVisibility();
    return context;
  };

  const scheduleRealtimeAuthorizationInvalidation = (
    context: HookContext,
    mode: Exclude<RealtimeAuthorizationInvalidationMode, 'none'>
  ): HookContext => {
    const affectedBranchId =
      mode === 'cache' ? undefined : authorizationInvalidationBranchId(context);
    // A branch-scoped revocation without a validated target fails closed.
    const branchScoped = mode === 'branch' && affectedBranchId !== undefined;
    deferWithTenantContext(
      context.params,
      async () => {
        app.emit('realtime:authorization-invalidated', {
          tenantId: requireCurrentTenantId(),
          // Kept true for branch scope so pre-scope replicas still evict.
          disconnectSockets: mode !== 'cache',
          ...(affectedBranchId ? { affectedBranchId } : {}),
          ...realtimeAuthorizationInvalidationSubject(context, mode),
          ...(branchScoped ? { revocationScope: BRANCH_REVOCATION_SCOPE } : {}),
        });
      },
      () => console.warn('[realtime] Failed to schedule authorization eviction')
    );
    return context;
  };

  const evictStaleRealtimeAuthorization = (context: HookContext): HookContext => {
    const mode = classifyRealtimeAuthorizationInvalidation(context);
    return mode === 'none' ? context : scheduleRealtimeAuthorizationInvalidation(context, mode);
  };

  for (const path of [
    ...Object.values(OWNERSHIP_TRANSFER_SERVICES),
    'branches/:id/permissions',
    'boards/:id/permissions',
    'groups',
    'group-memberships',
    'board-objects',
    'branches',
    'boards',
    'users',
  ]) {
    safeService(path)?.hooks({
      after: {
        create: [evictStaleRealtimeAuthorization],
        update: [evictStaleRealtimeAuthorization],
        patch: [evictStaleRealtimeAuthorization],
        remove: [evictStaleRealtimeAuthorization],
      },
    });
  }

  /**
   * Snapshot tenant principals before an authority-changing write. Publication
   * after the write cannot use the new branch audience: the principal who was
   * just removed is precisely the browser that must clear its old rows. The
   * ID-only repository projection keeps this control signal independent of
   * user credential/profile material.
   */
  const captureMarketplaceInvalidationTargets = async (
    context: HookContext
  ): Promise<HookContext> => captureMarketplaceTargets(context, usersRepository, app);
  const publishMarketplaceInvalidation = (context: HookContext): HookContext =>
    publishCapturedMarketplaceInvalidation(context, app);
  const captureBoardAlignedBranchMarketplaceTargets = async (
    context: HookContext
  ): Promise<HookContext> => {
    const items = Array.isArray(context.data) ? context.data : [context.data];
    const changesAlignedBranchVisibility = items.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        itemHasAnyField(item as Record<string, unknown>, ['access_mode', 'default_others_can'])
    );
    return changesAlignedBranchVisibility
      ? captureMarketplaceInvalidationTargets(context)
      : context;
  };

  /**
   * Authorization chain shared by the two externally-initiated prompt writes,
   * `messages.create` and `tasks.create`.
   *
   * Branch authorization is always load-bearing. `unix_user_mode` separately
   * decides whether the session may execute as the
   *    execution-home key it was stamped with. Only `delegated` consumes the
   *    stamp; `simple` and `sandbox` do not. Once the creator's key changes,
   *    the stamp names an identity the user no longer has and the SDK state
   *    lives in a home directory this instance cannot reach, so the prompt is
   *    refused. Branch permissions have no bearing on that execution-home
   *    check.
   *
   * The session load is the precondition of both, and is memoised per request.
   */
  const promptWriteGuards = [
    resolveSessionContext(),
    loadSession(sessionsRepository),
    ...(executionMode.requiresExecutionHomeKey
      ? [validateSessionUnixUsername(usersRepository)]
      : []),
    loadBranchFromSession(branchRepository),
    ensureCanPromptInSession({ ...superadminOpts, branchRepository }), // Require 'prompt' (or 'session' for own sessions)
  ];

  // ============================================================================
  // Messages hooks
  // ============================================================================

  const protectWidgetMessageWrites = protectExternalWidgetMessageWrites((messageId) =>
    messagesService.findByIdForScopeCheck(messageId as MessageID)
  );
  const protectProviderFailureMetadata = protectExternalProviderFailureMetadata((messageId) =>
    messagesService.findByIdForScopeCheck(messageId as MessageID)
  );
  const protectPermissionMessageWrites = protectExternalPermissionMessageWrites((messageId) =>
    messagesService.findByIdForScopeCheck(messageId as MessageID)
  );

  app.service('messages').hooks({
    before: {
      all: [typedValidateQuery(messageQueryValidator), requireAuth],
      find: [scopeFindToAccessibleSessionsSql(superadminOpts)],
      get: [
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureCanView(superadminOpts), // Require 'view' permission
      ],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create messages'),
        validateMessageCreate,
        protectProviderFailureMetadata,
        protectWidgetMessageWrites,
        protectPermissionMessageWrites,
        ...promptWriteGuards,
        // Reclassify executor-scoped credential and narrow provider-credit
        // failures structurally, never by matching arbitrary provider text.
        classifyMissingCredentialFailure(
          db,
          taskRepository,
          sessionsRepository,
          AGENTIC_TOOL_DISPLAY_NAMES
        ),
      ],
      update: [
        protectProviderFailureMetadata,
        protectWidgetMessageWrites,
        protectPermissionMessageWrites,
      ],
      patch: [
        requireMinimumRole(ROLES.MEMBER, 'update messages'),
        protectProviderFailureMetadata,
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureCanPromptInSession({ ...superadminOpts, branchRepository }),
        protectWidgetMessageWrites,
        protectPermissionMessageWrites,
      ],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete messages'),
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureCanPromptInSession({ ...superadminOpts, branchRepository }),
        protectWidgetMessageWrites,
        protectPermissionMessageWrites,
      ],
    },
    after: {
      all: [redactMessageSlackConnect],
      create: [gatewayRouteHook],
      patch: [
        async (context: HookContext<Board>) => {
          // Detect permission resolution and notify executor via IPC
          const message = context.result as import('@agor/core/types').Message;

          // Only process permission_request messages
          if (message.type !== 'permission_request') {
            return context;
          }

          // Check if the message content has approval status
          const content = message.content;
          if (typeof content !== 'object' || !content || Array.isArray(content)) {
            return context;
          }

          const contentObj = content as unknown as Record<string, unknown>;
          const status = contentObj.status;
          if (status !== 'approved' && status !== 'denied') {
            return context;
          }

          // Permission was resolved! Notify the executor via IPC
          console.log(`[daemon] Permission ${status} for request ${contentObj.request_id}`);

          // NOTE: Permission decisions are handled by the executor listening to WebSocket permission events
          // No IPC needed - executor subprocess watches for permission message updates via WebSocket
          console.log('[daemon] Permission decision will be delivered to executor via WebSocket');

          return context;
        },
      ],
    },
  });

  // ============================================================================
  // Board objects hooks
  // ============================================================================
  safeService('board-objects')?.hooks({
    before: {
      all: [rejectNonScalarExternalId, typedValidateQuery(boardObjectQueryValidator), requireAuth],
      // Board-objects may reference a branch or may be loose board/card/layout
      // rows. The service composes this marker into an object-specific SQL
      // predicate: branch-bound rows require branch access; loose rows require
      // board visibility.
      find: [scopeReadToAccessibleBoardsSql(superadminOpts)],
      get: [scopeReadToAccessibleBoardsSql(superadminOpts)],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create board objects'),
        boardObjectAccess('create board objects'),
      ],
      update: [
        requireMinimumRole(ROLES.MEMBER, 'update board objects'),
        boardObjectAccess('update board objects'),
      ],
      patch: [
        requireMinimumRole(ROLES.MEMBER, 'update board objects'),
        boardObjectAccess('update board objects'),
      ],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete board objects'),
        boardObjectAccess('delete board objects'),
      ],
    },
    after: {
      // Repos/MCP creation inserts placement in the same outer transaction as
      // the branch. Remote publishers must not authorize it before commit.
      create: [publishCommittedServiceEvent],
    },
  });

  // ============================================================================
  // Card types, cards, artifacts hooks
  // ============================================================================

  safeService('card-types')?.hooks({
    before: {
      all: [requireAuth],
      create: [requireMinimumRole(ROLES.MEMBER, 'create card types')],
      update: [requireMinimumRole(ROLES.MEMBER, 'update card types')],
      patch: [requireMinimumRole(ROLES.MEMBER, 'update card types')],
      remove: [requireMinimumRole(ROLES.MEMBER, 'delete card types')],
    },
  });

  safeService('cards')?.hooks({
    before: {
      all: [rejectNonScalarExternalId, requireAuth],
      find: [scopeFindToAccessibleBoardsSql(superadminOpts)],
      get: [cardAccess('view', 'view this card')],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create cards'),
        cardAccess('mutate', 'create cards'),
        injectCreatedBy(),
      ],
      update: [
        requireMinimumRole(ROLES.MEMBER, 'update cards'),
        cardAccess('mutate', 'update this card'),
      ],
      patch: [
        requireMinimumRole(ROLES.MEMBER, 'update cards'),
        cardAccess('mutate', 'update this card'),
      ],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete cards'),
        cardAccess('mutate', 'delete this card'),
      ],
    },
  });

  /**
   * Before-hook for artifacts patch/remove: only the creator or an
   * admin/superadmin may modify an artifact. Without this, any `member` could
   * PATCH /artifacts/:id and rename, re-board, archive, or unpublish another
   * user's artifact — role-only gating is not enough.
   *
   * Runs AFTER requireMinimumRole (which guarantees `params.user`), skips
   * internal calls (no provider) and explicit daemon service accounts.
   */
  const ensureArtifactOwnerOrAdmin = () => async (context: HookContext) => {
    if (!context.params.provider) return context;
    const user = (context.params as { user?: User })?.user;
    if (!user) throw new NotAuthenticated('Authentication required');
    if ((user as unknown as { _isServiceAccount?: boolean })._isServiceAccount) return context;
    if (hasMinimumRole(user.role, ROLES.ADMIN)) return context;

    const artifactId = context.id;
    if (artifactId === undefined || artifactId === null) return context;
    const artifactRepo = new ArtifactRepository(db);
    const artifact = await artifactRepo.findById(String(artifactId));
    if (!artifact) {
      throw new Forbidden(`Artifact ${artifactId} not found or not accessible`);
    }
    if (artifact.created_by && artifact.created_by === user.user_id) return context;
    throw new Forbidden(
      "Only the artifact's creator or an admin may modify it. Use agor_artifacts_publish to create your own copy."
    );
  };

  safeService('artifacts')?.hooks({
    before: {
      all: [rejectNonScalarExternalId, requireAuth],
      find: [scopeFindToAccessibleBranchesSql(superadminOpts)],
      create: [requireMinimumRole(ROLES.MEMBER, 'create artifacts'), injectCreatedBy()],
      publishFromExecutor: [requireMinimumRole(ROLES.MEMBER, 'publish artifacts')],
      validateFromExecutor: [requireMinimumRole(ROLES.MEMBER, 'validate artifacts')],
      patch: [requireMinimumRole(ROLES.MEMBER, 'update artifacts'), ensureArtifactOwnerOrAdmin()],
      remove: [requireMinimumRole(ROLES.MEMBER, 'delete artifacts'), ensureArtifactOwnerOrAdmin()],
    },
    // Publishing and moving an artifact write its board placement.
    error: { all: [boardObjectValidationAsBadRequest] },
  } as never);

  // Custom REST routes for artifact payload and console
  {
    registerTenantScopedAuthenticatedRoute(
      app,
      '/artifacts/:id/payload',
      {
        async find(_params: RouteParams) {
          const artifactId = _params.route?.id;
          if (!artifactId) throw new Error('Artifact ID required');
          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          return artifactsService.getPayload(artifactId, _params.user?.user_id);
        },
      },
      { find: { role: ROLES.VIEWER, action: 'get artifact payload' } },
      requireAuth
    );

    registerTenantScopedAuthenticatedRoute(
      app,
      '/artifacts/:id/console',
      {
        async create(
          data: {
            entries: Array<{ timestamp: number; level: string; message: string }>;
            content_hash?: string;
          },
          _params: RouteParams
        ) {
          const artifactId = _params.route?.id;
          if (!artifactId) throw new Error('Artifact ID required');
          const userId = _params.user?.user_id;
          if (!userId) throw new Error('Authenticated user required');
          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          // Visibility check: only viewers who can see the artifact may
          // append to its console buffer. Without this any member could
          // write spam into another artifact's logs.
          const artifact = await artifactsService.get(artifactId);
          if (!artifactsService.isVisibleTo(artifact, userId)) {
            throw new Error(`Artifact ${artifactId} not found`);
          }
          await artifactsService.appendConsoleLogs(
            artifactId,
            userId,
            data.entries as never,
            data.content_hash
          );
          return { success: true };
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'post artifact console logs' },
      },
      requireAuth
    );

    registerTenantScopedAuthenticatedRoute(
      app,
      '/artifacts/:id/sandpack-error',
      {
        async create(
          data: import('@agor/core/types').ArtifactSandpackReport,
          _params: RouteParams
        ) {
          const artifactId = _params.route?.id;
          if (!artifactId) throw new Error('Artifact ID required');
          const userId = _params.user?.user_id;
          if (!userId) throw new Error('Authenticated user required');
          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          const artifact = await artifactsService.get(artifactId);
          if (!artifactsService.isVisibleTo(artifact, userId)) {
            throw new Error(`Artifact ${artifactId} not found`);
          }
          await artifactsService.setSandpackError(
            artifactId,
            userId,
            data.error,
            data.status,
            data.content_hash,
            data.compilation_status
          );
          return { success: true };
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'post artifact sandpack error' },
      },
      requireAuth
    );

    // ── Runtime query responses ────────────────────────────────────────────
    // Browser POSTs the iframe's `agor:result` payload here. Path encodes
    // the request id so the daemon can correlate to a pending query in
    // memory. The caller must be the same user that issued the original
    // query — the service-side check rejects mismatches silently.
    //
    // The injected agor-runtime.js caps replies (200KB document HTML, 50
    // nodes per query, 50KB outerHTML per node), but a malicious or buggy
    // browser could bypass the runtime and POST a much larger body. Cap
    // here too so a wrongly-sized payload doesn't bloat the daemon's
    // pending-query map or the agent's MCP context.
    const RUNTIME_RESPONSE_BYTE_CAP = 512 * 1024;
    registerTenantScopedAuthenticatedRoute(
      app,
      '/artifacts/:id/runtime-response/:requestId',
      {
        async create(
          data: { ok: boolean; result?: unknown; error?: string },
          _params: RouteParams
        ) {
          const requestId = _params.route?.requestId;
          if (!requestId) throw new Error('Request ID required');
          const userId = _params.user?.user_id;
          if (!userId) throw new Error('Authenticated user required');

          // Defensive size cap. JSON.stringify is the cheapest faithful
          // measurement of "how big is this payload going to be when we
          // hand it to the agent." Round trips through the runtime stay
          // well under this in practice.
          let payloadOk = data.ok;
          let payloadResult = data.result;
          let payloadError = data.error;
          try {
            const measured = JSON.stringify(payloadResult ?? null);
            if (measured.length > RUNTIME_RESPONSE_BYTE_CAP) {
              payloadOk = false;
              payloadResult = undefined;
              payloadError = `Runtime response exceeded ${RUNTIME_RESPONSE_BYTE_CAP} bytes (got ${measured.length}). Reduce maxNodes or use a more specific selector.`;
            }
          } catch (err) {
            payloadOk = false;
            payloadResult = undefined;
            payloadError = `Runtime response was not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`;
          }

          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          artifactsService.resolveRuntimeQuery({
            requestId,
            responderUserId: userId,
            ok: payloadOk,
            result: payloadResult,
            error: payloadError,
          });
          return { received: true };
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'post artifact runtime response' },
      },
      requireAuth
    );

    // ── Trust grants (TOFU consent flow) ───────────────────────────────────
    // Per-artifact: POST creates a grant covering the artifact's currently-
    // requested env vars and grants. Caller MUST be authenticated; the grant
    // is attributed to the calling user.
    registerTenantScopedAuthenticatedRoute(
      app,
      '/artifacts/:id/trust',
      {
        async create(
          data: { scopeType: import('@agor/core/types').ArtifactTrustScopeType },
          _params: RouteParams
        ) {
          const artifactId = _params.route?.id;
          if (!artifactId) throw new Error('Artifact ID required');
          const userId = _params.user?.user_id;
          if (!userId) throw new Error('Authenticated user required');
          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          // The consent surface (env vars + grants) is derived server-side
          // from the artifact's current request. The client only nominates
          // the scope; the server decides what the grant covers. This stops
          // a confused/malicious client from persisting a grant whose
          // covered set diverges from what the server will actually inject.
          return artifactsService.grantTrust({
            userId,
            artifactId,
            scopeType: data.scopeType,
          });
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'create artifact trust grant' },
      },
      requireAuth
    );

    // List the calling user's active trust grants. Used by the settings page.
    registerTenantScopedAuthenticatedRoute(
      app,
      '/me/artifact-trust-grants',
      {
        async find(params: RouteParams) {
          const userId = params.user?.user_id;
          if (!userId) throw new Error('Authenticated user required');
          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          return artifactsService.listTrustGrants(userId);
        },
        async remove(id: unknown, params: RouteParams) {
          const userId = params.user?.user_id;
          if (!userId) throw new Error('Authenticated user required');
          const grantId = String(id);
          const artifactsService = app.service('artifacts') as unknown as ArtifactsService;
          await artifactsService.revokeTrustGrant(userId, grantId);
          return { revoked: true, grantId };
        },
      },
      {
        find: { role: ROLES.VIEWER, action: 'list artifact trust grants' },
        remove: { role: ROLES.MEMBER, action: 'revoke artifact trust grant' },
      },
      requireAuth
    );
  }

  // ============================================================================
  // Board comments, repos, branches hooks
  // ============================================================================

  safeService('board-comments')?.hooks({
    before: {
      all: [rejectNonScalarExternalId, typedValidateQuery(boardCommentQueryValidator), requireAuth],
      find: [scopeFindToAccessibleBoardsSql(superadminOpts)],
      get: [boardCommentAccess('view', 'view this board comment')],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create board comments'),
        enforcePublicBoardCommentCreate,
        boardCommentAccess('view', 'comment on this board'),
        injectCreatedBy(),
      ],
      update: [
        requireMinimumRole(ROLES.MEMBER, 'update board comments'),
        rejectExternalBoardCommentUpdate,
        boardCommentAccess('author', 'update this board comment'),
      ],
      patch: [
        requireMinimumRole(ROLES.MEMBER, 'update board comments'),
        enforcePublicBoardCommentPatch,
        boardCommentAccess('author', 'update this board comment'),
      ],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete board comments'),
        boardCommentAccess('author', 'delete this board comment'),
      ],
    },
  });

  app.service('repos').hooks({
    before: {
      all: [typedValidateQuery(repoQueryValidator), requireAuth],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create repositories'),
        requireAdminForEnvConfig(),
        validateRepoEnvPolicyHook(config),
      ],
      update: [
        requireMinimumRole(ROLES.MEMBER, 'update repositories'),
        requireAdminForEnvConfig(),
        validateRepoEnvPolicyHook(config),
      ],
      patch: [
        requireMinimumRole(ROLES.MEMBER, 'update repositories'),
        requireAdminForEnvConfig(),
        validateRepoEnvPolicyHook(config),
      ],
      remove: [requireMinimumRole(ROLES.MEMBER, 'delete repositories')],
    },
    after: {
      patch: [realignRepoOriginAfterPatchHook()],
    },
  });

  const ensureCanChangeBranchBoard = async (context: HookContext): Promise<HookContext> => {
    if (!context.params.provider) return context;
    const user = context.params.user;
    if (!user) throw new NotAuthenticated('Authentication required');
    if (user._isServiceAccount || hasMinimumRole(user.role, ROLES.ADMIN)) return context;

    const values = Array.isArray(context.data) ? context.data : [context.data];
    for (const value of values as Array<Partial<Branch> | undefined>) {
      if (!value) continue;
      const previousBoardId = context.params.branch?.board_id;
      const boardWasSupplied = context.method === 'create' || Object.hasOwn(value, 'board_id');
      if (!boardWasSupplied || previousBoardId === value.board_id) continue;

      const userId = user.user_id as UUID;
      if (previousBoardId) {
        const canDetach = await boardRepository
          .canMutate(previousBoardId, userId)
          .catch(() => false);
        if (!canDetach) {
          throw new Forbidden('Board Editor or Manager access is required to detach this branch');
        }
      }
      if (value.board_id) {
        const targetBoard = await boardRepository.findBySlugOrId(value.board_id);
        const canAttach = targetBoard
          ? await new CapabilityPolicyRepository(db)
              .resolveBoardAccess(targetBoard.board_id, userId as UserID)
              .then((access) => access.capabilities.includes('board.attach_branch'))
              .catch(() => false)
          : false;
        if (!canAttach) {
          throw new Forbidden('Board Editor or Manager access is required to attach a branch');
        }
      }
    }
    return context;
  };

  const branchUpdateAuthorization = [
    requireMinimumRole(ROLES.MEMBER, 'update branches'),
    requireAdminForEnvConfig(),
    validateBranchEnvPolicyHook(config),
    loadBranch(branchRepository),
    ensureBranchPermission('all', 'update branches', superadminOpts),
    ensureCanChangeBranchBoard,
    captureMarketplaceInvalidationTargets,
  ];

  const publishCommittedBoardMove = (context: HookContext): HookContext => {
    if (!context.event || !context.data || !Object.hasOwn(context.data, 'board_id')) return context;
    // Board moves can join an outer admission transaction (e.g. unarchive).
    // Feathers' automatic event fires when this nested method returns, not when
    // that transaction commits. Replace only this event with the existing queue;
    // rollback drops it, and successful commit emits it exactly once.
    return publishCommittedServiceEvent(context);
  };

  app.service('branches').hooks({
    before: {
      all: [typedValidateQuery(branchQueryValidator), requireAuth],
      find: [scopeFindToAccessibleBranchesSql(superadminOpts)],
      get: [
        loadBranch(branchRepository),
        ensureCanView(superadminOpts), // Require 'view' permission to read branch
      ],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create branches'),
        requireAdminForEnvConfig(),
        validateBranchEnvPolicyHook(config),
        ensureCanChangeBranchBoard,
        injectCreatedBy(),
        bindPrimaryOwnerToCreatedBy(),
      ],
      update: [...branchUpdateAuthorization],
      patch: [...branchUpdateAuthorization],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete branches'),
        loadBranch(branchRepository),
        ensureBranchPermission('all', 'delete branches', superadminOpts),
        captureBranchRemovalRealtimeVisibility,
        captureMarketplaceInvalidationTargets,
      ],
    },
    after: {
      create: [invalidateRealtimeBranchFromResult, publishCommittedServiceEvent],
      update: [
        invalidateRealtimeBranchFromResult,
        publishMarketplaceInvalidation,
        publishCommittedBoardMove,
      ],
      patch: [
        invalidateRealtimeBranchFromResult,
        publishMarketplaceInvalidation,
        publishCommittedBoardMove,
      ],
      remove: [
        invalidateRealtimeBranchFromResult,
        publishMarketplaceInvalidation,
        (context: HookContext) => {
          if ((context.result as Branch | undefined)?.deletion_status) context.event = null;
          return context;
        },
      ],
    },
  });

  type BranchCustomHookRegistrar = {
    hooks(options: {
      before: Record<
        'ensureTeammateKnowledgeNamespace' | 'clean',
        Array<(context: HookContext) => HookContext>
      >;
    }): void;
  };
  (app.service('branches') as unknown as BranchCustomHookRegistrar).hooks({
    before: {
      clean: [requireMinimumRole(ROLES.MEMBER, 'clean branches')],
      ensureTeammateKnowledgeNamespace: [
        requireMinimumRole(ROLES.MEMBER, 'create teammate knowledge namespaces'),
      ],
    },
  });

  // ============================================================================
  // Knowledge hooks
  // ============================================================================

  safeService('kb/namespaces')?.hooks({
    before: {
      all: [requireAuth],
      create: [requireMinimumRole(ROLES.MEMBER, 'create knowledge namespaces')],
      patch: [requireMinimumRole(ROLES.MEMBER, 'update knowledge namespaces')],
      update: [requireMinimumRole(ROLES.MEMBER, 'update knowledge namespaces')],
      remove: [requireMinimumRole(ROLES.MEMBER, 'delete knowledge namespaces')],
      saveWithAcl: [requireMinimumRole(ROLES.MEMBER, 'save knowledge namespace permissions')],
      listAcl: [requireMinimumRole(ROLES.MEMBER, 'manage knowledge namespace permissions')],
      setAcl: [requireMinimumRole(ROLES.MEMBER, 'manage knowledge namespace permissions')],
      removeAcl: [requireMinimumRole(ROLES.MEMBER, 'manage knowledge namespace permissions')],
    },
  } as never);

  safeService(KNOWLEDGE_TRANSFER.path)?.hooks({
    before: { all: [requireAuth, requireMinimumRole(ROLES.MEMBER, 'transfer knowledge')] },
    after: { create: [suppressKnowledgeCommandRealtimeEvent] },
  });

  safeService('kb/documents')?.hooks({
    before: {
      all: [typedValidateQuery(knowledgeDocumentQueryValidator), requireAuth],
      create: [requireMinimumRole(ROLES.MEMBER, 'create knowledge documents')],
      patch: [requireMinimumRole(ROLES.MEMBER, 'update knowledge documents')],
      update: [requireMinimumRole(ROLES.MEMBER, 'update knowledge documents')],
      remove: [requireMinimumRole(ROLES.MEMBER, 'delete knowledge documents')],
    },
  });

  safeService('kb/document-edits')?.hooks({
    before: {
      all: [requireAuth, requireMinimumRole(ROLES.MEMBER, 'edit knowledge documents')],
    },
    after: {
      create: [suppressKnowledgeCommandRealtimeEvent],
    },
  });

  safeService('kb/versions')?.hooks({
    before: {
      all: [requireAuth],
    },
  });

  safeService('kb/search')?.hooks({
    before: {
      all: [requireAuth],
    },
    after: {
      create: [suppressKnowledgeCommandRealtimeEvent],
    },
  });

  safeService('kb/settings')?.hooks({
    before: {
      all: [requireAuth, requireMinimumRole(ROLES.ADMIN, 'configure Knowledge semantic search')],
    },
  });

  safeService('kb/indexing/status')?.hooks({
    before: {
      all: [requireAuth, requireMinimumRole(ROLES.ADMIN, 'view Knowledge indexing status')],
    },
  });

  safeService('kb/indexing/reindex')?.hooks({
    before: {
      all: [requireAuth, requireMinimumRole(ROLES.ADMIN, 'reindex Knowledge embeddings')],
    },
    after: {
      create: [suppressKnowledgeCommandRealtimeEvent],
    },
  });

  (safeService('kb/graph') as { hooks?: (options: unknown) => void } | undefined)?.hooks?.({
    before: {
      all: [requireAuth],
      create: [requireMinimumRole(ROLES.MEMBER, 'link knowledge graph nodes')],
      link: [requireMinimumRole(ROLES.MEMBER, 'link knowledge graph nodes')],
    },
  });

  // ============================================================================
  // MCP servers hooks
  // ============================================================================

  const presentMcpOAuthPolicies = async (context: HookContext): Promise<HookContext> => {
    if (Array.isArray(context.result)) {
      context.result = await presentMCPServerOAuthPolicies(context.result);
    } else if (context.result?.data && Array.isArray(context.result.data)) {
      context.result.data = await presentMCPServerOAuthPolicies(context.result.data);
    } else if (context.result?.mcp_server_id) {
      [context.result] = await presentMCPServerOAuthPolicies([context.result]);
    }
    return context;
  };

  // Writes are decided by `mcp_member_policy` plus ownership, not by role
  // alone — see `authorizeMcpServerWrite`. Reads are narrowed to the servers
  // the caller may use, because a private server is another user's
  // configuration and credential, not shared tenant configuration.
  const authorizeMcpServerWriteHook = createMcpServerWriteAuthorizationHook(db) as unknown as (
    context: HookContext
  ) => Promise<HookContext>;

  const validateMcpServerOAuthCompatibility = async (
    context: HookContext
  ): Promise<HookContext> => {
    const items = Array.isArray(context.data) ? context.data : [context.data];
    try {
      for (const item of items) {
        assertPublicMCPOAuthCompatibilityMode(
          item && typeof item === 'object' ? (item as { auth?: unknown }).auth : undefined
        );
      }
    } catch (error) {
      throw new BadRequest(error instanceof Error ? error.message : 'Invalid MCP OAuth policy');
    }
    return context;
  };

  const scopeMcpServerFindToUsable = async (context: HookContext): Promise<HookContext> => {
    const caller = resolveMcpCaller(context.params);
    if (caller.kind === 'internal' || caller.kind === 'service-account') return context;
    if (caller.kind === 'anonymous') throw new NotAuthenticated('Authentication required');
    const user = caller.user;
    if (!hasMinimumRole(user.role, ROLES.ADMIN)) {
      // Do not trust a caller-supplied usableByUserId; it is an internal
      // authorization filter, not a public query capability.
      context.params.query = {
        ...(context.params.query ?? {}),
        usableByUserId: user.user_id,
      };
    }
    return context;
  };

  const denyMcpServerGetOfAnotherUsersPrivate = async (
    context: HookContext
  ): Promise<HookContext> => {
    const caller = resolveMcpCaller(context.params);
    if (caller.kind === 'internal' || caller.kind === 'service-account') return context;
    if (caller.kind === 'anonymous') throw new NotAuthenticated('Authentication required');
    const user = caller.user;
    if (hasMinimumRole(user.role, ROLES.ADMIN)) return context;
    if (!isMCPServerUsableBy(context.result as MCPServer, user.user_id)) {
      throw new NotFound(`MCP server not found: ${String(context.id)}`);
    }
    return context;
  };

  safeService('mcp-servers')?.hooks({
    before: {
      // Authentication must run before query parsing so unauthenticated callers
      // cannot use validation errors as a schema oracle.
      all: [requireAuth, typedValidateQuery(mcpServerQueryValidator)],
      find: [scopeMcpServerFindToUsable],
      create: [
        authorizeMcpServerWriteHook,
        (context) => validateMcpServerWriteInput(context, true),
        validateMcpServerOAuthCompatibility,
      ],
      update: [
        authorizeMcpServerWriteHook,
        (context) => validateMcpServerWriteInput(context, false),
        validateMcpServerOAuthCompatibility,
      ],
      patch: [
        authorizeMcpServerWriteHook,
        (context) => validateMcpServerWriteInput(context, false),
        validateMcpServerOAuthCompatibility,
      ],
      remove: [authorizeMcpServerWriteHook, captureMcpRemovalTargets],
    },
    after: {
      find: [presentMcpOAuthPolicies, redactMCPServerSecretFieldsForGatewayMode],
      get: [
        denyMcpServerGetOfAnotherUsersPrivate,
        presentMcpOAuthPolicies,
        redactMCPServerSecretFieldsForGatewayMode,
      ],
      create: [redactMCPServerSecretFieldsForGatewayMode],
      patch: [abortMcpInFlightAfterWrite, redactMCPServerSecretFieldsForGatewayMode],
      update: [abortMcpInFlightAfterWrite, redactMCPServerSecretFieldsForGatewayMode],
      // Removal still returns a redacted row to the authorized caller. Its
      // realtime eviction is a separate minimal, ownership-scoped payload.
      remove: [
        abortMcpInFlightAfterWrite,
        redactMCPServerSecretFieldsForGatewayMode,
        (context: HookContext) => {
          // Catalog deletion joins a transaction. Never publish its removal
          // before commit (or publish anything if that transaction rolls back).
          const event = context.event;
          if (event) {
            context.event = null;
            emitServiceEvent(app, {
              path: 'mcp-servers',
              event,
              method: 'remove',
              id: context.id,
              // Ownership is the pre-delete audience snapshot. No private
              // configuration is needed to evict a deleted row from clients.
              data: {
                mcp_server_id: (context.result as MCPServer).mcp_server_id,
                owner_user_id: (context.result as MCPServer).owner_user_id ?? null,
              },
              params: context.params,
            });
          }
          return context;
        },
      ],
    },
  });

  // The MCP catalog is a file checked into this repository — no tenant data, no
  // database behind it, and no writes through this service. Authentication
  // still gates it so an unauthenticated visitor cannot enumerate the browse
  // surface. Query validation no longer guards a query: `find` takes no
  // parameters, and the empty schema is what strips a stale client's filters
  // instead of letting them look honoured.
  safeService('mcp-catalog')?.hooks({
    before: {
      all: [typedValidateQuery(mcpCatalogQueryValidator), requireAuth],
    },
  });

  safeService('mcp-catalog/readiness')?.hooks({ before: { all: [requireAuth] } });
  safeService('mcp-marketplace')?.hooks({ before: { all: [requireAuth] } });
  safeService('mcp-marketplace/remove-unattached')?.hooks({ before: { all: [requireAuth] } });
  safeService('mcp-marketplace/tool-permission')?.hooks({ before: { all: [requireAuth] } });

  safeService('session-mcp-servers')?.hooks({
    before: {
      all: [requireAuth],
      find: [scopeFindToAccessibleSessionsSql(superadminOpts)],
    },
    after: {
      find: [redactMCPServerSecretFields],
    },
  });

  // Top-level `/session-env-selections` is an empty compatibility placeholder;
  // nested routes own reads/writes and the realtime policy publishes no
  // selection events. Keep even the empty service authenticated so a future
  // method cannot accidentally become anonymous.
  safeService('session-env-selections')?.hooks({
    before: {
      all: [requireAuth],
      find: [
        // This top-level service is event-only and always returns []; do not
        // run RBAC preloads for an intentionally empty result set.
      ],
    },
  });

  // ============================================================================
  // Gateway channels hooks
  // ============================================================================

  // Refresh the gateway's in-memory channel state when channels are mutated.
  // This allows routeMessage() to skip DB lookups entirely when no channels exist.
  // Also starts/stops Socket Mode listeners for created/updated/deleted channels.
  const refreshGatewayChannelState = async (context: HookContext) => {
    const gw = context.app.service('gateway') as unknown as GatewayService;
    const channel = context.result as { id: string } | undefined;
    deferWithTenantContext(
      context.params,
      async () => {
        await gw.refreshChannelState();
        if (channel?.id) await gw.startListenerForChannel(channel.id);
      },
      (err) => console.warn('[gateway] Failed to refresh channel/listener state:', err)
    );

    return context;
  };

  // Stop listener when channel is deleted
  const stopGatewayChannelListener = async (context: HookContext) => {
    const gw = context.app.service('gateway') as unknown as GatewayService;

    // Stop listener for deleted channel (use id from route params)
    const channelId = context.id as string | undefined;
    if (channelId) {
      deferWithTenantContext(
        context.params,
        async () => {
          await gw.stopChannelListener(channelId);
        },
        (err) => console.warn(`[gateway] Failed to stop listener for channel ${channelId}:`, err)
      );
    }

    return context;
  };

  safeService('gateway-channels')?.hooks({
    before: {
      all: [
        requireAuth,
        async (context: HookContext) => {
          if (!['create', 'patch', 'remove'].includes(context.method)) return context;
          const tenantId = context.params.tenant?.tenant_id;
          if (!tenantId) return context;
          try {
            await runWithTenantDatabaseScope(db, tenantId, (scoped) =>
              assertTenantWritable(scoped, tenantId).then(() => undefined)
            );
          } catch (error) {
            if (error instanceof TenantWriteGateActiveError) {
              throw new Unavailable(error.message);
            }
            throw error;
          }
          return context;
        },
      ],
      create: [
        requireMinimumRole(ROLES.ADMIN, 'create gateway channels'),
        enforcePublicWriteFields('Gateway channel', GATEWAY_CHANNEL_WRITE_FIELDS),
        injectCreatedBy(),
        // GatewayChannelRepository is the single encrypt-on-write boundary.
        // Encrypting here as well used to create a double envelope on REST/
        // Socket.IO creates and forced the prompt path to decrypt a second time.
        markWriteDataPrepared(),
      ],
      patch: [
        requireMinimumRole(ROLES.ADMIN, 'update gateway channels'),
        enforcePublicWriteFields('Gateway channel', GATEWAY_CHANNEL_WRITE_FIELDS),
        // Resolve redacted env var sentinel values ('••••••••') back to real
        // values from the database. Uses the repository directly to bypass
        // the after-hook redaction that the service layer applies.
        //
        // Semantics:
        // - envVars omitted (undefined) → preserve all existing env vars
        // - envVars = [] (empty array) → explicitly delete all env vars
        // - envVars = [...] with sentinels → substitute real values per key
        async (context: HookContext) => {
          const data = context.data as Record<string, unknown> | undefined;
          if (!data || !context.id) return context;

          // Explicit null means clear all agentic config. Do not resurrect envVars
          // from the existing row while resolving redacted sentinels.
          if (data.agentic_config === null) return context;

          let ac = data.agentic_config as Record<string, unknown> | undefined;
          const hadAgenticConfigInPatch = ac !== undefined;
          const ensureAc = (): Record<string, unknown> => {
            if (!ac) {
              ac = {};
              data.agentic_config = ac;
            }
            return ac;
          };

          const SENTINEL = GATEWAY_REDACTED_SENTINEL;
          const incomingVars = ac?.envVars as
            | { key: string; value: string; forceOverride: boolean }[]
            | undefined;

          // undefined → preserve existing env vars
          if (incomingVars === undefined) {
            try {
              const { GatewayChannelRepository } = await import('@agor/core/db');
              const existing = await runWithTenantDatabaseScope(
                db,
                requireCurrentTenantId('Missing active tenant context for gateway channel read'),
                async (scoped) => new GatewayChannelRepository(scoped).findById(String(context.id))
              );
              // For patches that omit agentic_config entirely (e.g. enabled toggle),
              // copy existing agentic_config so migration still occurs on save.
              if (!hadAgenticConfigInPatch && existing?.agentic_config) {
                ac = { ...(existing.agentic_config as unknown as Record<string, unknown>) };
                data.agentic_config = ac;
              }
              if (existing?.agentic_config?.envVars) {
                ensureAc().envVars = existing.agentic_config.envVars;
              }
            } catch {
              // Non-fatal
            }
            return context;
          }

          // [] → explicit delete all (no substitution needed)
          if (incomingVars.length === 0) return context;

          // Has entries with potential sentinels — substitute from DB
          const hasSentinels = incomingVars.some((v) => v.value === SENTINEL);
          if (!hasSentinels) {
            ensureAc().envVars = incomingVars;
            return context;
          }

          try {
            const { GatewayChannelRepository } = await import('@agor/core/db');
            const existing = await runWithTenantDatabaseScope(
              db,
              requireCurrentTenantId('Missing active tenant context for gateway channel read'),
              async (scoped) => new GatewayChannelRepository(scoped).findById(String(context.id))
            );
            const existingVars = existing?.agentic_config?.envVars ?? [];
            const existingByKey = new Map(existingVars.map((v) => [v.key, v.value]));

            // Substitute sentinels with existing values. Encryption-at-rest is
            // handled in GatewayChannelRepository.
            ensureAc().envVars = incomingVars.map((v) => {
              if (v.value === SENTINEL && existingByKey.has(v.key)) {
                return { ...v, value: existingByKey.get(v.key)! };
              }
              return v;
            });
          } catch (error) {
            throw new BadRequest(
              `Failed to resolve redacted gateway env vars: ${error instanceof Error ? error.message : String(error)}`
            );
          }

          return context;
        },
        markWriteDataPrepared(),
      ],
      remove: [requireMinimumRole(ROLES.ADMIN, 'delete gateway channels')],
    },
    after: {
      all: [redactGatewayChannelResultsForTransport],
      create: [refreshGatewayChannelState],
      patch: [refreshGatewayChannelState],
      remove: [stopGatewayChannelListener, refreshGatewayChannelState],
    },
  });

  // ============================================================================
  // Thread session map, config, context, files, terminals hooks
  // ============================================================================

  safeService('thread-session-map')?.hooks({
    before: {
      all: [requireAuth],
    },
  });

  // Gateway service create (postMessage) authenticates via channel_key, not user auth
  // No hooks needed — auth is handled internally by the service

  safeService('context')?.hooks({
    before: {
      all: [requireAuth],
    },
  });

  safeService('files')?.hooks({
    before: {
      all: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'search files'),
        // The files service takes a sessionId query param and returns files
        // from that session's branch. Verify the caller can at least 'view'
        // that branch before running git ls-files. If sessionId is missing
        // the service itself returns []; we skip the permission check in that
        // case rather than throwing.
        createTenantScopedBeforeHookChain(db, async (context: HookContext) => {
          if (!context.params.provider) return context;
          if (context.params.user?._isServiceAccount) return context;
          const query = context.params.query as { sessionId?: string } | undefined;
          const sessionId = query?.sessionId;
          if (!sessionId) return context;
          context.params.sessionId = sessionId;
          await loadSession(sessionsRepository)(context);
          await loadBranchFromSession(branchRepository)(context);
          await ensureCanView(superadminOpts)(context);
          return context;
        }),
      ],
    },
  });

  // /file (singular): read-only branch filesystem browser. Takes branch_id
  // as a query param. Gate with branch RBAC 'view' permission.
  safeService('/file')?.hooks({
    before: {
      all: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'read files'),
        createTenantScopedBeforeHookChain(
          db,
          loadBranch(branchRepository, 'branch_id'),
          ensureCanView(superadminOpts)
        ),
      ],
    },
  });

  // Terminal access gate:
  // - `execution.allow_web_terminal` defaults to true. Any authenticated user
  //   with role `member` or higher may open a terminal. Branch-level RBAC
  //   still applies inside the service (see services/terminals.ts).
  // - Setting the flag to false disables the terminal for everyone (including
  //   admins). The modal is hidden from the UI in that case.
  const webTerminalCapability = resolveWebTerminalCapability({ config, deployment });
  const webTerminalEnabled = webTerminalCapability.enabled;
  safeService('terminals')?.hooks({
    before: {
      all: [
        requireAuth,
        (context: HookContext) => {
          if (!webTerminalEnabled) {
            throw new Forbidden(
              `Web terminal is unavailable on this instance (${webTerminalCapability.reason ?? 'disabled'}).`
            );
          }
          return context;
        },
        requireMinimumRole(ROLES.MEMBER, 'access terminals'),
      ],
    },
  });

  // ============================================================================
  // Groups hooks
  // ============================================================================

  for (const path of AUTHENTICATED_RBAC_SERVICE_PATHS) {
    safeService(path)?.hooks({ before: { all: [requireAuth] } });
  }
  safeService('groups')?.hooks(groupsHooks);
  safeService('groups')?.hooks({
    before: {
      patch: [captureMarketplaceInvalidationTargets],
      remove: [captureMarketplaceInvalidationTargets],
    },
    after: {
      patch: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
      remove: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
    },
  });
  safeService('group-memberships')?.hooks(groupMembershipsHooks);
  safeService('group-memberships')?.hooks({
    before: {
      create: [captureMarketplaceInvalidationTargets],
      remove: [captureMarketplaceInvalidationTargets],
    },
    after: {
      create: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
      remove: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
    },
  });
  for (const path of Object.values(OWNERSHIP_TRANSFER_SERVICES)) {
    safeService(path)?.hooks({
      before: { patch: [captureMarketplaceInvalidationTargets] },
      after: { patch: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation] },
    });
  }
  safeService('branches/:id/permissions')?.hooks({
    before: {
      patch: [captureMarketplaceInvalidationTargets],
    },
    after: {
      patch: [invalidateRealtimeBranchFromRoute, publishMarketplaceInvalidation],
    },
  });
  safeService('boards/:id/permissions')?.hooks({
    before: {
      patch: [captureMarketplaceInvalidationTargets],
    },
    after: {
      patch: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
    },
  });

  // ============================================================================
  // Users hooks
  // ============================================================================

  /**
   * The users service deliberately serves two unauthenticated callers — internal
   * calls (no `provider`) and the Feathers local-auth email lookup during login —
   * so it cannot take a blanket `requireAuth` on `all` the way other services do.
   *
   * But with no authenticate hook at all, `params.user` was never populated on the
   * REST transport, so every downstream guard that reads it (the `find` hook,
   * `authorizeUsersGet`, the role checks) rejected a perfectly valid Bearer token
   * with "Authentication required". Socket.IO connections carry `params.user` from
   * the authenticated connection, which is why this only ever failed over REST and
   * only for the CLI — the UI never exercises this path.
   *
   * So: authenticate when the caller actually presented credentials, and leave both
   * intentional unauthenticated paths exactly as they were.
   */
  const authenticateUsersRequestWhenCredentialed = async (
    context: HookContext
  ): Promise<HookContext> => {
    const params = context.params as AuthenticatedParams;
    if (!params.provider) return context;
    if (params.user) return context;
    if (isLocalAuthenticationLookup(params) || isAuthenticationUserLookup(params)) return context;
    if (!params.authentication) return context;
    return requireAuth(context);
  };

  app.service('users').hooks({
    around: {
      all: [
        async (context: HookContext, next: () => Promise<void>) => {
          if (context.method === 'syncAvatars') return tenantWriteAdmissionAround(context, next);
          return next();
        },
      ],
    },
    before: {
      all: [typedValidateQuery(userQueryValidator), authenticateUsersRequestWhenCredentialed],
      find: [
        (context) => {
          const params = context.params as AuthenticatedParams;

          if (!params.provider) {
            return context;
          }

          if (params.user) {
            // Viewers need the same redacted tenant directory that realtime
            // publishes for attribution. Tenant scoping remains owned by the
            // shared users service hook/RLS path; this only aligns the role
            // floor with the rest of the read-only workspace surface.
            ensureMinimumRole(params, ROLES.VIEWER, 'list users');
            return context;
          }

          const query = params.query || {};
          if (query.email && isLocalAuthenticationLookup(params)) {
            // Allow only the Feathers local authentication pipeline to perform
            // unauthenticated exact-email lookup. Direct external /users?email
            // calls are denied below so hashes/private auth fields cannot leak
            // through lookup/enumeration responses.
            params.query = { ...query, $limit: 1 };
            return context;
          }

          throw new NotAuthenticated('Authentication required');
        },
      ],
      get: [authorizeUsersGet],
      // UsersService owns target-aware role authorization. Keeping it in the
      // mutation methods means REST, Socket.IO, MCP, and direct Feathers calls
      // all compare the fresh actor role with both the target's current role
      // and any requested role. Hooks remain responsible for transport
      // validation only and cannot accidentally become an alternate bypass.
      create: [(context) => protectFilesystemHomeWrite(context, config)],
      patch: [
        (context) => protectFilesystemHomeWrite(context, config),
        async (context: HookContext) => {
          if (
            context.id &&
            context.data &&
            typeof context.data === 'object' &&
            'role' in context.data
          ) {
            const previous = await usersRepository.findById(String(context.id));
            (
              context.params as HookContext['params'] & { _mcpPreviousRole?: User['role'] }
            )._mcpPreviousRole = previous?.role;
          }
          return context;
        },
        captureMarketplaceInvalidationTargets,
      ],
    },
    after: {
      // Registered on `all`, not a method list: Feathers composes
      // `collectedAll.after` outermost, so this gets the LAST word on
      // `context.dispatch` after the avatar hooks have run. It is also what
      // keeps this from drifting the way the mcp-servers redaction did when it
      // was pinned to a method list that omitted `remove` (#2374) — the hook
      // itself no-ops on find/get by keying off `context.event`.
      all: [redactUserOwnerOnlyFieldsForBroadcast],
      // Refresh derived profile presentation after user creation or update.
      create: [
        async (context: HookContext) => {
          if ((context.params as Params & { skipAvatarRefresh?: boolean }).skipAvatarRefresh) {
            return context;
          }
          const user = context.result as User;
          const avatarService = safeService('users') as
            | { refreshAvatarFromSettings?: (userId: UserID) => Promise<unknown> }
            | undefined;
          if (avatarService?.refreshAvatarFromSettings) {
            // Never let fire-and-forget work inherit a transaction that is
            // about to commit (or refresh a user whose mutation rolls back).
            deferWithTenantContext(
              context.params,
              async () => {
                await avatarService.refreshAvatarFromSettings!(user.user_id);
              },
              (error) => {
                console.warn(
                  `[users/avatar-sync] Failed to refresh avatar for new user ${shortId(user.user_id)}:`,
                  error instanceof Error ? error.message : String(error)
                );
              }
            );
          }
          return context;
        },
      ],
      patch: [
        async (context: HookContext) => {
          if (
            didMcpPrincipalRoleChange(
              context.data,
              (context.params as HookContext['params'] & { _mcpPreviousRole?: User['role'] })
                ._mcpPreviousRole,
              (context.result as User | undefined)?.role
            ) &&
            typeof (context.result as { user_id?: unknown } | undefined)?.user_id === 'string'
          ) {
            const userId = (context.result as { user_id: string }).user_id;
            scheduleMcpRuntimeHint(
              db,
              context.params.tenant?.tenant_id,
              'principal_authority_changed',
              () =>
                (
                  app as unknown as {
                    signalMcpPrincipalAuthorityChange?: (
                      userId: string,
                      params: HookContext['params']
                    ) => Promise<void>;
                  }
                ).signalMcpPrincipalAuthorityChange?.(userId, context.params) ?? Promise.resolve()
            );
          }
          return context;
        },
        (context: HookContext) => {
          const params = context.params as HookContext['params'] & {
            [CODEX_AUTH_DEFER_USER_REALTIME]?: boolean;
          };
          if (!params[CODEX_AUTH_DEFER_USER_REALTIME]) return context;

          // Codex PostgreSQL completion/import/logout runs the users patch
          // inside the same route-authority transaction as its credential mutation.
          // Suppress Feathers' pre-commit automatic event and enqueue one
          // redacted event that can be observed only after commit.
          context.event = null;
          emitServiceEvent(app, {
            path: 'users',
            event: 'patched',
            id: context.id,
            data: redactUserPayload(context.result),
            params,
          });
          return context;
        },
        publishMarketplaceInvalidation,
        async (context: HookContext) => {
          if ((context.params as Params & { skipAvatarRefresh?: boolean }).skipAvatarRefresh) {
            return context;
          }
          const data = context.data as { email?: string; preferences?: unknown } | undefined;
          if (data?.email === undefined && data?.preferences === undefined) {
            return context;
          }
          const user = context.result as User;
          const avatarService = safeService('users') as
            | { refreshAvatarFromSettings?: (userId: UserID) => Promise<unknown> }
            | undefined;
          if (avatarService?.refreshAvatarFromSettings) {
            // Never let fire-and-forget work inherit a transaction that is
            // about to commit (or refresh a user whose mutation rolls back).
            deferWithTenantContext(
              context.params,
              async () => {
                await avatarService.refreshAvatarFromSettings!(user.user_id);
              },
              (error) => {
                console.warn(
                  `[users/avatar-sync] Failed to refresh avatar for updated user ${shortId(user.user_id)}:`,
                  error instanceof Error ? error.message : String(error)
                );
              }
            );
          }
          return context;
        },
      ],
    },
  });

  safeService('executor-git-environment')?.hooks({
    before: { all: [requireAuth] },
  });
  safeService(ENVIRONMENT_COMMAND_REPORT_SERVICE)?.hooks({ before: { all: [requireAuth] } });
  safeService(BRANCH_CLEANUP_REPORT_SERVICE)?.hooks({ before: { all: [requireAuth] } });
  safeService(BRANCH_DELETION_REPORT_SERVICE)?.hooks({ before: { all: [requireAuth] } });

  // ============================================================================
  // Publish service events
  // ============================================================================

  configureRealtimePublish({
    app,
    db,
    branchRepository,
    boardRepository,
    sessionsRepository,
    accessCache: realtimeAccessCache,
    allowSuperadmin: superadminOpts.allowSuperadmin,
    multiTenancy,
    realtimeRelay,
  });

  // ============================================================================
  // Sessions hooks
  // ============================================================================

  // SessionsService.update delegates straight to patch, so both verbs mutate a
  // session the same way and must clear the same authorization chain.
  const sessionWriteGuards = [
    (context: HookContext) => {
      assertSessionArchiveStateUsesDedicatedOperation(context.data ?? {});
      return context;
    },
    protectGatewaySourceMetadata,
    protectScheduledRunMetadata,
    // created_by and unix_username remain immutable identity/history stamps.
    // unix_username is load-bearing for delegated execution-home Sessions;
    // branch-home Sessions deliberately use the current prompt actor instead.
    ensureSessionImmutability(),
    resolveSessionContext(),
    loadSession(sessionsRepository),
    loadBranchFromSession(branchRepository),
    (context: HookContext) => {
      if (isPromptFlowPatchOnly(context.data)) {
        return ensureCanPromptInSession({ ...superadminOpts, branchRepository })(context);
      }
      return ensureBranchPermission('all', 'update session metadata', superadminOpts)(context);
    },
    // Internal callback dispatch patches skip this (no provider).
    stampCallbackPrincipal(branchRepository),
  ];

  app.service('sessions').hooks({
    before: {
      all: [typedValidateQuery(sessionQueryValidator), requireAuth],
      find: [scopeFindToAccessibleSessionsSql(superadminOpts)],
      get: [loadSessionBranch(sessionsRepository, branchRepository), ensureCanView(superadminOpts)],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create sessions'),
        protectGatewaySourceMetadata,
        protectScheduledRunMetadata,
        // Stamp session with creator's unix_username (MUST run first). Also
        setSessionUnixUsername(usersRepository, executionMode.unixUserMode),
        async (context: HookContext) => {
          const data = context.data as Partial<Session>;
          if (context.params.provider && data?.branch_id) {
            const branch = await branchRepository.findById(data.branch_id);
            if (!branch) throw new Forbidden(`Branch not found: ${data.branch_id}`);
            await cacheBranchAccess(context.params, branchRepository, branch);
          }
          return context;
        },
        ensureCanCreateSession(superadminOpts),
        injectCreatedBy(),
        async (context) => {
          // Populate repo field from branch_id.
          if (!Array.isArray(context.data) && context.data?.branch_id) {
            try {
              const branch = await context.app.service('branches').get(context.data.branch_id);
              if (branch) {
                const repo = await context.app.service('repos').get(branch.repo_id);
                if (repo) {
                  (context.data as Record<string, unknown>).repo = {
                    repo_id: repo.repo_id,
                    repo_slug: repo.slug,
                    branch_name: branch.name,
                    cwd: branch.path,
                    managed_branch: true,
                  };
                  console.log(`✅ Populated repo.cwd from branch: ${branch.path}`);
                }
              }
            } catch (error) {
              console.error('Failed to populate repo from branch:', error);
            }
          }

          return context;
        },
        stampCallbackPrincipal(branchRepository),
      ],
      update: sessionWriteGuards,
      patch: sessionWriteGuards,
      remove: [
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureBranchPermission('all', 'delete sessions', superadminOpts),
      ],
    },
    after: {
      find: [
        async (context) => {
          // Session find results may be produced by custom hooks or service
          // methods. Enrich once, as a single batched query over the final page.
          context.result = await enrichSessionFindResultWithRemoteRelationships(
            context.result as Paginated<Session> | Session[],
            sessionsService
          );
          return context;
        },
      ],
      get: [sessionMcpTokenGetHook],
      create: [
        async (context) => {
          const session = context.result as Session;
          analyticsLogger.track(
            'session.created',
            buildSessionCreatedAnalyticsProperties(session),
            { userId: session.created_by }
          );
          return context;
        },
        // TODO: OpenCode session creation moved to executor - implement via IPC if needed
      ],
      patch: [
        async (context) => {
          // Automatically run post-turn side effects when a session becomes promptable.
          // Historically that meant IDLE; failed terminal tasks are now promptable too
          // (status=failed, ready_for_prompt=true) so the UI can surface the failure
          // without blocking queue draining or gateway finalization.
          const session = Array.isArray(context.result) ? context.result[0] : context.result;

          if (session && shouldRunSessionPostTurnHooks(session)) {
            const terminalTaskId = session.tasks?.at(-1);
            // Flush the gateway outbound buffer (fire-and-forget).
            // When a GitHub/Shortcut-connected session finishes its turn, post
            // the last buffered message as a PR/issue/story comment. Must happen
            // before queue processing so the response posts before the next prompt.
            //
            // Defer outside the just-finished transaction, then re-enter a fresh
            // tenant scope so gateway DB work keeps Cloud RLS context without
            // inheriting a committed transaction object.
            deferWithTenantContext(context.params, async () => {
              try {
                const gatewayService = context.app.service('gateway') as unknown as GatewayService;
                if (terminalTaskId) {
                  await retryOnTransientDbError(() =>
                    gatewayService.flushOutboundBuffer(session.session_id, {
                      taskId: terminalTaskId,
                    })
                  );
                }
                await gatewayService.updateProgress({
                  session_id: session.session_id,
                  task_id: terminalTaskId,
                  state: 'done',
                });
              } catch (error) {
                console.warn(
                  `[gateway] Failed to flush gateway buffers/status for session ${shortId(session.session_id)}:`,
                  error
                );
              }
            });

            if (shouldDrainQueueAfterSessionPostTurnPatch(session, context.params)) {
              const sessionTenantId = getTrustedSessionTenantId(session);
              // Same fresh-scope pattern: queue processing must run outside the
              // outer transaction but still inside the session tenant for RLS.
              // Some completion/background paths have minimal params, so this
              // relies on params.tenant, current tenant ALS, the already-returned
              // session row tenant_id, or static tenant config and otherwise
              // fails closed.
              deferWithSessionQueueTenantScope(
                {
                  db,
                  config,
                  sessionId: session.session_id,
                  params: context.params,
                  tenantIdHint: sessionTenantId,
                  label: 'SessionsService.after.patch queue drain',
                },
                async (queueParams) => {
                  console.log(
                    `🔄 [SessionsService.after.patch] Session ${shortId(session.session_id)} became promptable (${session.status}), checking for queued tasks...`
                  );

                  await sessionsService.triggerQueueProcessing(session.session_id, queueParams);
                },
                (error) => {
                  console.error(
                    `❌ [SessionsService.after.patch] Failed to process queue for session ${shortId(session.session_id)}:`,
                    error
                  );
                  // Don't throw - queue processing failure shouldn't break session patches
                }
              );
            } else {
              console.log(
                `⏭️  [SessionsService.after.patch] Queue drain suppressed for session ${shortId(session.session_id)} (suppressTerminalQueueProcessing or not ready)`
              );
            }
          }

          return context;
        },
      ],
    },
  });
  app.service('leaderboard').hooks({
    before: {
      all: [requireAuth],
    },
  });

  // ============================================================================
  // Schedules hooks
  // ============================================================================
  // Schedules spawn unattended runs, so every write needs branch Manager ('all'), like run-now.

  const scheduleRepository = new ScheduleRepository(db);

  app.service('schedules').hooks({
    before: {
      all: [requireAuth],
      find: [scopeScheduleQuery(scheduleRepository, superadminOpts)],
      get: [
        loadScheduleAndBranch(scheduleRepository, branchRepository),
        ensureCanView(superadminOpts),
      ],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create schedules'),
        loadBranch(branchRepository, 'branch_id'),
        // No superadmin bypass: the run executes as the caller, who must really be a Manager.
        ensureBranchPermission('all', 'create schedules on this branch', {
          allowSuperadmin: false,
        }),
        enforcePublicWriteFields('Schedule', SCHEDULE_CREATE_WRITE_FIELDS),
        injectCreatedBy(),
        validateScheduleConfig(),
        recomputeNextRunAt(),
        markWriteDataPrepared(),
      ],
      patch: [
        requireMinimumRole(ROLES.MEMBER, 'update schedules'),
        loadScheduleAndBranch(scheduleRepository, branchRepository),
        ensureBranchPermission('all', 'modify schedules on this branch', superadminOpts),
        enforcePublicWriteFields('Schedule', SCHEDULE_PATCH_WRITE_FIELDS),
        // The following validators consume the current+patch shape.
        ensureCurrentScheduleLoaded(scheduleRepository),
        ensureScheduleRunsAsCaller(superadminOpts),
        validateScheduleConfig(),
        recomputeNextRunAt(),
        markWriteDataPrepared(),
      ],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete schedules'),
        loadScheduleAndBranch(scheduleRepository, branchRepository),
        ensureBranchPermission('all', 'delete schedule', superadminOpts),
      ],
    },
  });

  // ============================================================================
  // Tasks hooks
  // ============================================================================

  const tasksService = app.service('tasks') as FeathersService<Application, TasksServiceImpl>;
  const redactTaskMcpRecoveryAfter = createRedactTaskMcpRecoveryAfter(sessionsRepository);
  // Queue management has the same capability as tasks.remove: Branch Manager
  // ('all'), not mere prompt access. MCP retains the acting user's provider.
  const manageTaskQueueGuards = [
    requireMinimumRole(ROLES.MEMBER, 'manage queued tasks'),
    resolveSessionContext(),
    loadSession(sessionsRepository),
    loadBranchFromSession(branchRepository),
    ensureBranchPermission('all', 'manage queued tasks', superadminOpts),
  ];
  tasksService.hooks({
    before: {
      all: [typedValidateQuery(taskQueryValidator), requireAuth],
      find: [scopeFindToAccessibleSessionsSql(superadminOpts)],
      get: [
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureCanView(superadminOpts),
      ],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create tasks'),
        ...promptWriteGuards,
        protectExternalTaskCreate,
        injectCreatedBy(),
      ],
      patch: [
        protectServerManagedTaskWrites,
        projectExecutorTaskSdkResponse(taskRepository, sessionsRepository),
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureCanPromptInSession({ ...superadminOpts, branchRepository }),
      ],
      cancelQueued: manageTaskQueueGuards,
      reorderQueued: manageTaskQueueGuards,
      connectExecutor: [requireTaskScopedExecutorRuntimeToken()],
      reportTerminationComplete: [requireTaskScopedExecutorRuntimeToken()],
      reportExecutorInterruption: [requireTaskScopedExecutorRuntimeToken()],
      reportRuntimeTelemetry: [requireTaskScopedExecutorRuntimeToken()],
      reportSdkHealthFailure: [requireTaskScopedExecutorRuntimeToken()],
      beginOpenCodeCheckpoint: [requireTaskScopedExecutorRuntimeToken()],
      acknowledgeOpenCodeCleanup: [requireTaskScopedExecutorRuntimeToken()],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete tasks'),
        // RBAC: deleting a task requires 'all' permission on the branch
        // (mirrors sessions.remove). Without this, any member with 'session'
        // access could delete tasks owned by other users on shared branches.
        resolveSessionContext(),
        loadSession(sessionsRepository),
        loadBranchFromSession(branchRepository),
        ensureBranchPermission('all', 'delete tasks', superadminOpts),
      ],
    },
    after: { all: [redactTaskMcpRecoveryAfter] },
  });

  // ============================================================================
  // Boards hooks
  // ============================================================================

  // BoardRepository for RBAC find-scope hook (single instance reused across
  // requests). Cheap to construct — just wraps the shared db handle.
  const boardIdentifierFromHookContext = (context: HookContext): string | undefined => {
    // biome-ignore lint/suspicious/noExplicitAny: Custom Feathers method args are dynamic.
    const args = (context as any).arguments as unknown[] | undefined;
    const firstArg = args?.[0];
    return typeof context.id === 'string'
      ? context.id
      : typeof context.params.route?.id === 'string'
        ? context.params.route.id
        : typeof firstArg === 'string'
          ? firstArg
          : firstArg && typeof firstArg === 'object'
            ? ((firstArg as { boardId?: string; id?: string; slug?: string }).boardId ??
              (firstArg as { boardId?: string; id?: string; slug?: string }).id ??
              (firstArg as { boardId?: string; id?: string; slug?: string }).slug)
            : undefined;
  };

  const ensureBoardAccess = (mode: 'view' | 'mutate', action: string) => {
    return async (context: HookContext) => {
      if (!context.params.provider) return context;
      const user = context.params.user;
      if (!user) throw new NotAuthenticated('Authentication required');
      if (user._isServiceAccount) return context;
      // `allow_superadmin` controls the exceptional branch/board RBAC bypass;
      // it must never strip ordinary admin authority from a superadmin.
      if (hasMinimumRole(user.role, ROLES.ADMIN)) {
        return context;
      }

      const id = boardIdentifierFromHookContext(context);
      if (!id) throw new BadRequest('Board ID is required');

      // A canonical UUID is an ID; otherwise exact slug first, else an ID prefix among visible boards.
      // Hidden, missing and ambiguous identifiers converge on one denial.
      let board: Board | null = null;
      try {
        const bySlug = isValidUUID(id) ? null : await boardRepository.findBySlug(id);
        board = bySlug
          ? (await boardRepository.canViewResolved(bySlug, user.user_id as UserID))
            ? bySlug
            : null
          : await boardRepository.findVisibleById(user.user_id as UUID, id);
      } catch (error) {
        if (!(error instanceof AmbiguousIdError)) throw error;
      }
      if (!board) throw new Forbidden(`Board not found: ${id}`);
      if (
        mode === 'mutate' &&
        !(await boardRepository.canMutateResolved(board, user.user_id as UserID))
      ) {
        throw new Forbidden(`You need Board Editor or Manager access to ${action}`);
      }
      // Hand the service the authorized board's ID, never the raw slug/prefix it would re-resolve differently.
      if (typeof context.id === 'string') context.id = board.board_id;
      else if (typeof context.params.route?.id === 'string') {
        context.params.route = { ...context.params.route, id: board.board_id };
      } else if (typeof context.data === 'string') {
        // findBySlug takes an exact slug, which is what the check above matched.
        if (context.method !== 'findBySlug') context.data = board.board_id;
      } else if (context.data && typeof context.data === 'object') {
        context.data = { ...context.data, boardId: board.board_id };
      }
      if (context.path === 'boards' && context.method === 'get' && context.id) {
        // The same tenant transaction and caller authority immediately enter
        // BoardsService.get after this hook. Canonicalize short/slug IDs and
        // pass the just-authorized row through the generic adapter's bounded
        // request params instead of reading it a third time. This is neither a
        // cross-request nor cross-principal cache; policy resolution above is
        // still performed on every call, preserving immediate revocation.
        context.id = board.board_id;
        (
          context.params as typeof context.params & {
            _agorPrefetchedRecord?: {
              id: string;
              idField: string;
              record: Board;
            };
          }
        )._agorPrefetchedRecord = {
          id: board.board_id,
          idField: 'board_id',
          record: board,
        };
      }
      return context;
    };
  };
  const ensureCanViewBoard = (action: string) => ensureBoardAccess('view', action);
  const ensureCanMutateBoard = (action: string) => ensureBoardAccess('mutate', action);

  type PrimaryTeammateInvalidationParams = HookContext['params'] & {
    [PRIMARY_TEAMMATE_INVALIDATION_MODE]?: Exclude<RealtimeAuthorizationInvalidationMode, 'none'>;
  };

  const capturePrimaryTeammateInvalidationMode = async (
    context: HookContext
  ): Promise<HookContext> => {
    // Fail closed unless the tenant-scoped pre-mutation state proves that the
    // current primary pointer is absent or redundant with an attached branch.
    let mode: Exclude<RealtimeAuthorizationInvalidationMode, 'none'> = 'evict';
    const boardIdentifier = boardIdentifierFromHookContext(context);
    if (boardIdentifier) {
      try {
        const board = await boardRepository.findBySlugOrId(boardIdentifier);
        if (board) {
          const primaryBranch = board.primary_teammate_id
            ? await branchRepository.findById(board.primary_teammate_id)
            : null;
          mode = classifyPrimaryTeammateAuthorizationInvalidation(board, primaryBranch);
        }
      } catch {
        // The mutation itself will return its normal non-enumerating error. If
        // it does succeed despite an unresolved pre-state, evict rather than
        // retaining a possibly revoked passive capability.
      }
    }
    (context.params as PrimaryTeammateInvalidationParams)[PRIMARY_TEAMMATE_INVALIDATION_MODE] =
      mode;
    return context;
  };

  const invalidatePrimaryTeammateAuthorization = (context: HookContext): HookContext => {
    const mode = (context.params as PrimaryTeammateInvalidationParams)[
      PRIMARY_TEAMMATE_INVALIDATION_MODE
    ];
    // A missing capture is unexpected, but full eviction is the safe fallback.
    return scheduleRealtimeAuthorizationInvalidation(context, mode ?? 'evict');
  };

  const emitBoardPatched = (board: Board | undefined, context: HookContext<Board>) => {
    if (board) {
      emitServiceEvent(app, {
        path: 'boards',
        event: 'patched',
        data: board,
        params: context.params,
        id: context.id,
      });
    }
  };

  // Import custom methods don't publish automatically; emit `created` manually.
  // `import_skipped` is diagnostics for the importing caller only, so it stays
  // out of the broadcast board (keeping the hidden tenant marker).
  const emitImportedBoardCreated = async (context: HookContext<Board>) => {
    const result = context.result as BoardImportResult | undefined;
    if (result) {
      const { import_skipped: _importSkipped, ...board } = result;
      emitServiceEvent(app, {
        path: 'boards',
        event: 'created',
        data: attachHiddenTenant(board, result),
        params: context.params,
      });
    }
    return context;
  };

  const boardUpdateAuthorization = [
    requireMinimumRole(ROLES.MEMBER, 'update boards'),
    ensureCanMutateBoard('update this board'),
    captureBoardAlignedBranchMarketplaceTargets,
  ];

  safeService('boards')?.hooks({
    before: {
      all: [rejectNonScalarExternalId, typedValidateQuery(boardQueryValidator), requireAuth],
      find: [scopeFindToAccessibleBoardsSql(superadminOpts)],
      get: [ensureCanViewBoard('view this board')],
      findBySlug: [ensureCanViewBoard('view this board')],
      findBySlugOrId: [ensureCanViewBoard('view this board')],
      create: [
        requireMinimumRole(ROLES.MEMBER, 'create boards'),
        injectCreatedBy(),
        bindPrimaryOwnerToCreatedBy(),
      ],
      // Whole-row replacement carries the same authorization as patch. The
      // `_action` dispatcher below is patch-only: those atomic board-object
      // operations are addressed through PATCH and have no PUT equivalent.
      update: [...boardUpdateAuthorization],
      patch: [
        ...boardUpdateAuthorization,
        async (context: HookContext<Board>) => {
          // Handle atomic board object operations via _action parameter
          const contextData = context.data || {};
          const { _action, objectId, objectData, objects, deleteAssociatedSessions } =
            contextData as UnknownJson;

          if (_action === 'upsertObject') {
            if (!objectId || !objectData) {
              console.error('❌ upsertObject called without objectId or objectData!', {
                objectId,
                hasObjectData: !!objectData,
              });
              // Return early to prevent normal patch flow
              throw new Error('upsertObject requires objectId and objectData');
            }
            if (!context.id) throw new Error('Board ID required');
            const result = await boardsService!.upsertBoardObject(
              context.id as string,
              objectId as string,
              objectData
            );
            context.result = result;
            console.log('🔄 [boards patch hook] Emitting patched event for upsertObject', {
              board_id: shortId(result.board_id),
              objectId,
              objectsCount: Object.keys(result.objects || {}).length,
            });
            // Manually emit 'patched' event for WebSocket broadcasting (ONCE)
            // The manual commit-bound publish replaces Feathers' default patched event.
            context.event = null;
            emitServiceEvent(app, {
              path: 'boards',
              event: 'patched',
              data: result,
              params: context.params,
              id: context.id,
            });
            // Skip normal patch flow to prevent double emit
            context.dispatch = result;
            return context;
          }

          if (_action === 'removeObject' && objectId) {
            if (!context.id) throw new Error('Board ID required');
            const result = await boardsService!.removeBoardObject(
              context.id as string,
              objectId as string
            );
            context.result = result;
            // Manually emit 'patched' event for WebSocket broadcasting (ONCE)
            // The manual commit-bound publish replaces Feathers' default patched event.
            context.event = null;
            emitServiceEvent(app, {
              path: 'boards',
              event: 'patched',
              data: result,
              params: context.params,
              id: context.id,
            });
            // Skip normal patch flow to prevent double emit
            context.dispatch = result;
            return context;
          }

          if (_action === 'batchUpsertObjects' && objects) {
            if (!context.id) throw new Error('Board ID required');
            const result = await boardsService!.batchUpsertBoardObjects(
              context.id as string,
              objects
            );
            context.result = result;
            // Manually emit 'patched' event for WebSocket broadcasting (ONCE)
            // The manual commit-bound publish replaces Feathers' default patched event.
            context.event = null;
            emitServiceEvent(app, {
              path: 'boards',
              event: 'patched',
              data: result,
              params: context.params,
              id: context.id,
            });
            // Skip normal patch flow to prevent double emit
            context.dispatch = result;
            return context;
          }

          if (_action === 'placeZoneEntities') {
            // One request for a zone's switch to free: every card's shown position plus the zone's size.
            const { positions, size } = contextData as UnknownJson;
            const { width, height } = (size ?? {}) as { width?: unknown; height?: unknown };
            if (!context.id || typeof objectId !== 'string') {
              throw new BadRequest('placeZoneEntities requires objectId');
            }
            if (!Number.isFinite(width) || !Number.isFinite(height)) {
              throw new BadRequest('placeZoneEntities requires a finite size');
            }
            if (!positions || typeof positions !== 'object' || Array.isArray(positions)) {
              throw new BadRequest('placeZoneEntities requires positions');
            }
            const entries = Object.entries(positions as Record<string, unknown>);
            if (entries.length > 2000) throw new BadRequest('Too many positions');
            const valid = entries.every(([, position]) => {
              const { x, y } = (position ?? {}) as { x?: unknown; y?: unknown };
              return Number.isFinite(x) && Number.isFinite(y);
            });
            if (!valid) throw new BadRequest('Each position needs finite x and y');
            const board = await boardRepository.findBySlugOrId(context.id as string);
            if (!board) throw new NotFound('Board not found');
            // Board edit is checked above; a non-admin moves only entities they can see on this board, others are skipped.
            const user = context.params.user;
            let allowed = Object.fromEntries(entries) as Record<string, { x: number; y: number }>;
            if (
              context.params.provider &&
              user &&
              !user._isServiceAccount &&
              !hasMinimumRole(user.role, ROLES.ADMIN)
            ) {
              allowed = await visibleBoardEntityPositions(board.board_id, allowed, (entityId) =>
                boardObjectsRepository.findVisibleByObjectId(user.user_id as UUID, entityId)
              );
            }
            const result = await boardsService!.placeZoneEntities(
              board.board_id,
              objectId,
              { width: Math.max(1, width as number), height: Math.max(1, height as number) },
              allowed,
              context.params
            );
            context.result = result.board;
            // The manual commit-bound publish replaces Feathers' default patched event.
            context.event = null;
            emitServiceEvent(app, {
              path: 'boards',
              event: 'patched',
              data: result.board,
              params: context.params,
              id: board.board_id,
            });
            context.dispatch = result.board;
            return context;
          }

          if (_action === 'mergeObjectFields' && objects) {
            if (!context.id) throw new Error('Board ID required');
            const result = await boardsService!.mergeBoardObjectFields(
              context.id as string,
              objects
            );
            context.result = result;
            // Manually emit 'patched' event for WebSocket broadcasting (ONCE)
            // The manual commit-bound publish replaces Feathers' default patched event.
            context.event = null;
            emitServiceEvent(app, {
              path: 'boards',
              event: 'patched',
              data: result,
              params: context.params,
              id: context.id,
            });
            // Skip normal patch flow to prevent double emit
            context.dispatch = result;
            return context;
          }

          if (_action === 'setTabOrder') {
            if (!context.id) throw new Error('Board ID required');
            const { tab_order } = contextData as UnknownJson;
            if (!Array.isArray(tab_order)) throw new BadRequest('tab_order must be a list');
            // Normalized rather than validated, so an older or newer cached UI never gets a 400.
            // Setting the result skips the generic patch; Feathers' event hook then
            // emits the one `boards patched` event every viewer receives.
            context.result = await boardsService!.setTabOrder(
              context.id as string,
              normalizeBoardTabOrder(tab_order)
            );
            return context;
          }

          if (_action === 'deleteZone' && objectId) {
            if (!context.id) throw new Error('Board ID required');
            const result = await boardsService!.deleteZone(
              context.id as string,
              objectId as string,
              deleteAssociatedSessions ?? false
            );
            context.result = result.board;
            // Manually emit 'patched' event for WebSocket broadcasting
            // The manual commit-bound publish replaces Feathers' default patched event.
            context.event = null;
            emitServiceEvent(app, {
              path: 'boards',
              event: 'patched',
              data: result.board,
              params: context.params,
              id: context.id,
            });
            return context;
          }

          return context;
        },
      ],
      remove: [
        requireMinimumRole(ROLES.MEMBER, 'delete boards'),
        ensureCanMutateBoard('delete this board'),
        captureBoardRemovalRealtimeVisibility,
        captureMarketplaceInvalidationTargets,
      ],
      toBlob: [
        requireMinimumRole(ROLES.MEMBER, 'export boards'),
        ensureCanViewBoard('export boards'),
      ],
      toYaml: [
        requireMinimumRole(ROLES.MEMBER, 'export boards'),
        ensureCanViewBoard('export boards'),
      ],
      fromBlob: [requireMinimumRole(ROLES.MEMBER, 'import boards')],
      fromYaml: [requireMinimumRole(ROLES.MEMBER, 'import boards')],
      clone: [requireMinimumRole(ROLES.MEMBER, 'clone boards'), ensureCanViewBoard('clone boards')],
      setPrimaryTeammate: [
        requireMinimumRole(ROLES.MEMBER, 'set primary teammate'),
        ensureCanMutateBoard('set primary teammate'),
        capturePrimaryTeammateInvalidationMode,
      ],
      clearPrimaryTeammate: [
        requireMinimumRole(ROLES.MEMBER, 'clear primary teammate'),
        ensureCanMutateBoard('clear primary teammate'),
        capturePrimaryTeammateInvalidationMode,
      ],
      ensureTeammateWelcomeNote: [
        requireMinimumRole(ROLES.MEMBER, 'create teammate welcome note'),
        ensureCanMutateBoard('create teammate welcome note'),
      ],
    },
    after: {
      // Batch minimal visibility reads across the complete returned board page.
      get: [filterBoardArtifactObjects(new ArtifactRepository(db))],
      find: [filterBoardArtifactObjects(new ArtifactRepository(db))],
      update: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
      patch: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
      remove: [clearRealtimeBranchVisibility, publishMarketplaceInvalidation],
      // Emit created events for custom methods that create boards
      // Custom methods don't automatically trigger app.publish(), so we emit manually
      clone: [
        clearRealtimeBranchVisibility,
        async (context: HookContext<Board>) => {
          if (context.result) {
            emitServiceEvent(app, {
              path: 'boards',
              event: 'created',
              data: context.result,
              params: context.params,
            });
          }
          return context;
        },
      ],
      fromBlob: [clearRealtimeBranchVisibility, emitImportedBoardCreated],
      fromYaml: [clearRealtimeBranchVisibility, emitImportedBoardCreated],
      setPrimaryTeammate: [
        clearRealtimeBranchVisibility,
        // Replacing an attached primary is cache-only because its board_id is
        // an equivalent visibility anchor. Replacing a stale detached primary
        // can revoke the only remaining board access and fully evicts.
        invalidatePrimaryTeammateAuthorization,
        async (context: HookContext<Board>) => {
          emitBoardPatched(context.result, context);
          return context;
        },
      ],
      clearPrimaryTeammate: [
        clearRealtimeBranchVisibility,
        // Use trusted pre-mutation state captured inside this request's tenant
        // transaction; unresolved/detached primaries fail closed to eviction.
        invalidatePrimaryTeammateAuthorization,
        async (context: HookContext<Board>) => {
          emitBoardPatched(context.result, context);
          return context;
        },
      ],
      ensureTeammateWelcomeNote: [
        clearRealtimeBranchVisibility,
        async (context: HookContext<Board>) => {
          const teammateWelcomeNoteMutated = context.params as typeof context.params & {
            teammateWelcomeNoteMutated?: boolean;
          };
          if (context.result && teammateWelcomeNoteMutated.teammateWelcomeNoteMutated) {
            emitBoardPatched(context.result, context);
          }
          return context;
        },
      ],
    },
    error: { all: [boardObjectValidationAsBadRequest] },
    // biome-ignore lint/suspicious/noExplicitAny: Custom service methods not in default hook map
  } as any);

  // The board's Files list reads only what the caller may see; viewing the board comes first.
  safeService(BOARD_FILES_SERVICE_PATH)?.hooks({
    before: { find: [ensureCanViewBoard('view files on this board')] },
  });

  // ============================================================================
  // Board archive/unarchive routes (hooks only — services registered elsewhere)
  // ============================================================================

  if (boardsService) {
    app.use('/boards/:id/archive', {
      async create(_data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Board ID required');
        return boardsService.archive(id, params);
      },
    });

    app.service('/boards/:id/archive').hooks({
      before: {
        create: [
          requireAuth,
          requireMinimumRole(ROLES.MEMBER, 'archive boards'),
          ensureCanMutateBoard('archive this board'),
        ],
      },
      after: { create: [clearRealtimeBranchVisibility] },
    });

    // POST /boards/:id/unarchive - Unarchive a board
    app.use('/boards/:id/unarchive', {
      async create(_data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Board ID required');
        return boardsService.unarchive(id, params);
      },
    });

    app.service('/boards/:id/unarchive').hooks({
      before: {
        create: [
          requireAuth,
          requireMinimumRole(ROLES.MEMBER, 'unarchive boards'),
          ensureCanMutateBoard('unarchive this board'),
        ],
      },
      after: { create: [clearRealtimeBranchVisibility] },
    });
  } // end boards archive/unarchive

  // Tenant hooks are registered last so service-specific authentication hooks
  // (which populate params.user / params.authentication) run before tenant
  // resolution in required_from_auth mode.
  if (tenantColumnsEnabled) {
    registerTenantHooks();
  } else {
    registerTenantDatabaseScopeForOwnedServices();
  }
  registerTenantIdentityHooks();
}
