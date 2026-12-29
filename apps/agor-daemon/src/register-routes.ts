import { resolveClaudeOAuthCapability } from '@agor/core/config';
import {
  getPostgresSqlState,
  isPostgresDatabaseHandle,
  retryOnTransientDbError,
} from '@agor/core/db';
import {
  BRANCH_WORKSPACE_NOTIFICATION_DISMISS_SERVICE,
  PRODUCT_ANALYTICS_SERVICE,
} from '@agor/core/types';
import { BranchWorkspaceNotificationService } from './services/branch-workspace-notification';
import { ProductAnalyticsService } from './services/product-analytics.js';
import { sandboxManagedCredentialIsolationAvailable } from './utils/sandbox-wrap.js';
/**
 * Authentication & Custom REST Routes Registration
 *
 * Registers authentication configuration, token refresh, custom REST
 * endpoints (prompt, stop, fork, spawn, upload, etc.), and the error handler.
 * Extracted from index.ts for maintainability.
 */

import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import type { SessionInitializationRequest } from '@agor/core/api';
import {
  type AgorConfig,
  ENV_VAR_CONSTRAINTS,
  environmentCommandCapabilities,
  isEnvVarAllowed,
  permanentBranchDeletionCapability,
  type ResolvedDeploymentConfig,
  type ResolvedExternalLaunchProvider,
  requireDeploymentId,
  resolveBranchStorageConfig,
  resolveIdentityAuthority,
  resolveMultiTenancyConfig,
  resolvePasswordPolicyRequirements,
  resolveRefreshTokenTtlSeconds,
  resolveSdkWatchdogConfig,
  resolveSessionMaxLifetimeSeconds,
  resolveTeammateFrameworkRepoUrl,
  resolveTenantContext,
} from '@agor/core/config';
import {
  assertTenantWritable,
  BoardCommentsRepository,
  BoardRepository,
  BranchRepository,
  bindRepositoryToTenantUnitOfWork,
  generateId,
  getCurrentTenantId,
  getMCPEgressGatewayMode,
  isScheduledInitialTaskRevoked,
  isTransientDbConnectionError,
  MCPCatalogCandidateRepository,
  MCPServerRepository,
  MessagesRepository,
  MISSING_TASK_ACTOR_ERROR,
  resolveMcpMemberPolicy,
  runWithTenantDatabaseScope,
  runWithTenantDatabaseTransaction,
  ScheduleRepository,
  type SessionRepository,
  setMCPEgressGatewayMode,
  setMcpMemberPolicy,
  shortId,
  TaskRepository,
  TenantDisplayRepository,
  type TenantScopeAwareDatabase,
  type TenantScopedDatabase,
  UploadRepository,
  UserMCPOAuthTokenRepository,
  UsersRepository,
} from '@agor/core/db';
import { MANAGED_ENV_EXECUTION_MODE_DEFAULT } from '@agor/core/environment/webhook';
import type { Application } from '@agor/core/feathers';
import {
  AuthenticationService,
  BadRequest,
  Conflict,
  errorHandler,
  Forbidden,
  LocalStrategy,
  NotAuthenticated,
  NotFound,
} from '@agor/core/feathers';
import {
  activeSessionMcpServers,
  isMCPServerNotUsableError,
  isMCPServerUsableBy,
  MCP_RUNTIME_PROVIDER_CAPABILITIES,
  mcpRuntimeProviderCapability,
} from '@agor/core/mcp';
import { escapePromptProvenanceSentinels } from '@agor/core/templates/prompt-provenance';
import type {
  AuthenticatedParams,
  BoardComment,
  BoardCommentReposition,
  BranchArchiveOrDeleteOptions,
  CreateUserApiKeyRequest,
  CurrentUserIdentity,
  HookContext,
  MCPMemberPolicy,
  MCPMemberPolicySetting,
  MCPRuntimeRecovery,
  MCPRuntimeRefreshRequest,
  MCPRuntimeRefreshResultRequest,
  MCPRuntimeReprojection,
  MCPServer,
  MCPServerID,
  Message,
  MessageID,
  MessageSource,
  Params,
  ScheduleID,
  Session,
  SessionID,
  SessionMCPServer,
  SessionStopResult,
  StreamingEventType,
  Task,
  TaskID,
  TaskLaunchFields,
  TaskMetadata,
  TenantID,
  User,
  UserID,
  UUID,
} from '@agor/core/types';
import {
  boardCommentZoneParentObjectKey,
  hasMinimumRole,
  isBranchArchiveOrDeleteOptions,
  isCanonicalFullUuid,
  isTaskPendingDispatch,
  isUserApiKeySource,
  MCP_MEMBER_POLICIES,
  MCP_MEMBER_POLICY_CHANGED_EVENT,
  MessageRole,
  normalizeRole,
  ROLES,
  SessionStatus,
  TaskStatus,
  UPLOAD_REQUEST_ID_HEADER,
} from '@agor/core/types';
import { isNotFoundError } from '@agor/core/utils/errors';
import { type LogContext, runWithLogContext } from '@agor/core/utils/log-context';
import type { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { createApiKeyMembershipCheck } from './auth/api-key-membership-check.js';
import {
  gatewaySlackUploadExecutorCommandId,
  uploadMaterializeExecutorCommandId,
} from './auth/executor-command-ids.js';
import { getOrCreateExecutorConnectionRevocationFence } from './auth/executor-connection-admission.js';
import {
  authenticatedTaskExecutorRuntimeScope,
  matchesExecutorCommandRuntimeScope,
  matchesTaskExecutorRuntimeScope,
} from './auth/executor-runtime-scope.js';
import { createIssueBrowserTokensHook } from './auth/issue-browser-tokens-hook.js';
import {
  createLaunchAuthService,
  createLaunchProjectionSerializer,
  createLaunchSessionRevalidator,
  launchSessionsAreRevalidated,
  resolveLaunchConnectionBounds,
  resolvePublicLaunchAuthSettings,
} from './auth/launch-auth.js';
import { createRefreshTokenService } from './auth/refresh-token-service.js';
import {
  issueRuntimeToken,
  RUNTIME_JWT_AUDIENCE,
  RUNTIME_JWT_ISSUER,
} from './auth/runtime-tokens.js';
import {
  assertAuthenticationUserAuthMetadata,
  authCredentialGenerationClaim,
  authTokenIssuedAtClaim,
} from './auth/token-invalidation.js';
import type {
  BoardsServiceImpl,
  BranchesServiceImpl,
  ReposServiceImpl,
  SessionsServiceImpl,
  TasksServiceImpl,
} from './declarations.js';
import { registerExecutorResponseRoutes } from './executor-response-channel.js';
import { probeDatabase, probePendingMigrations } from './health/db-probe.js';
import { authenticatedHealthInstance, publicHealthInstance } from './health/instance.js';
import {
  authenticatedHealthDb,
  healthMigrations,
  healthStatus,
  publicHealthDb,
} from './health/payload.js';
import { registerHealthProbeRoutes } from './health/routes.js';
import { issueMCPEgressCapability, verifyMCPEgressCapability } from './mcp-egress/capability.js';
import {
  coordinateMCPEgressRolloutChange,
  coordinateSessionMCPRevocation,
} from './mcp-egress/coordination.js';
import {
  classifyMCPRuntimeProjection,
  MCPEgressGateway,
  mcpAuthorityFingerprint,
  mcpEgressEligibility,
  mcpEgressMaterialHash,
  mcpOAuthGrantIdentity,
  mcpToolPolicyHash,
  projectMCPServerForExecutor,
  resolveMCPEgressEnvironment,
} from './mcp-egress/gateway.js';
import { createMCPEgressHttpHandler } from './mcp-egress/http-handler.js';
import { validateMCPEgressRolloutChange } from './mcp-egress/rollout.js';
import { createFeathersMetricsHook } from './metrics/feathers.js';
import { getDaemonMetrics, getDaemonOperationalMetrics } from './metrics/index.js';
import { recordDispatchClaim } from './metrics/task-lifecycle.js';
import { resolveForUserIdWithGate } from './oauth-auth-helpers.js';
import {
  deliverPermissionDecision,
  type PermissionDecisionSubmission,
} from './permissions/deliver-permission-decision.js';
import { userScopedAuthorizationInvalidation } from './realtime/routing.js';
import { registerTeamsGatewayIngressRoute } from './routes/teams-gateway-ingress.js';
import { publicBoardCommentRepositionInput } from './services/board-comments.js';
import type { GatewayService } from './services/gateway.js';
import {
  type GatewayAdmissionFenceParams,
  gatewayAdmissionFenceFromParams,
  requiresGatewayAdmissionFence,
} from './services/gateway-authority.js';
import { authorizeCatalogCaller } from './services/mcp-catalog-access.js';
import { createMCPCatalogConnectService } from './services/mcp-catalog-connect.js';
import { createMCPCatalogStartSessionService } from './services/mcp-catalog-start-session.js';
import { isMCPOAuthGrantAuthorizedForServer } from './services/mcp-oauth-grant-authority.js';
import { notifyMcpSlackConnectCard } from './services/mcp-slack-connect-card.js';
import { createMCPSlackConnectCardControl } from './services/mcp-slack-connect-control.js';
import {
  ScheduleBusyError,
  ScheduleNotReadyError,
  type SchedulerService,
} from './services/scheduler.js';
import { runSessionInitializationStages } from './services/session-initialization.js';
import { resolveSessionMcpViewForSession } from './services/session-mcp-effective.js';
import { createSpawnPromptService } from './services/session-spawn-prompt';
import {
  lockTenantAuthorizationFence,
  resolveCurrentTenantAuthorityActor,
} from './services/tenant-authorization-fence.js';
import type { TerminalsService } from './services/terminals.js';
import { createUserApiKeysService } from './services/user-api-keys.js';
import {
  isAuthenticationUserLookup,
  markAuthenticationUserLookup,
  markLocalAuthenticationLookup,
} from './services/users.js';
import { resolveWebTerminalCapability } from './terminal-capability.js';
import { beginExecutorTermination, forceFailUnverifiedTask } from './termination-coordinator.js';
import { createFeathersTracingHook } from './tracing/feathers.js';
import {
  REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE,
  requireActiveAgenticTool,
} from './utils/agentic-tool-runtime.js';
import { appendSystemMessage } from './utils/append-system-message.js';
import { buildAuthRateLimitKey } from './utils/auth-rate-limit-key.js';
import {
  ensureMinimumRole,
  registerAuthenticatedRoute as registerAuthenticatedRouteUnscoped,
  rejectNonScalarExternalId,
  requireMinimumRole,
} from './utils/authorization.js';
import { authorizeBranchArchiveDelete } from './utils/branch-archive-delete-authorization.js';
import {
  cacheBranchAccess,
  checkSessionOwnerOrAdmin,
  ensureBranchPermission,
  loadScheduleAndBranch,
  resolveSessionPromptAccess,
  sessionPromptDeniedMessage,
} from './utils/branch-authorization.js';
import { buildInitialUserMessage } from './utils/build-initial-user-message.js';
import { buildPrompterPrefixedPrompt } from './utils/build-prompter-prefix.js';
import { buildDatabaseHealthInfo } from './utils/database-health-diagnostics.js';
import { emitServiceEvent } from './utils/emit-service-event.js';
import {
  redactMCPServerSecrets,
  shouldExposeMCPServerSecrets,
} from './utils/mcp-header-secrets.js';
import { redactMcpRecoveryTopology } from './utils/mcp-recovery-redaction.js';
import {
  consumeMcpRefreshAttempt,
  MCP_RUNTIME_HINT_TASK_BUDGET,
  type MCPRefreshAttemptState,
} from './utils/mcp-refresh-limiter.js';
import {
  degradeMcpRuntimeRecoveryForDirectMode,
  isMcpRuntimeRecoveryEnabled,
  scheduleMcpRuntimeHint,
} from './utils/mcp-runtime-hints.js';
import { canConfigureMcpServers } from './utils/mcp-server-authorization.js';
import { authorizeMcpSessionConfigAccess } from './utils/mcp-session-config-authorization.js';
import { patchUnlessRemoved } from './utils/patch-unless-removed.js';
import { runPromptAdmissionTransaction } from './utils/prompt-admission-transaction.js';
import { promptDatabaseErrorAround } from './utils/prompt-database-error.js';
import { resolvePromptOrigin } from './utils/prompt-origin.js';
import {
  type McpPromptProvenanceStamp,
  resolvePromptProvenance,
} from './utils/prompt-provenance.js';
import {
  buildPromptTaskMetadata,
  type InternalPromptTaskMetadataInput,
} from './utils/prompt-task-metadata.js';
import { ensureScheduleRunsAsCaller } from './utils/schedule-hooks.js';
import {
  deferWithSessionQueueTenantScope,
  runWithSessionQueueTenantScope,
} from './utils/session-queue-tenant-scope.js';
import { stopSessionPreserveQueue } from './utils/session-stop.js';
import {
  sessionCanStartTask,
  shouldReconcileSessionPromptState,
} from './utils/session-task-state.js';
import { findActiveTasksForSession } from './utils/session-tasks.js';
import { type SessionTurnLocks, withSessionTurnLock } from './utils/session-turn-lock.js';
import { bindStopRouteRepositories } from './utils/stop-route-repositories.js';
import { formatStructuredLog, structuredLogErrorCode } from './utils/structured-log.js';
import {
  shouldReconcileStableInitialMessage,
  stableInitialMessageIdForTask,
} from './utils/task-initial-message.js';
import { buildTaskLaunchState } from './utils/task-launch-state.js';
import { normalizeMessageSource, runExistingTask } from './utils/task-runner.js';
import {
  MAX_TASK_START_RETRIES,
  planTaskStartRetry,
  type SubmitPrompt,
  submitTaskStartRetry,
  wasExecutorSpawnAttempted,
} from './utils/task-start-recovery.js';
import { isAgenticToolEnabledForTenant } from './utils/tenant-agentic-tool-validation.js';
import { createTenantScopedAuthenticatedRouteRegistrar } from './utils/tenant-authenticated-route.js';
import {
  createTenantDatabaseScopeAroundHook,
  createTenantWriteAdmissionAroundHook,
  deferWithTenantContext,
  withFreshTenantWrite,
} from './utils/tenant-db-scope.js';
import {
  createUploadMiddleware,
  enforceTotalUploadSize,
  getUploadLimits,
  type StagedMulterFile,
  uploadContentHeaders,
} from './utils/upload.js';
import {
  classifyUploadAuthFailure,
  toUploadErrorResponse,
  type UploadAuthFailureDiagnostics,
  type UploadFailureStage,
  uuidOrUndefined,
} from './utils/upload-http-error.js';
import { getUploadStagingStore } from './utils/upload-staging.js';
import { WIDGET_RESOLUTION_STORE_KEY, WidgetResolutionStore } from './widgets/resolution-store.js';
import { resolveWidget } from './widgets/submissions.js';

export function appendResponseHeaderValue(
  existing: string | string[] | number | undefined,
  value: string
): string {
  const existingValues = (
    Array.isArray(existing) ? existing : existing === undefined ? [] : [existing]
  )
    .flatMap((headerValue) => String(headerValue).split(','))
    .map((headerValue) => headerValue.trim())
    .filter(Boolean);
  if (existingValues.some((headerValue) => headerValue.toLowerCase() === value.toLowerCase())) {
    return existingValues.join(', ');
  }
  return [...existingValues, value].join(', ');
}

const DEBUG_AUTH_EVENTS =
  process.env.AGOR_DEBUG_AUTH_EVENTS === '1' || process.env.DEBUG?.includes('auth-events');

function authEventDebug(...args: unknown[]): void {
  if (DEBUG_AUTH_EVENTS) {
    console.debug(...args);
  }
}

const DEBUG_TASK_QUEUE =
  process.env.AGOR_DEBUG_TASK_QUEUE === '1' || process.env.DEBUG?.includes('task-queue');

function taskQueueDebug(...args: unknown[]): void {
  if (DEBUG_TASK_QUEUE) {
    console.debug(...args);
  }
}

export class AgorLocalStrategy extends LocalStrategy {
  async findEntity(username: string, params: Params) {
    markLocalAuthenticationLookup(params);
    return super.findEntity(username, params);
  }

  async getEntity(result: unknown, params: Params) {
    // Local login's final entity lookup also needs backend-only auth metadata
    // so freshly issued tokens can be bumped past a just-written invalidation
    // marker. The authentication hook redacts the metadata before returning.
    markAuthenticationUserLookup(params);
    const current = (await super.getEntity(result, params)) as {
      credential_generation?: unknown;
    };
    const verified = result as { credential_generation?: unknown };
    const verifiedGeneration =
      typeof verified.credential_generation === 'number' ? verified.credential_generation : 0;
    const currentGeneration =
      typeof current.credential_generation === 'number' ? current.credential_generation : 0;

    // The password comparison ran against `result`. If a password update won
    // while bcrypt was in flight, never mint claims from the re-fetched row as
    // though the newly stored credential had been verified.
    if (verifiedGeneration !== currentGeneration) {
      throw new NotAuthenticated('Invalid login');
    }
    return current;
  }
}

/**
 * Extended Params with route ID parameter.
 */
export interface RouteParams extends Params, GatewayAdmissionFenceParams {
  route?: {
    id?: string;
    messageId?: string;
    mcpId?: string;
    name?: string;
  };
  user?: User;
  /** Trusted internal callback request, populated by MCP tooling only. */
  _taskCompletionCallback?: NonNullable<TaskMetadata['completion_callback']>;
  /**
   * Trusted prompt-origin stamp, populated by the MCP request layer only.
   *
   * Set on `McpContext.baseServiceParams`, so it reaches this route for every
   * MCP-originated prompt without any tool opting in. Nothing on the wire can
   * produce it: the matching `metadata.prompt_provenance` key is stripped from
   * caller input unconditionally.
   */
  _promptProvenance?: McpPromptProvenanceStamp;
}

/**
 * Authorize the executor-only read of effective MCP configuration.
 *
 * Returns false for ordinary browser/API callers so the route can apply its
 * existing Session owner/admin rule. A verified task executor is accepted only
 * for its exact signed Session/Task and immutable Task actor.
 */
export async function authorizeTaskExecutorSessionMcpRead(
  params: RouteParams,
  session: Session,
  findTask: (taskId: string) => Promise<Task | null>
): Promise<boolean> {
  const scope = authenticatedTaskExecutorRuntimeScope(params);
  if (!scope) return false;
  if (scope.sessionId !== session.session_id) {
    throw new Forbidden('Executor token is not scoped to this session');
  }
  const userId = params.user?.user_id;
  if (!userId) throw new NotAuthenticated('Executor MCP read requires a prompt actor');
  const task = await findTask(scope.taskId);
  if (
    !task ||
    task.task_id !== scope.taskId ||
    task.session_id !== session.session_id ||
    task.created_by !== userId
  ) {
    throw new Forbidden('Executor task scope is no longer current');
  }
  return true;
}

/**
 * Resolve the durable actor of a queued Task.
 *
 * Queue scheduling metadata is intentionally absent from this boundary: only
 * `Task.created_by` may select credentials, mounts, or private integrations.
 */
export async function resolveQueuedTaskActor(
  task: Pick<Task, 'created_by'>,
  findUser: (userId: string) => Promise<User | null | undefined>
): Promise<User | null> {
  if (!task.created_by) return null;
  return (await findUser(task.created_by)) ?? null;
}

/**
 * Bind an executor launch to the immutable actor recorded on the Task.
 *
 * A branch-scoped Session may be promptable by several collaborators, but an
 * existing Task is not transferable between them: `Task.created_by` selects
 * provider credentials, private MCP grants, and audit attribution. Callers
 * who want to run their own prompt must use the Session prompt endpoint so it
 * creates a Task in their identity. Keeping this check at the shared launch
 * boundary also protects queue and internal call paths from identity drift.
 */
export function assertTaskExecutorPrincipal(
  task: Pick<Task, 'created_by'>,
  params: Pick<RouteParams, 'user'>
): UserID {
  const principalUserId = params.user?.user_id as UserID | undefined;
  if (!principalUserId) {
    throw new NotAuthenticated('Authentication required to run tasks');
  }
  if (task.created_by !== principalUserId) {
    throw new Forbidden(
      'Only the user who created this task can run it. Submit a new prompt to run as yourself.'
    );
  }
  return principalUserId;
}

/** Compatibility tombstone retained for stale Claude CLI restart clients. */
export function rejectRemovedClaudeCliRestart(): never {
  throw new BadRequest(REMOVED_AGENTIC_TOOL_RUNTIME_MESSAGE);
}

function isServiceAccountRoute(params: RouteParams): boolean {
  return (params.user as { _isServiceAccount?: boolean } | undefined)?._isServiceAccount === true;
}

export function requireStreamingPublisherCapability(
  params: RouteParams,
  eventData: Record<string, unknown>
): void {
  if (isServiceAccountRoute(params)) return;

  const scope = authenticatedTaskExecutorRuntimeScope(params);
  if (!scope?.taskId || eventData.task_id !== scope.taskId) {
    throw new Forbidden('Streaming events require an executor-scoped token');
  }
  if (!matchesTaskExecutorRuntimeScope(scope, eventData)) {
    throw new Forbidden('Streaming event session does not match executor scope');
  }
}

/**
 * Interface for dependencies needed by route registration.
 */
export interface RegisterRoutesContext {
  db: TenantScopeAwareDatabase;
  app: Application & { io?: import('socket.io').Server };
  config: AgorConfig;
  externalLaunchProvider: ResolvedExternalLaunchProvider;
  jwtSecret: string;
  requireAuth: (context: HookContext) => Promise<HookContext>;
  enforcePasswordChange: (context: HookContext) => Promise<HookContext>;
  superadminOpts: { allowSuperadmin: boolean };
  DB_PATH: string;
  DAEMON_PORT: number;
  DAEMON_VERSION: string;
  /** User-facing agor-live release version advertised by protocol surfaces. */
  AGOR_VERSION: string;
  /**
   * Resolved build info (sha + builtAt). Surfaced on /health so the UI can
   * detect FE/BE drift after a deploy. The SHA is the canonical version
   * signal for the version-sync banner — see setup/build-info.ts.
   */
  DAEMON_BUILD_INFO: import('./setup/build-info.js').BuildInfo;
  /**
   * Resolved security config (CSP/CORS after defaults+extras+override merge).
   * Used by /health to surface the effective policy to admin users.
   */
  resolvedSecurity: import('@agor/core/config').ResolvedSecurity;
  realtimeRuntime?: Pick<
    import('./realtime/redis-realtime.js').RedisRealtimeRuntime,
    'health' | 'isReady'
  >;
  distributedWorkIdentity: import('@agor/core/coordination').DistributedWorkIdentity;
  deployment: ResolvedDeploymentConfig;

  // Service instances from registerServices()
  sessionsService: SessionsServiceImpl;
  boardsService: BoardsServiceImpl | undefined;
  branchRepository: BranchRepository;
  usersRepository: UsersRepository;
  sessionsRepository: SessionRepository;
  sessionMCPServersService: ReturnType<
    typeof import('./services/session-mcp-servers.js').createSessionMCPServersService
  >;
  sessionEnvSelectionsService: ReturnType<
    typeof import('./services/session-env-selections.js').createSessionEnvSelectionsService
  >;
  terminalsService: TerminalsService | null;
}

export async function authorizeTaskTerminalRoute(input: {
  id: string;
  params: RouteParams;
  tasksService: Pick<TasksServiceImpl, 'get'>;
}): Promise<RouteParams> {
  const internalParams = { ...input.params, provider: undefined };
  const userId = input.params.user?.user_id as UUID | undefined;
  if (!userId) throw new NotAuthenticated('Authentication required to update tasks');
  const task = await input.tasksService.get(input.id, internalParams);
  const isAdmin = hasMinimumRole(input.params.user?.role, ROLES.ADMIN);
  if (task.created_by !== userId && !isAdmin) {
    throw new Forbidden('Only the task creator or an admin can update this task');
  }
  return internalParams;
}

/** Reconnect authorization deliberately makes a missing and foreign Task indistinguishable. */
export async function authorizeMcpReconnectRoute(
  input: Parameters<typeof authorizeTaskTerminalRoute>[0]
): Promise<RouteParams> {
  try {
    return await authorizeTaskTerminalRoute(input);
  } catch (error) {
    if (error instanceof NotFound) {
      throw new Forbidden('Only the task creator or an admin can reconnect MCP for this task');
    }
    throw error;
  }
}

/** Apply the same topology boundary to custom reconnect responses as Task reads/events. */
export function projectMcpReconnectRecoveryForViewer(input: {
  recovery: MCPRuntimeRecovery;
  task: Task;
  session: Session;
  params: RouteParams;
}): MCPRuntimeRecovery {
  if (
    hasMinimumRole(input.params.user?.role, ROLES.ADMIN) ||
    input.params.user?.user_id === input.session.created_by
  ) {
    return input.recovery;
  }
  return redactMcpRecoveryTopology({
    ...input.task,
    metadata: { ...input.task.metadata, mcp_recovery: input.recovery },
  }).metadata!.mcp_recovery!;
}

export function findMatchingUnverifiedTerminationTask(
  tasks: readonly Task[],
  expected: { taskId: string; terminationRequestedAt: string }
): Task | undefined {
  return tasks.find(
    (task) =>
      task.task_id === expected.taskId &&
      task.status === TaskStatus.STOPPING &&
      task.sdk_failure?.termination === 'unverified' &&
      task.termination_request?.requested_at === expected.terminationRequestedAt
  );
}

/** Build the required short database unit used by authenticated long-route dependencies. */
export function createRequiredTenantDatabaseRunner(db: TenantScopeAwareDatabase) {
  return <T>(work: () => Promise<T>): Promise<T> => {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing active tenant context for database operation');
    return runWithTenantDatabaseScope(db, tenantId, work);
  };
}

/** Resolve upload branch visibility and prompt authority using the authenticated tenant. */
export async function resolveUploadPromptAccess(input: {
  db: TenantScopeAwareDatabase;
  tenantId: TenantID | undefined;
  branchRepository: Pick<
    BranchRepository,
    'findById' | 'resolveUserPermission' | 'resolveSessionPromptAuthority'
  >;
  session: Session;
  userId: UUID;
}) {
  return runWithTenantDatabaseScope(input.db, input.tenantId, async () => {
    const branch = await input.branchRepository.findById(input.session.branch_id);
    if (!branch) return null;
    return resolveSessionPromptAccess({
      branchRepository: input.branchRepository,
      branch,
      session: input.session,
      userId: input.userId,
    });
  });
}

type BoardCommentRouteParams = Pick<AuthenticatedParams, 'provider' | 'user'>;

/**
 * Authorize one custom board-comment route without trusting its route id as an
 * access decision. PostgreSQL RLS handles tenant isolation; board RBAC handles
 * same-tenant private-board access. Missing, foreign-tenant, and inaccessible
 * comments intentionally produce the same result.
 */
export async function authorizeBoardCommentRouteAccess(input: {
  commentId: string;
  params: BoardCommentRouteParams;
  findComment: (commentId: string) => Promise<BoardComment | null>;
  findVisibleComment: (commentId: string, userId: UUID) => Promise<BoardComment | null>;
}): Promise<BoardComment> {
  const user = input.params.user;
  if (!user) throw new NotAuthenticated('Authentication required');
  const privileged = user._isServiceAccount || hasMinimumRole(user.role, ROLES.ADMIN);
  const comment = privileged
    ? await input.findComment(input.commentId)
    : await input.findVisibleComment(input.commentId, user.user_id as UUID);
  if (!comment) throw new NotFound('Board comment not found');
  return comment;
}

/** Caller-owned reaction identity; a submitted user_id is never authoritative. */
export function boardCommentReactionInput(
  data: { emoji?: unknown },
  params: BoardCommentRouteParams
): { user_id: string; emoji: string } {
  const userId = params.user?.user_id;
  if (!userId) throw new NotAuthenticated('Authentication required');
  if (typeof data.emoji !== 'string' || !data.emoji) throw new BadRequest('emoji required');
  return { user_id: userId, emoji: data.emoji };
}

/**
 * Replies inherit board/attachment authority from their parent. Project the
 * request onto the supported fields so callers cannot smuggle ownership,
 * reactions, resolution state, or a different parent/board reference.
 */
export function boardCommentReplyInput(
  data: Partial<BoardComment>,
  params: BoardCommentRouteParams
): Partial<BoardComment> {
  const userId = params.user?.user_id;
  if (!userId) throw new NotAuthenticated('Authentication required');
  if (typeof data.content !== 'string' || !data.content) {
    throw new BadRequest('content required');
  }
  return {
    content: data.content,
    created_by: userId as UserID,
    ...(Array.isArray(data.mentions) ? { mentions: data.mentions } : {}),
  };
}

/**
 * Authorize spatial movement without turning it into an audience mutation.
 * Branch/session attachment anchors remain immutable; relative parent IDs are
 * checked against those anchors, and zone IDs must belong to the same board.
 */
export async function authorizeBoardCommentReposition(input: {
  comment: BoardComment;
  data: BoardCommentReposition;
  params: BoardCommentRouteParams;
  findBoard: (boardId: string) => Promise<import('@agor/core/types').Board | null>;
  findVisibleBoard: (
    userId: UUID,
    boardId: string
  ) => Promise<import('@agor/core/types').Board | null>;
}): Promise<void> {
  const user = input.params.user;
  if (!user) throw new NotAuthenticated('Authentication required');
  const privileged = user._isServiceAccount || hasMinimumRole(user.role, ROLES.ADMIN);
  if (!privileged && input.comment.created_by !== user.user_id) {
    throw new Forbidden('Only the comment author may reposition this board comment');
  }

  const expectedBranchId = input.comment.branch_id ?? null;
  if (input.data.branch_id !== expectedBranchId) {
    throw new Forbidden('Board comment attachments cannot be changed while repositioning');
  }

  const relative = input.data.position.relative;
  if (!relative) return;
  if (relative.parent_type === 'branch' && relative.parent_id !== input.comment.branch_id) {
    throw new Forbidden('Board comment branch position does not match its attachment');
  }
  if (relative.parent_type === 'session' && relative.parent_id !== input.comment.session_id) {
    throw new Forbidden('Board comment session position does not match its attachment');
  }
  if (relative.parent_type === 'zone') {
    const board = privileged
      ? await input.findBoard(input.comment.board_id)
      : await input.findVisibleBoard(user.user_id as UUID, input.comment.board_id);
    if (board?.objects?.[boardCommentZoneParentObjectKey(relative.parent_id)]?.type !== 'zone') {
      throw new NotFound('Board resource not found');
    }
  }
}

/**
 * Build the catalog-connect service exactly as the production route registers it.
 * Kept as a named boundary so PostgreSQL integration coverage can exercise the
 * authenticated tenant-scoped grant lookup instead of substituting a test
 * implementation of that decisive dependency.
 */
export function createRegisteredMCPCatalogConnectService(
  app: Application,
  db: TenantScopeAwareDatabase
) {
  const runInTenantDatabaseScope = <T>(params: AuthenticatedParams, work: () => Promise<T>) => {
    const tenantId = params.tenant?.tenant_id ?? getCurrentTenantId();
    return tenantId ? runWithTenantDatabaseScope(db, tenantId, work) : work();
  };
  return createMCPCatalogConnectService(app, {
    authorizeCaller: (params) =>
      runInTenantDatabaseScope(params, () => authorizeCatalogCaller(db, params)),
    runInTenantDatabaseScope,
    async listCandidates(userId, params) {
      const read = async () => new MCPCatalogCandidateRepository(db).listForUser(userId);
      return runInTenantDatabaseScope(params, read);
    },
    async getCandidate(userId, serverId, params) {
      const read = async () => new MCPCatalogCandidateRepository(db).getForUser(userId, serverId);
      return runInTenantDatabaseScope(params, read);
    },
    async isGrantAuthorized(candidate, params) {
      const userId = params.user?.user_id as UserID | undefined;
      if (!userId) return false;
      const read = async () => {
        // Verify against the full saved row: the candidate projection redacts
        // configured client secrets, which the grant binding covers.
        const server = await new MCPServerRepository(db).findById(candidate.server.mcp_server_id);
        if (!server) return false;
        // Same subject rule as execution: a Shared server's grant is the
        // shared one; otherwise only the caller's own per-user grant.
        const grant = await new UserMCPOAuthTokenRepository(db).getCatalogGrantAuthority(
          server.auth?.oauth_mode === 'shared' ? null : userId,
          server.mcp_server_id
        );
        return Boolean(
          grant?.has_access_token && (await isMCPOAuthGrantAuthorizedForServer(db, server, grant))
        );
      };
      return runInTenantDatabaseScope(params, read);
    },
  });
}

interface BearerHttpAuthenticationService {
  create(
    data: { strategy: 'jwt'; accessToken: string },
    params: AuthenticatedParams
  ): Promise<{ user?: User; authentication?: { payload?: unknown } }>;
}

/**
 * Authenticate one raw HTTP bearer at the same tenant-aware boundary used by
 * Feathers REST middleware. The mutable params object passed into the strategy
 * is reused in the result so verified tenant context cannot be lost between
 * user lookup and the route's authorization checks.
 */
export async function authenticateBearerHttpRequest(input: {
  authentication: BearerHttpAuthenticationService;
  multiTenancy: ReturnType<typeof resolveMultiTenancyConfig>;
  headers: Record<string, unknown>;
  token: string;
}): Promise<AuthenticatedParams> {
  const authParams: AuthenticatedParams = { headers: input.headers };
  const result = await input.authentication.create(
    { strategy: 'jwt', accessToken: input.token },
    authParams
  );
  return {
    ...authParams,
    user: result.user,
    provider: 'rest',
    authentication: result.authentication,
    tenant:
      authParams.tenant ??
      resolveTenantContext(input.multiTenancy, {
        params: {
          authentication: result.authentication,
          headers: input.headers,
        },
        authPayload: result.authentication?.payload,
        headers: input.headers,
      }),
  };
}

/** Expose a bounded auth-failure reason to the upload route's failure log. */
// biome-ignore lint/suspicious/noExplicitAny: Express 5 response locals
function recordUploadAuthFailure(res: any, diagnostics: UploadAuthFailureDiagnostics): void {
  res.locals ??= {};
  res.locals.uploadFailureCode = `AUTH_${diagnostics.reason.toUpperCase()}`;
  res.locals.uploadAuthFailure = diagnostics;
}

export function createUploadAuthMiddleware(input: {
  authentication: {
    create(
      data: { strategy: 'jwt'; accessToken: string },
      params: AuthenticatedParams
    ): Promise<{ user?: User; authentication?: { payload?: unknown } }>;
  };
  multiTenancy: ReturnType<typeof resolveMultiTenancyConfig>;
}) {
  // biome-ignore lint/suspicious/noExplicitAny: Express 5 middleware request augmentation
  return async (req: any, res: any, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
      if (!token) {
        recordUploadAuthFailure(res, { reason: 'missing_bearer' });
        return res.status(401).json({ error: 'Authentication required' });
      }

      try {
        req.feathers = await authenticateBearerHttpRequest({
          authentication: input.authentication,
          multiTenancy: input.multiTenancy,
          headers: req.headers,
          token,
        });
      } catch (error) {
        // Decoded without verification purely so the failure log can report
        // the token's claimed subject and expiry; it grants nothing.
        const unverified = jwt.decode(token, { json: true });
        recordUploadAuthFailure(res, classifyUploadAuthFailure(error, unverified));
        return res.status(401).json({ error: 'Authentication required' });
      }
      next();
    } catch (error) {
      recordUploadAuthFailure(res, classifyUploadAuthFailure(error));
      res.status(401).json({ error: 'Authentication required' });
    }
  };
}

/** Called only after the Stop route's session lifecycle authorization and in trusted tenant scope. */
export async function resolveCleanupRetryTarget(input: {
  sessionId: SessionID;
  body: Record<string, unknown>;
  findTask: (taskId: string) => Promise<Task>;
}): Promise<{ taskId: TaskID; requestedAt: string; revision: string }> {
  const body = input.body;
  if (
    !isCanonicalFullUuid(body.expected_task_id) ||
    typeof body.termination_requested_at !== 'string' ||
    typeof body.recovery_revision !== 'string'
  ) {
    throw new BadRequest('An exact task and recovery request are required.');
  }
  const task = await input.findTask(body.expected_task_id as string);
  if (task.session_id !== input.sessionId)
    throw new Forbidden('This task belongs to another session.');
  return {
    taskId: task.task_id,
    requestedAt: body.termination_requested_at,
    revision: body.recovery_revision,
  };
}

export async function authorizeForceFailRoute(input: {
  session: Pick<Session, 'session_id' | 'branch_id'>;
  params: RouteParams;
  body: Record<string, unknown>;
  findTask: (taskId: string) => Promise<Task | undefined>;
  isBranchOwner: (branchId: Session['branch_id'], userId: UUID) => Promise<boolean>;
}): Promise<{ task: Task; confirmation: string; terminationRequestedAt: string }> {
  const userId = input.params.user?.user_id;
  const isAdmin = hasMinimumRole(input.params.user?.role, ROLES.ADMIN);
  const isOwner =
    !isAdmin && !!userId && (await input.isBranchOwner(input.session.branch_id, userId as UUID));
  if (!isAdmin && !isOwner) {
    throw new Forbidden('Only a branch owner or administrator may force-fail a Task.');
  }
  if (typeof input.body.confirmation !== 'string') {
    throw new BadRequest('Type STOP to confirm force-fail.');
  }
  if (
    typeof input.body.task_id !== 'string' ||
    typeof input.body.termination_requested_at !== 'string'
  ) {
    throw new BadRequest('Force-fail requires the exact Task termination request.');
  }
  const candidate = await input.findTask(input.body.task_id);
  const task =
    candidate?.session_id === input.session.session_id
      ? findMatchingUnverifiedTerminationTask([candidate], {
          taskId: input.body.task_id,
          terminationRequestedAt: input.body.termination_requested_at,
        })
      : undefined;
  if (!task) {
    throw new Conflict(
      'The Task termination state changed. Review the current Task before force-failing.'
    );
  }
  return {
    task,
    confirmation: input.body.confirmation,
    terminationRequestedAt: input.body.termination_requested_at,
  };
}

/**
 * Register authentication configuration and custom REST routes.
 */
export async function registerRoutes(ctx: RegisterRoutesContext): Promise<void> {
  const {
    db,
    app,
    config,
    externalLaunchProvider,
    jwtSecret,
    requireAuth,
    enforcePasswordChange,
    superadminOpts,
    DB_PATH,
    DAEMON_PORT: _DAEMON_PORT,
    DAEMON_VERSION,
    AGOR_VERSION,
    DAEMON_BUILD_INFO,
    resolvedSecurity,
    realtimeRuntime,
    distributedWorkIdentity,
    deployment,
    sessionsService,
    boardsService,
    branchRepository,
    usersRepository: _usersRepository,
    sessionsRepository,
    sessionMCPServersService,
    sessionEnvSelectionsService,
    terminalsService: _terminalsService,
  } = ctx;

  registerExecutorResponseRoutes(app);
  registerTeamsGatewayIngressRoute({ app, db });

  // Health and launch auth share the exact startup-resolved provider. The
  // public DTO is immutable and contains no verification or exchange secrets.
  const publicLaunchAuth = Object.freeze(resolvePublicLaunchAuthSettings(externalLaunchProvider));

  const usersService = app.service('users');
  const tasksService = app.service('tasks') as unknown as TasksServiceImpl;
  const reposService = app.service('repos') as unknown as ReposServiceImpl;
  const mcpEgressGateway = new MCPEgressGateway({
    db,
    app,
    jwtSecret,
  });
  // Internal composition seam used by MCP mutation hooks. It is never exposed
  // as a Feathers service and carries no serializable credential material.
  (app as unknown as { mcpEgressGateway?: MCPEgressGateway }).mcpEgressGateway = mcpEgressGateway;

  const mcpEgressHttpHandler = createMCPEgressHttpHandler(mcpEgressGateway);
  // @ts-expect-error FeathersJS app extends Express.
  app.post('/mcp-egress/:serverId', mcpEgressHttpHandler);
  // @ts-expect-error FeathersJS app extends Express.
  app.delete('/mcp-egress/:serverId', mcpEgressHttpHandler);
  // Streamable HTTP GET opens a server-stream channel. This phase cannot
  // mediate it without unbounded buffering, so reject before capability or DNS work.
  // @ts-expect-error FeathersJS app extends Express.
  app.all('/mcp-egress/:serverId', (req: Request, res: Response) => {
    const safeServerId = String(req.params.serverId ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
    console.warn(
      `[MCP Egress] event=request_rejected server_id=${safeServerId || '<invalid>'} code=method_not_mediated`
    );
    res
      .status(405)
      .setHeader('allow', 'POST, DELETE')
      .json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32003,
          message: 'This MCP gateway phase mediates only bounded POST and DELETE requests',
          data: { code: 'method_not_mediated' },
        },
      });
  });
  const tenantIdentityAround = createTenantDatabaseScopeAroundHook({
    db,
    config,
    jwtSecret,
    transaction: false,
  });
  const tenantWriteAdmissionAround = createTenantWriteAdmissionAroundHook(db);
  const inTenantDatabaseScope = <T>(hook: (context: HookContext) => T) =>
    async function scopedHook(context: HookContext): Promise<Awaited<T>> {
      return runWithTenantDatabaseScope(db, context.params.tenant?.tenant_id, async () =>
        hook(context)
      ) as Promise<Awaited<T>>;
    };
  const inCurrentTenantDatabaseScope = createRequiredTenantDatabaseRunner(db);

  /** Schedule orchestration after commit with tenant identity but no open transaction. */
  function deferInFreshTenantScope(params: RouteParams, fn: () => Promise<void>): void {
    deferWithTenantContext(params, fn);
  }

  /**
   * deferInFreshTenantScope with the deferred work's own log context, so its
   * lines never carry the scheduling caller's identity.
   */
  function deferInFreshTenantLogScope(
    params: RouteParams,
    logContext: LogContext,
    fn: () => Promise<void>
  ): void {
    deferWithTenantContext(params, () => runWithLogContext(logContext, fn));
  }

  const registerAuthenticatedRoute = createTenantScopedAuthenticatedRouteRegistrar({
    db,
    config,
    jwtSecret,
  });

  const registerLongAuthenticatedRoute: typeof registerAuthenticatedRouteUnscoped = (
    routeApp,
    path,
    service,
    authConfig,
    routeRequireAuth,
    options = {}
  ) =>
    registerAuthenticatedRouteUnscoped(routeApp, path, service, authConfig, routeRequireAuth, {
      ...options,
      around: [
        ...(path === '/sessions/:id/prompt' ? [promptDatabaseErrorAround] : []),
        tenantIdentityAround,
        tenantWriteAdmissionAround,
        ...(options.around ?? []),
      ],
    });

  // Long routes carry tenant identity without holding a route-wide database
  // transaction. Admission checks the write gate in one short unit before
  // orchestration begins; direct repositories and hooked services re-check it
  // at their own short write boundaries.
  const stopRouteRepositories = bindStopRouteRepositories(db, {
    taskRepo: new TaskRepository(db),
    branchRepo: branchRepository,
  });

  // Helper: safely get a service (returns undefined if not registered due to tier=off)
  const safeService = (path: string) => {
    try {
      return app.service(path);
    } catch {
      return undefined;
    }
  };

  // Get sessionTokenService from app record
  const appRecord = app as unknown as Record<string, unknown>;
  const sessionTokenService = appRecord.sessionTokenService as
    | import('./services/session-token-service.js').SessionTokenService
    | undefined;

  // ============================================================================
  // Authentication Configuration
  // ============================================================================

  const authStrategiesArray = ['api-key', 'jwt', 'local'];
  const multiTenancy = resolveMultiTenancyConfig(config);
  const tenantTokenClaim = multiTenancy.auth_claim ?? 'tenant_id';

  // Access token TTL — short by design. The /authentication/refresh route
  // (and the after-hook and /auth/launch below) issues a refresh token so users
  // stay logged in across browser restarts; the access token itself stays
  // short-lived so that a leaked one expires quickly. Both the auth-service
  // config AND the refresh endpoint MUST use this constant — if they drift,
  // the refresh path silently downgrades the security of the auth path.
  const ACCESS_TOKEN_TTL = '15m';
  // Refresh token TTL in seconds (jsonwebtoken reads a numeric expiresIn as
  // seconds). Comes from `daemon.refresh_token_ttl_seconds` or
  // AGOR_REFRESH_TOKEN_TTL_SECONDS, validated at config load. All three issuers
  // below MUST use this one value so login, launch and refresh never disagree.
  const REFRESH_TOKEN_TTL_SECONDS = resolveRefreshTokenTtlSeconds(config);
  // Absolute lifetime of a launched browser session, counted from the launch.
  const SESSION_MAX_LIFETIME_SECONDS = resolveSessionMaxLifetimeSeconds(config);

  app.set('authentication', {
    secret: jwtSecret,
    entity: 'user',
    entityId: 'user_id',
    service: 'users',
    authStrategies: authStrategiesArray,
    jwtOptions: {
      header: { typ: 'access' },
      audience: RUNTIME_JWT_AUDIENCE,
      issuer: RUNTIME_JWT_ISSUER,
      algorithm: 'HS256',
      expiresIn: ACCESS_TOKEN_TTL,
    },
    local: {
      usernameField: 'email',
      passwordField: 'password',
    },
  });

  // Configure authentication
  const authentication = new AuthenticationService(app);

  // Register the runtime JWT strategy for user, executor, terminal, and daemon credentials.
  const { RuntimeJWTStrategy } = await import('./auth/runtime-jwt-strategy.js');

  // Register authentication strategies
  authentication.register(
    'jwt',
    new RuntimeJWTStrategy({
      sessionTokenService,
      executorRevocationFence: getOrCreateExecutorConnectionRevocationFence(app),
      multiTenancy,
      ...resolveLaunchConnectionBounds(externalLaunchProvider, SESSION_MAX_LIFETIME_SECONDS),
    })
  );
  authentication.register('local', new AgorLocalStrategy());

  // Register API key authentication strategy
  const { ApiKeyStrategy } = await import('./auth/api-key-strategy.js');
  const apiKeyStrategy = new ApiKeyStrategy();
  authentication.register('api-key', apiKeyStrategy);

  // Initialize API key strategy with dependencies
  const { UserApiKeysRepository } = await import('@agor/core/db');
  const userApiKeysRepo = new UserApiKeysRepository(db);
  apiKeyStrategy.setDependencies(userApiKeysRepo, usersService, db);

  // SECURITY: Rate-limit the authentication + refresh endpoints.
  //
  // express-rate-limit gives us standardized response headers
  // (`RateLimit-Limit/Remaining/Reset`, IETF draft-7) and `Retry-After` for
  // free, plus battle-tested concurrency / clock-skew handling. The default
  // in-memory MemoryStore is fine for solo/team deployments; multi-instance
  // operators can plug in a distributed store (redis, memcached) later
  // without touching this call site.
  //
  // Mounted at `/authentication` so it covers BOTH the Feathers auth service
  // (POST /authentication) and the custom refresh endpoint
  // (POST /authentication/refresh) — Express's path-prefix matching means
  // a single middleware handles both, and the keyGenerator branches on the
  // sub-path to choose the right composite key.
  const AUTH_RATE_LIMIT_MAX = 50;
  const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

  const authRateLimiter = rateLimit({
    windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
    limit: AUTH_RATE_LIMIT_MAX,
    // Modern IETF draft-7 headers (RateLimit-*) — clients can back off.
    standardHeaders: 'draft-7',
    // Drop the legacy X-RateLimit-* set; they're noisy and non-standard.
    legacyHeaders: false,
    // Composite key on (ip, email). For the refresh sub-path the body has
    // no email, so we bucket purely by IP. Trust only Express's resolved
    // `req.ip` (which respects `app.set('trust proxy', n)`) — never
    // X-Forwarded-For directly.
    // express-rate-limit can resolve Feathers' Express 4 declaration copy
    // alongside the daemon's Express 5 declarations. The runtime request is
    // the same object; infer the middleware signature and narrow at our edge.
    keyGenerator: (req): string => buildAuthRateLimitKey(req as unknown as Request),
    message: 'Too many authentication attempts. Please try again in 15 minutes.',
  });

  // Mount BEFORE the auth service so the limiter intercepts first. The same
  // middleware also covers /authentication/refresh below thanks to Express
  // path-prefix matching.
  // biome-ignore lint/suspicious/noExplicitAny: Feathers Application vs Express middleware overload
  app.use('/authentication', authRateLimiter as any);

  app.use('/authentication', authentication);

  // Initialize SessionTokenService with JWT secret
  if (sessionTokenService) {
    sessionTokenService.setJwtSecret(jwtSecret);
    console.log('✅ SessionTokenService initialized with JWT secret (will generate JWTs)');
  }

  // Configure docs for authentication service
  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const authService = app.service('authentication') as any;
  authService.docs = {
    description: 'Authentication service for user login and token management',
    security: [],
  };

  // Hook: Issue browser access + refresh tokens with millisecond issue time.
  // Machine-token logins (executor-session / service) keep their original
  // token — see createIssueBrowserTokensHook for why.
  // Rate limiting is enforced by express-rate-limit middleware mounted on
  // `/authentication` above — by the time we reach this hook the limiter
  // has already 429'd any over-quota request.
  authService.hooks({
    after: {
      create: [
        createIssueBrowserTokensHook({
          jwtSecret,
          accessTokenTtl: ACCESS_TOKEN_TTL,
          refreshTokenTtl: REFRESH_TOKEN_TTL_SECONDS,
          sessionMaxLifetimeSeconds: SESSION_MAX_LIFETIME_SECONDS,
          pinReauthenticatedAccessExpiry: launchSessionsAreRevalidated(externalLaunchProvider),
          tenantClaim: tenantTokenClaim,
          staticTenantId:
            multiTenancy.mode === 'static' ? multiTenancy.static_tenant_id : undefined,
          debug: authEventDebug,
        }),
      ],
    },
  });

  // ============================================================================
  // One-time launch-code authentication endpoint
  // ============================================================================

  const onLaunchAuthorizationInvalidated = (tenantId: string, userId: UserID) => {
    app.emit('realtime:authorization-invalidated', {
      tenantId,
      disconnectSockets: true,
      userId,
    });
  };
  // Launch and refresh-time revalidation project the same identities through one queue.
  const serializeLaunchProjection = createLaunchProjectionSerializer();

  // biome-ignore lint/suspicious/noExplicitAny: Feathers Application vs Express middleware overload
  app.use('/auth/launch', authRateLimiter as any);
  app.use(
    '/auth/launch',
    createLaunchAuthService({
      db,
      config,
      provider: externalLaunchProvider,
      jwtSecret,
      accessTokenTtl: ACCESS_TOKEN_TTL,
      refreshTokenTtl: REFRESH_TOKEN_TTL_SECONDS,
      sessionMaxLifetimeSeconds: SESSION_MAX_LIFETIME_SECONDS,
      usersService,
      onAuthorizationInvalidated: onLaunchAuthorizationInvalidated,
      serializeProjection: serializeLaunchProjection,
    })
  );

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const launchAuthService = app.service('auth/launch') as any;
  launchAuthService.docs = {
    description: 'One-time launch-code authentication endpoint for trusted external launch issuers',
    security: [],
  };

  // ============================================================================
  // Refresh token endpoint
  // ============================================================================

  const revalidateLaunchSession = createLaunchSessionRevalidator({
    db,
    config,
    provider: externalLaunchProvider,
    serializeProjection: serializeLaunchProjection,
    // A refusal or a role change found at revalidation only concerns that user's sockets.
    onAuthorizationInvalidated: (tenantId, userId) => {
      app.emit(
        'realtime:authorization-invalidated',
        userScopedAuthorizationInvalidation(tenantId, userId)
      );
    },
  });
  const apiKeyMembershipCheck = revalidateLaunchSession
    ? createApiKeyMembershipCheck({
        revalidate: revalidateLaunchSession,
        tenantClaim: tenantTokenClaim,
      })
    : undefined;
  apiKeyStrategy.setMembershipCheck(apiKeyMembershipCheck);

  app.use(
    '/authentication/refresh',
    createRefreshTokenService({
      jwtSecret,
      accessTokenTtl: ACCESS_TOKEN_TTL,
      refreshTokenTtl: REFRESH_TOKEN_TTL_SECONDS,
      sessionMaxLifetimeSeconds: SESSION_MAX_LIFETIME_SECONDS,
      tenantClaim: tenantTokenClaim,
      usersService,
      revalidateLaunchSession,
    })
  );

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const refreshService = app.service('authentication/refresh') as any;
  refreshService.docs = {
    description: 'Token refresh endpoint - obtain a new access token using a refresh token',
    security: [],
  };

  // ============================================================================
  // Impersonation endpoint
  // ============================================================================

  const MAX_IMPERSONATION_EXPIRY_MS = 3_600_000; // 1 hour hard cap

  app.use('/authentication/impersonate', {
    async create(data: { user_id?: string; expiry_ms?: number }, params?: Params) {
      // 1. Caller must be authenticated
      const authParams = params as AuthenticatedParams;
      if (!authParams?.user?.user_id) {
        throw new NotAuthenticated('Authentication required');
      }

      const caller = authParams.user;

      // 2. Caller must have role: superadmin
      if (!hasMinimumRole(caller.role, ROLES.SUPERADMIN)) {
        throw new Forbidden('Superadmin role required for impersonation');
      }

      // 3. Caller token must NOT be an impersonated token (block recursive impersonation)
      // biome-ignore lint/suspicious/noExplicitAny: JWT payload has dynamic fields
      const authPayload = (authParams as any).authentication?.payload;
      if (authPayload?.is_impersonated === true) {
        throw new Forbidden('Cannot impersonate from an already-impersonated token');
      }

      // 4. user_id must be provided
      if (!data?.user_id) {
        throw new BadRequest('user_id is required');
      }

      // 5. Validate expiry_ms if provided
      if (data.expiry_ms != null) {
        if (typeof data.expiry_ms !== 'number' || !Number.isFinite(data.expiry_ms)) {
          throw new BadRequest('expiry_ms must be a finite number');
        }
        if (data.expiry_ms <= 0) {
          throw new BadRequest('expiry_ms must be a positive number');
        }
      }

      // 6. Target user must exist (uses usersService for consistency with refresh endpoint)
      let targetUser: User;
      try {
        targetUser = await usersService.get(data.user_id as import('@agor/core/types').UUID);
      } catch {
        throw new NotFound(`User not found: ${data.user_id}`);
      }
      assertAuthenticationUserAuthMetadata(targetUser);

      // 8. Compute expiry (default 1h, capped at 1h)
      const configuredMax =
        config.daemon?.impersonation_token_expiry_ms ?? MAX_IMPERSONATION_EXPIRY_MS;
      const maxExpiry = Math.min(configuredMax, MAX_IMPERSONATION_EXPIRY_MS);
      const requestedExpiry = data.expiry_ms ?? maxExpiry;
      const expiryMs = Math.min(requestedExpiry, maxExpiry);

      // 9. Generate token
      const jti = generateId();
      const expiresAt = new Date(Date.now() + expiryMs);

      const accessToken = issueRuntimeToken(
        {
          sub: targetUser.user_id,
          type: 'access',
          impersonated_by: caller.user_id,
          is_impersonated: true,
          jti,
          ...authCredentialGenerationClaim(targetUser),
          ...authTokenIssuedAtClaim(Date.now(), targetUser),
        },
        jwtSecret,
        Math.ceil(expiryMs / 1000)
      );

      // 10. Audit log
      console.log(
        `[auth] impersonation issued: caller=${caller.user_id} target=${targetUser.user_id} jti=${jti} exp=${expiresAt.toISOString()}`
      );

      return {
        accessToken,
        user: {
          user_id: targetUser.user_id,
          email: targetUser.email,
          name: targetUser.name,
          emoji: targetUser.emoji,
          role: targetUser.role,
        },
      };
    },
  });

  // Apply auth hooks to impersonation endpoint
  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const impersonateService = app.service('authentication/impersonate') as any;
  impersonateService.docs = {
    description:
      'Impersonation endpoint - superadmins can issue short-lived tokens scoped to any user',
  };
  impersonateService.hooks({
    before: {
      create: [requireAuth],
    },
  });

  registerAuthenticatedRoute(
    app,
    PRODUCT_ANALYTICS_SERVICE,
    new ProductAnalyticsService(),
    { create: { role: ROLES.VIEWER, action: 'record product analytics' } },
    requireAuth
  );

  // ============================================================================
  // Message streaming routes
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/messages/streaming',
    {
      async create(
        data: {
          event: StreamingEventType;
          data: Record<string, unknown>;
        },
        params: RouteParams
      ) {
        requireStreamingPublisherCapability(params, data.data);
        app.service('messages').emit(data.event, data.data);
        if (isServiceAccountRoute(params)) {
          const gatewayStreamingEvent =
            data.event === 'streaming:start' ||
            data.event === 'streaming:chunk' ||
            data.event === 'streaming:end' ||
            data.event === 'streaming:error'
              ? data.event
              : null;

          if (gatewayStreamingEvent) {
            deferInFreshTenantScope(params, async () => {
              await (
                app.service('gateway') as unknown as GatewayService
              ).handleMessageStreamingEvent(gatewayStreamingEvent, data.data);
            });
          }
        }
        return { success: true };
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'broadcast streaming events' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/tasks/streaming',
    {
      async create(
        data: {
          event: 'tool:start' | 'tool:complete' | 'thinking:chunk';
          data: Record<string, unknown>;
        },
        params: RouteParams
      ) {
        requireStreamingPublisherCapability(params, data.data);
        app.service('tasks').emit(data.event, data.data);
        if (isServiceAccountRoute(params) && data.event === 'tool:start') {
          const sessionId =
            typeof data.data.session_id === 'string' ? data.data.session_id : undefined;
          const toolName =
            typeof data.data.tool_name === 'string' ? data.data.tool_name : undefined;
          if (sessionId) {
            deferInFreshTenantScope(params, async () => {
              await (app.service('gateway') as unknown as GatewayService).updateProgress({
                session_id: sessionId,
                state: 'working',
                task_id: typeof data.data.task_id === 'string' ? data.data.task_id : undefined,
                tool_name: toolName,
              });
            });
          }
        }
        return { success: true };
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'broadcast task streaming events' },
    },
    requireAuth
  );

  // These routes re-emit canonical events onto the `messages` / `tasks`
  // services. Their own `{ success: true }` acknowledgements must not
  // broadcast as service events.
  app.service('/messages/streaming').publish(() => []);
  app.service('/tasks/streaming').publish(() => []);

  // ============================================================================
  // Sessions custom routes (fork, spawn, genealogy, prompt, stop, queue)
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/fork',
    {
      async create(data: { prompt: string; task_id?: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        console.log(`🔀 Forking session: ${shortId(id)}`);
        const forkedSession = await sessionsService.fork(id, data, params);
        console.log(`✅ Fork created: ${shortId(forkedSession.session_id)}`);

        // fork() persists through an internal service call, so emit the
        // standard event explicitly with its tenant/auth context. A raw
        // app.io.emit would bypass Feathers publication authorization and, in
        // HA, the Redis adapter would fan it out cluster-wide.
        emitServiceEvent(app, {
          path: 'sessions',
          event: 'created',
          data: forkedSession,
          params,
          id: forkedSession.session_id,
        });

        return forkedSession;
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'fork sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/spawn',
    {
      async create(data: Partial<import('@agor/core/types').SpawnConfig>, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        console.log(`🌱 Spawning session from: ${shortId(id)}`);
        const spawnedSession = await sessionsService.spawn(id, data, params);
        console.log(`✅ Spawn created: ${shortId(spawnedSession.session_id)}`);

        emitServiceEvent(app, {
          path: 'sessions',
          event: 'created',
          data: spawnedSession,
          params,
          id: spawnedSession.session_id,
        });

        return spawnedSession;
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'spawn sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/genealogy',
    {
      async find(params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        return sessionsService.getGenealogy(id, params);
      },
      // biome-ignore lint/suspicious/noExplicitAny: FeathersJS route handler type mismatch with Express RouteParams
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view session genealogy' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/archive',
    {
      async create(data: { includeChildren?: boolean } | undefined, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        return sessionsService.archive(id, data, params);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'archive sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/unarchive',
    {
      async create(data: { includeChildren?: boolean } | undefined, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        return sessionsService.unarchive(id, data, params);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'unarchive sessions' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/restart-cli',
    {
      async create() {
        return rejectRemovedClaudeCliRestart();
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'restart sessions' },
    },
    requireAuth
  );

  /**
   * Per-session local turn coalescing. This reduces redundant preparatory
   * reads and duplicate drain triggers inside one daemon; it is not a
   * correctness authority. Queue-position admission and the Session+Task
   * dispatch fence in PostgreSQL are authoritative across daemons.
   */
  const sessionTurnLocks: SessionTurnLocks = new Map();

  async function reconcileSessionPromptStateIfStuck(
    session: Session,
    taskRepo: TaskRepository,
    params: RouteParams,
    options: { ignoredTaskIds?: readonly string[] } = {}
  ): Promise<Session> {
    if (session.status !== SessionStatus.FAILED || session.ready_for_prompt === true) {
      return session;
    }

    const sessionTasks = await taskRepo.findBySession(session.session_id);
    if (!shouldReconcileSessionPromptState(session, sessionTasks, options)) return session;

    console.warn(
      `🧹 [PromptState] Repairing stuck session ${shortId(session.session_id)} ` +
        `(status=${session.status}, ready_for_prompt=${session.ready_for_prompt})`
    );
    return inCurrentTenantDatabaseScope(
      async () =>
        (await app.service('sessions').patch(
          session.session_id,
          {
            status: SessionStatus.IDLE,
            ready_for_prompt: true,
          },
          params
        )) as Session
    );
  }

  /**
   * Persist the first transcript row for a Task. Scheduled/idempotent prompts
   * pass a stable message ID, so a replacement daemon can repair a kill after
   * the dispatch claim without duplicating the prompt. Ordinary prompts retain
   * the historical best-effort/random-ID behavior and executor fallback.
   */
  async function ensureInitialUserMessage(
    task: Task,
    params: RouteParams,
    input: {
      messageStartIndex: number;
      startTimestamp: string;
      messageSource?: MessageSource;
      stableMessageId?: MessageID;
    }
  ): Promise<void> {
    if (config.execution?.daemon_writes_user_message === false) return;

    const messageRepo = bindRepositoryToTenantUnitOfWork(db, new MessagesRepository(db));
    if (input.stableMessageId) {
      const existing = await messageRepo.findById(input.stableMessageId);
      if (existing) {
        if (existing.session_id !== task.session_id || existing.task_id !== task.task_id) {
          throw new Conflict(
            `Stable initial message identity ${input.stableMessageId} is already in use`
          );
        }
        return;
      }
    }

    const isCallback = task.metadata?.is_agor_callback === true;
    const messageMetadata: Message['metadata'] = {};
    if (isCallback) messageMetadata.is_agor_callback = true;
    if (task.metadata?.prompt_provenance) {
      messageMetadata.prompt_provenance = task.metadata.prompt_provenance;
    }
    if (input.messageSource === 'gateway' || input.messageSource === 'agor') {
      messageMetadata.source = input.messageSource;
    }
    const userMessage = buildInitialUserMessage({
      messageId: input.stableMessageId,
      sessionId: task.session_id,
      taskId: task.task_id,
      index: input.messageStartIndex,
      timestamp: input.startTimestamp,
      content: task.full_prompt,
      type: isCallback ? 'system' : 'user',
      metadata: Object.keys(messageMetadata).length > 0 ? messageMetadata : undefined,
    });

    try {
      await app.service('messages').create(userMessage, params);
    } catch (error) {
      if (input.stableMessageId) {
        const winner = await messageRepo.findById(input.stableMessageId);
        if (winner?.session_id === task.session_id && winner.task_id === task.task_id) return;
        throw error;
      }
      // Don't fail the spawn — the executor's createUserMessage fallback
      // (with skip-if-exists) will write the row when it connects.
      console.warn(
        formatStructuredLog('[messages.initial]', {
          event: 'write_failed',
          task_id: task.task_id,
          outcome: 'executor_retry',
          error_code: structuredLogErrorCode(error),
        })
      );
    }
  }

  /** Repair one stable initial transcript row from durable Task state. */
  async function reconcileStableInitialUserMessage(
    task: Task,
    params: RouteParams,
    stableMessageId: MessageID,
    fallback: {
      messageStartIndex?: number;
      startTimestamp?: string;
      messageSource?: MessageSource;
    } = {}
  ): Promise<void> {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing active tenant context for message reconciliation');
    const persistedStartIndex = task.message_range?.start_index;
    const hasPersistedStartIndex =
      typeof persistedStartIndex === 'number' && persistedStartIndex >= 0;
    const fallbackStartIndex =
      typeof fallback.messageStartIndex === 'number' && fallback.messageStartIndex >= 0
        ? fallback.messageStartIndex
        : undefined;
    const messageStartIndex = hasPersistedStartIndex
      ? persistedStartIndex
      : (fallbackStartIndex ??
        (await runWithTenantDatabaseScope(db, tenantId, () =>
          sessionsRepository.countMessages(task.session_id)
        )));
    const startTimestamp =
      (hasPersistedStartIndex ? task.message_range?.start_timestamp : undefined) ??
      task.started_at ??
      fallback.startTimestamp ??
      new Date().toISOString();
    const persistedSource = task.metadata?.source ?? fallback.messageSource;
    const messageSource =
      persistedSource === 'gateway' || persistedSource === 'agor' ? persistedSource : undefined;

    await ensureInitialUserMessage(task, params, {
      messageStartIndex,
      startTimestamp,
      messageSource,
      stableMessageId,
    });
  }

  interface PreparedTaskDispatch {
    session: Session;
    messageStartIndex: number;
    startTimestamp: string;
    updates: TaskLaunchFields;
  }

  // Preparation may materialize configuration; never run it under admission locks.
  async function prepareTaskDispatch(
    sessionId: SessionID,
    params: RouteParams
  ): Promise<PreparedTaskDispatch> {
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing tenant context for dispatch preparation');
    const {
      agenticToolEnabled,
      messageStartIndex,
      session: loadedSession,
    } = await runWithTenantDatabaseScope(db, tenantId, async () => {
      const session = await sessionsService.get(sessionId, params);
      const agenticTool = requireActiveAgenticTool(session.agentic_tool);
      return {
        session,
        agenticToolEnabled: await isAgenticToolEnabledForTenant(db, tenantId, agenticTool),
        // Recompute message_range.start_index against the live message count.
        messageStartIndex: await sessionsRepository.countMessages(sessionId),
      };
    });
    if (!agenticToolEnabled) {
      throw new Forbidden(`${loadedSession.agentic_tool} is disabled for this workspace`);
    }
    const session = await runWithTenantDatabaseScope(db, tenantId, () =>
      sessionsService.materializeAgenticToolPreset(loadedSession, params)
    );
    const startTimestamp = new Date().toISOString();

    // The daemon persists launch intent and writes required sentinel git fields
    // before executor spawn. Executors claim DISPATCHING → RUNNING after
    // authenticating.
    const gitStateAtStart = 'unknown';
    const refAtStart = 'unknown';

    const launchState = buildTaskLaunchState(
      startTimestamp,
      config.execution?.executor_command_template ? 'templated' : 'local'
    );

    const updates: TaskLaunchFields = {
      ...launchState,
      ...(launchState.executor_mode
        ? { sdk_watchdog_mode: resolveSdkWatchdogConfig(config.execution).mode }
        : {}),
      message_range: {
        start_index: messageStartIndex,
        end_index: messageStartIndex + 1,
        start_timestamp: startTimestamp,
        end_timestamp: startTimestamp,
      },
      git_state: {
        ref_at_start: refAtStart,
        sha_at_start: gitStateAtStart,
      },
    };
    return { session, messageStartIndex, startTimestamp, updates };
  }

  /**
   * spawnTaskExecutor — shared post-commit launch path. Claims pending work,
   * or consumes the fresh prompt admission's already-committed dispatch claim.
   *
   * Both POST /sessions/:id/prompt and the queued-task drainer call this
   * helper. Sharing preparation and post-commit launch guarantees that:
   *
   *   - `message_range.start_index`, `git_state.{ref,sha}_at_start`, and
   *     `started_at` are prepared before the durable dispatch decision, then
   *     consumed by its winner (queued/created rows retain sentinels until claimed).
   *   - The initial user-message row is written by the daemon synchronously,
   *     before the executor process is forked. Without this, any crash
   *     during executor startup loses the prompt from the chat transcript
   *     even though `tasks.full_prompt` still has the text. Gated by
   *     `config.execution.daemon_writes_user_message` (kill switch).
   *   - `task.metadata.is_agor_callback` / `task.metadata.source` /
   *     `task.metadata.prompt_provenance` are copied onto the new message so
   *     callback styling and prompt origin (`MessageBlock.tsx`) survive the queue → run transition.
   *   - Spawn failures synthesise a `type:'system'` error message so the
   *     chat surfaces *why* the assistant didn't respond, instead of silently
   *     leaving a ghost task in FAILED with no transcript trace.
   *
   * Both repository admission paths append session.tasks atomically before
   * entering this post-commit launch path.
   */
  /**
   * Re-admit a prompt whose launch lost its database connection (see
   * task-start-recovery.ts). When it cannot be re-admitted, announce the
   * failure; gateway turn-end delivery skips Tasks planned for a retry.
   */
  async function recoverFailedTaskStart(taskId: TaskID, sessionId: SessionID): Promise<void> {
    const tenantId = getCurrentTenantId();
    if (!tenantId) return;
    try {
      const failed = await retryOnTransientDbError(() =>
        inCurrentTenantDatabaseScope(() => new TaskRepository(db).findById(taskId))
      );
      const plan = failed && planTaskStartRetry(failed);
      if (!failed || !plan) throw new Error('Task start is no longer retryable');
      await new Promise((resolve) => setTimeout(resolve, 2_000 * plan.attempt));
      const user = await inCurrentTenantDatabaseScope(() =>
        new UsersRepository(db).findById(failed.created_by)
      );
      if (!user) throw new Error('Task actor no longer exists');
      const promptService = app.service('/sessions/:id/prompt') as unknown as {
        create: SubmitPrompt;
      };
      const retry = await retryOnTransientDbError(() =>
        submitTaskStartRetry(promptService.create.bind(promptService), user, failed, plan, tenantId)
      );
      await retryOnTransientDbError(() =>
        inCurrentTenantDatabaseScope(async () => {
          const repo = new TaskRepository(db);
          const latest = await repo.findById(taskId);
          if (latest?.metadata?.startup_recovery)
            await repo.update(taskId, {
              metadata: {
                ...latest.metadata,
                startup_recovery: { ...latest.metadata.startup_recovery, status: 'readmitted' },
              },
            });
        })
      ).catch(() => console.warn('[task.start_recovery] Failed to record re-admission outcome'));
      console.warn(
        `[task.start_recovery] task=${shortId(taskId)} lost its database connection at launch; re-admitted as ${shortId(retry.task_id)} (retry ${plan.attempt} of ${MAX_TASK_START_RETRIES})`
      );
    } catch (error) {
      console.error(
        `[task.start_recovery] task=${shortId(taskId)} not re-admitted sqlstate=${getPostgresSqlState(error) ?? 'unknown'}`
      );
      await inCurrentTenantDatabaseScope(async () => {
        const repo = new TaskRepository(db);
        const latest = await repo.findById(taskId);
        if (latest?.metadata?.startup_recovery)
          await repo.update(taskId, {
            metadata: {
              ...latest.metadata,
              startup_recovery: { ...latest.metadata.startup_recovery, status: 'abandoned' },
            },
          });
      }).catch(() => undefined);
      const gateway = app.service('gateway') as unknown as GatewayService;
      await retryOnTransientDbError(() =>
        gateway.flushOutboundBuffer(sessionId, { taskId, ignoreStartRetry: true })
      ).catch(() => console.warn(`[task.start_recovery] task=${shortId(taskId)} notice failed`));
    }
  }

  async function spawnTaskExecutor(
    task: Task,
    options: {
      permissionMode?: import('@agor/core/types').PermissionMode;
      stream?: boolean;
      messageSource?: MessageSource;
      stableInitialMessageId?: MessageID;
      /** Prepared metadata alone is not ownership: name the fresh admission winner. */
      dispatch?:
        | { kind: 'claim' }
        | { kind: 'admitted'; taskId: Task['task_id']; preparation: PreparedTaskDispatch };
    },
    params: RouteParams
  ): Promise<Task> {
    const admittedLaunch = options.dispatch?.kind === 'admitted' ? options.dispatch : undefined;
    const tenantId = getCurrentTenantId();
    if (!tenantId) throw new Error('Missing active tenant context for task executor startup');
    const stableInitialMessageId = stableInitialMessageIdForTask(
      task,
      options.stableInitialMessageId
    );
    const persistedMessageSource = task.metadata?.source ?? options.messageSource;
    const runtimeMessageSource =
      persistedMessageSource === 'gateway' || persistedMessageSource === 'agor'
        ? persistedMessageSource
        : undefined;

    // A stable scheduled Task that has crossed the dispatch fence needs only
    // deterministic projection repair. Do not make that reconciliation depend
    // on mutable launch-time state (tool enablement, preset validity, or user
    // defaults): no new executor launch will occur on this path.
    if (!admittedLaunch && shouldReconcileStableInitialMessage(task, stableInitialMessageId)) {
      await reconcileStableInitialUserMessage(task, params, stableInitialMessageId, {
        messageSource: runtimeMessageSource,
      });
      return task;
    }

    // The token minted below authenticates the executor as params.user, while
    // credential services resolve secrets from Task.created_by. Those must be
    // the same durable actor; Session/branch prompt authority alone must never
    // authorize consuming somebody else's provider credential.
    assertTaskExecutorPrincipal(task, params);

    const prepared =
      admittedLaunch?.preparation ?? (await prepareTaskDispatch(task.session_id, params));
    const { session, messageStartIndex, startTimestamp } = prepared;

    if (
      admittedLaunch &&
      (task.status !== TaskStatus.DISPATCHING || admittedLaunch.taskId !== task.task_id)
    ) {
      throw new Error('Direct launch requires a freshly admitted dispatching task');
    }
    if (!admittedLaunch && !isTaskPendingDispatch(task)) return task;

    // Atomically claim queued/created → launch status. Process-local session
    // locks reduce contention, but this expected-state transition is the
    // cross-daemon fence that prevents duplicate executor launches.
    const dispatchClaim = admittedLaunch
      ? { outcome: 'claimed' as const, task }
      : await runWithTenantDatabaseTransaction(db, tenantId, async (tenantDb) => {
          await lockTenantAuthorizationFence(tenantDb, params);
          await assertTenantWritable(tenantDb, tenantId);
          return tasksService.claimDispatchAndProjectSession(
            task.task_id,
            task.status as import('@agor/core/types').TaskPendingDispatchStatus,
            prepared.updates,
            { ...params, provider: undefined }
          );
        });
    if (dispatchClaim.outcome !== 'claimed') {
      const workIdentity = app.get('distributedWorkIdentity');
      console.info(
        formatStructuredLog('[distributed-work.task-dispatch]', {
          event: 'claim_lost',
          instance_id: workIdentity?.instanceId,
          boot_id: workIdentity?.bootId,
          tenant_id: tenantId,
          task_id: task.task_id,
          session_id: task.session_id,
          observed_status: dispatchClaim.task.status,
        })
      );
      if (shouldReconcileStableInitialMessage(dispatchClaim.task, stableInitialMessageId)) {
        await reconcileStableInitialUserMessage(
          dispatchClaim.task,
          params,
          stableInitialMessageId,
          {
            messageStartIndex,
            startTimestamp,
            messageSource: runtimeMessageSource,
          }
        );
      }
      return dispatchClaim.task;
    }
    const updatedTask = dispatchClaim.task;
    if (admittedLaunch) recordDispatchClaim(getDaemonMetrics(app), dispatchClaim);

    const launchOptions = {
      permissionMode:
        task.metadata?.launch_options?.permissionMode ??
        options.permissionMode ??
        session.permission_config?.mode,
      stream: task.metadata?.launch_options?.stream ?? options.stream !== false,
    };
    const useStreaming = launchOptions.stream;
    const sessionId = task.session_id;
    const taskId = task.task_id;

    // Background spawn + failure handling. Returning the patched Task to the
    // caller before this resolves matches the previous behavior — the HTTP
    // response should not block on the executor process being live.
    // deferInFreshTenantScope uses a fresh DB connection and tenant RLS scope
    // instead of inheriting a stale committed transaction. The log context
    // names the Task's own prompter: a drained Task may run inside another
    // caller's request, whose user must not be inherited.
    const dispatchLogContext = { session_id: sessionId, task_id: taskId, user_id: task.created_by };
    // The first transcript row remains synchronous, but every fallible step
    // after the dispatch claim shares the same deferred failure settlement.
    try {
      // Alt D — write the user-message row before spawning. Gated by kill switch.
      // The executor's createUserMessage has a skip-if-exists guard so a duplicate
      // write is harmless if the daemon path is enabled.
      // Prefer task.metadata.source (set when the task was queued) over the
      // request's messageSource — the latter applies only to this drain tick.
      if (stableInitialMessageId) {
        await reconcileStableInitialUserMessage(updatedTask, params, stableInitialMessageId, {
          messageStartIndex,
          startTimestamp,
          messageSource: runtimeMessageSource,
        });
      } else {
        await ensureInitialUserMessage(task, params, {
          messageStartIndex,
          startTimestamp,
          messageSource: runtimeMessageSource,
        });
      }
    } catch (error) {
      deferInFreshTenantLogScope(params, dispatchLogContext, () => failLaunchStart(error));
      return updatedTask;
    }

    deferInFreshTenantLogScope(params, dispatchLogContext, async () => {
      try {
        // Admission already committed the projection. Publish the current row,
        // never re-apply RUNNING after Stop acquired the turn lock.
        const projection = await runWithTenantDatabaseScope(db, tenantId, async () => {
          const current = await bindRepositoryToTenantUnitOfWork(
            db,
            new TaskRepository(db)
          ).findById(taskId);
          if (current?.status !== TaskStatus.DISPATCHING) return null;
          return sessionsRepository.findById(sessionId);
        });
        if (!projection) return;
        emitServiceEvent(app, {
          path: 'sessions',
          event: 'patched',
          data: projection,
          params,
          id: sessionId,
        });

        // Tag the bytes shipped to the executor with `[Prompted by: ...]` when a
        // non-owner is prompting. The prompter identity comes from `task.created_by`
        // (NOT `params.user`): every persisted Task row requires `created_by`
        // (`createPending` for the prompt/queue/callback paths and `create` for
        // pre-created tasks run via `/tasks/:id/run`), so it survives the queue
        // / hook / drain hop intact. `params.user` can drop on hook-triggered drains
        // that don't carry `queued_by_user_id` and is therefore not authoritative.
        // See `./utils/build-prompter-prefix.ts` for the helper + tests.
        const { prompt: promptForExecutor } = await buildPrompterPrefixedPrompt({
          rawPrompt: task.full_prompt,
          sessionCreatedBy: session.created_by,
          prompterUserId: task.created_by,
          usersRepo: bindRepositoryToTenantUnitOfWork(db, new UsersRepository(db)),
        });

        console.log(
          `🚀 [Daemon] Routing ${session.agentic_tool} to Feathers/WebSocket executor (task ${shortId(taskId)})`
        );

        // A dropped database connection during launch preparation rolls back
        // with the dead socket and the pool reconnects, so the launch is
        // repeated in place, never after the executor spawn was reached.
        await retryOnTransientDbError(
          () =>
            sessionsService.executeTask(
              sessionId,
              {
                taskId,
                prompt: promptForExecutor,
                permissionMode: launchOptions.permissionMode,
                stream: useStreaming,
                messageSource: runtimeMessageSource,
                promptOrigin: resolvePromptOrigin(updatedTask, session),
              },
              params
            ),
          { shouldRetry: (error) => !wasExecutorSpawnAttempted(error) }
        );

        console.log(
          `✅ [Daemon] Executor spawned for session ${shortId(sessionId)}, waiting for task completion`
        );
      } catch (error) {
        await failLaunchStart(error);
      }
    });

    async function failLaunchStart(error: unknown): Promise<void> {
      const errorMessage = error instanceof Error ? error.message : String(error);
      // This is a daemon-owned lifecycle transition. Preserve the authenticated
      // actor and trusted tenant context for hooks/publication, but do not send
      // the originating transport provider back through server-managed write
      // guards: external callers cannot finalize Task or Message state.
      const failureParams = { ...params, provider: undefined };
      console.error(
        `❌ [Daemon] Executor spawn failed for session=${shortId(sessionId)} task=${shortId(taskId)} agent=${session.agentic_tool} unix_username=${session.unix_username ?? 'null'}: ${errorMessage}`,
        error
      );
      // Without this write the Task stays dispatching and new gateway
      // prompts queue silently behind it, so it retries the same errors.
      const completedAt = new Date().toISOString();
      const recoveryCandidate: Task = {
        ...updatedTask,
        status: TaskStatus.FAILED,
        metadata: {
          ...updatedTask.metadata,
          startup_recovery: {
            status: 'pending',
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            launch_options: launchOptions,
          },
        },
      };
      // An unspecified native mode cannot be replayed against a potentially
      // broader Session default. Only a pinned effective mode is reproducible.
      const recoveryMetadata =
        launchOptions.permissionMode !== undefined &&
        !session.scheduled_from_branch &&
        !wasExecutorSpawnAttempted(error) &&
        isTransientDbConnectionError(error) &&
        planTaskStartRetry(recoveryCandidate)
          ? recoveryCandidate.metadata
          : { ...updatedTask.metadata, startup_recovery: undefined };
      await retryOnTransientDbError(() =>
        patchUnlessRemoved(
          app,
          'tasks',
          taskId,
          {
            status: TaskStatus.FAILED,
            completed_at: completedAt,
            error_message: errorMessage,
            metadata: recoveryMetadata,
          },
          'Task',
          failureParams
        )
      );

      // Synthesize a system message so the chat surfaces *why* the agent
      // didn't respond. Without this the transcript shows only the user
      // prompt and silence even though the task list reads FAILED.
      try {
        // Recompute the next index instead of trusting `messageStartIndex
        // + 1` — the daemon-write user-message above is wrapped in a
        // try/catch and may have been swallowed, leaving a gap at
        // `messageStartIndex`. countMessages always reports the live row
        // count, so it lands the system error at the true tail whether
        // the user-message row exists or not (no gap, no collision).
        const errorContent = `⚠️ The agent failed to start.\n\n${errorMessage}`;
        // Deferred work carries tenant identity only; open the DB unit here.
        await inCurrentTenantDatabaseScope(() =>
          appendSystemMessage({
            app,
            db,
            sessionId,
            taskId,
            content: errorContent,
            role: MessageRole.ASSISTANT,
            metadata: { is_meta: true, is_task_start_failure: true },
            params: failureParams,
          })
        );
      } catch (sysErr) {
        console.warn('[Daemon] Failed to write system error message after spawn failure:', sysErr);
      }

      try {
        app.service('tasks').emit('failed', {
          task_id: taskId,
          session_id: sessionId,
          error_message: errorMessage,
        });
      } catch (emitErr) {
        console.warn('[Daemon] Failed to emit tasks:failed event:', emitErr);
      }

      await recoverFailedTaskStart(taskId, sessionId);
    }

    return updatedTask;
  }

  // ============================================================================
  // Prompt endpoint
  // ============================================================================

  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/prompt',
    {
      async create(
        data: {
          prompt: string;
          permissionMode?: import('@agor/core/types').PermissionMode;
          stream?: boolean;
          messageSource?: MessageSource;
          /**
           * Internal-only task metadata merged onto the queued/created task.
           * Used by daemon callers (e.g. widget submissions) to stamp
           * traceability fields like `system_authored` / `widget_id`.
           * External transports are rejected, and the metadata builder also
           * strips every internal field defensively for untrusted callers.
           */
          metadata?: InternalPromptTaskMetadataInput;
          /**
           * Internal-only stable task identity for idempotent producers such
           * as the scheduler. External callers may not set this field.
           */
          idempotencyTaskId?: UUID;
        },
        params: RouteParams
      ) {
        console.log(
          `📨 [Daemon] Prompt request for session ${params.route?.id ? shortId(params.route.id) : 'unknown'}`
        );
        console.log(`   Permission mode: ${data.permissionMode || 'not specified'}`);
        console.log(`   Streaming: ${data.stream !== false}`);
        console.log(`   Message source: ${data.messageSource || 'not specified'}`);

        let id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!data.prompt) throw new Error('Prompt required');
        if (data.idempotencyTaskId && params.provider) {
          throw new Forbidden('idempotencyTaskId is internal-only');
        }
        if (data.metadata !== undefined && params.provider) {
          throw new Forbidden('Task metadata is internal-only');
        }
        const promptTenantId = getCurrentTenantId();
        if (!promptTenantId) throw new Error('Missing active tenant context for prompt admission');

        // Derive external provenance server-side. Only provider-less,
        // daemon-internal producers may preserve an explicit gateway source.
        const messageSource = normalizeMessageSource(data.messageSource, params);
        if (messageSource !== data.messageSource && data.messageSource !== undefined) {
          console.warn(
            `[Daemon] Ignored caller-supplied messageSource: ${data.messageSource}; using ${messageSource ?? 'no source'}`
          );
        }

        const requestedSessionId = id;
        let session = await runWithTenantDatabaseScope(db, promptTenantId, () =>
          sessionsService.get(requestedSessionId, params)
        );
        id = session.session_id;
        const taskRepo = bindRepositoryToTenantUnitOfWork(db, new TaskRepository(db));

        // Branch RBAC — fail fast before admitting a Task. This route creates
        // its Task via `taskRepo.createPending` (repository admission), which
        // deliberately bypasses `TasksService.create` and therefore its
        // `ensureCanPromptInSession` hook. Without this check a 'session'-tier
        // collaborator prompting ANOTHER user's session is admitted rather than
        // rejected: the Task queues and the executor then runs under the session
        // OWNER's identity/home (in `unix_user_mode: sandbox`, the owner's
        // per-user home store), so the prompt either silently impersonates the
        // owner or stalls into a hung task instead of returning a clean 403.
        // Mirrors the `/tasks/:id/run` (~L1832) and upload (~L2233) routes.
        // The same check runs again inside the durable Task-admission
        // transaction below; this first pass is only a low-latency rejection.
        const promptBranchId = session.branch_id;
        const isPromptServiceAccount =
          (params.user as { _isServiceAccount?: boolean } | undefined)?._isServiceAccount === true;
        const promptUserId = params.user?.user_id as UUID | undefined;
        const assertCurrentPromptAuthority = async (
          operationDb: TenantScopedDatabase,
          currentSession: Session
        ): Promise<void> => {
          if (isPromptServiceAccount || !currentSession.branch_id) return;
          if (!promptUserId) {
            throw new NotAuthenticated('Authentication required to prompt a session');
          }
          const scopedBranchRepository = new BranchRepository(operationDb);
          const branch = await scopedBranchRepository.findById(currentSession.branch_id);
          if (!branch) {
            throw new NotFound(`Branch ${currentSession.branch_id} not found`);
          }
          const { allowed, denialReason } = await resolveSessionPromptAccess({
            branchRepository: scopedBranchRepository,
            branch,
            session: currentSession,
            userId: promptUserId,
          });
          if (!allowed) {
            throw new Forbidden(sessionPromptDeniedMessage({ denial_reason: denialReason }));
          }
        };
        if (!isPromptServiceAccount && promptBranchId) {
          await runWithTenantDatabaseScope(db, promptTenantId, (operationDb) =>
            assertCurrentPromptAuthority(operationDb, session)
          );
        }

        // The provenance sentinel is reserved on EVERY admitted prompt, not
        // only the stamped ones. That is what makes the tag mean something: it
        // can then appear in delivered text only where Agor put it, so a
        // caller cannot type a convincing block of its own and a recipient
        // does not have to judge which one is real.
        //
        // Escape rather than refuse. Rejecting would make Agor's own design
        // notes unquotable over `agor_sessions_prompt` and would lose a
        // legitimate message to punish a string. It is logged, because a body
        // carrying the reserved tag is either a quotation or an attempt, and
        // both are worth seeing.
        const escapedBody = escapePromptProvenanceSentinels(data.prompt);
        if (escapedBody.escaped > 0) {
          console.warn(
            `[Prompt] Neutralized ${escapedBody.escaped} reserved provenance sentinel(s) in a prompt body for session ${shortId(id)}`
          );
        }

        // Server-stamped prompt provenance. An MCP-originated prompt carries
        // the caller's authenticated Session identity on `params`, never in
        // `data`, so no caller can set, suppress, or imitate the block.
        //
        // Two deliberate exclusions. A `provider`-carrying transport is a
        // browser/REST caller, not an Agor session relaying on someone's
        // behalf, and must never be able to hand this route a stamp.
        // Idempotent producers (a durable `idempotencyTaskId`, e.g. widget
        // auto-resume) reconcile on exact prompt text across more than one
        // call path, so a per-caller block would break their convergence
        // rather than attest anything - and none of them relays caller text.
        const promptProvenanceStamp =
          !params.provider && !data.idempotencyTaskId ? params._promptProvenance : undefined;
        const provenance = promptProvenanceStamp
          ? resolvePromptProvenance({
              stamp: promptProvenanceStamp,
              body: escapedBody.text,
              escapedSentinels: escapedBody.escaped,
            })
          : undefined;
        const admittedPrompt = provenance?.prompt ?? escapedBody.text;

        const reconcileDurablyDispatchedTask = async (): Promise<Task | null> => {
          if (!data.idempotencyTaskId) return null;
          const prior = await taskRepo.findById(data.idempotencyTaskId);
          if (!prior) return null;
          if (prior.session_id !== id) {
            throw new Conflict(`Task identity ${data.idempotencyTaskId} is already in use`);
          }
          const expectedCreator = params.user?.user_id ?? session.created_by;
          if (prior.created_by !== expectedCreator || prior.full_prompt !== admittedPrompt) {
            throw new Conflict(`Task identity ${data.idempotencyTaskId} is already in use`);
          }
          if (isTaskPendingDispatch(prior)) return null;

          await reconcileStableInitialUserMessage(
            prior,
            params,
            prior.metadata?.initial_message_id ?? (data.idempotencyTaskId as MessageID)
          );
          return prior;
        };

        // Scheduled recovery is reconciliation, not a fresh launch admission,
        // once its stable Task has crossed the durable dispatch fence. Return
        // that Task before consulting mutable tool/preset/user configuration.
        const durableTask = await reconcileDurablyDispatchedTask();
        if (durableTask) return durableTask;

        try {
          const activeAgenticTool = requireActiveAgenticTool(session.agentic_tool);
          if (!(await isAgenticToolEnabledForTenant(db, promptTenantId, activeAgenticTool))) {
            throw new Forbidden(`${activeAgenticTool} is disabled for this workspace`);
          }
          session = await runWithTenantDatabaseScope(db, promptTenantId, () =>
            sessionsService.materializeAgenticToolPreset(session, params)
          );
          if (
            session.agentic_tool_preset_id &&
            data.permissionMode !== undefined &&
            data.permissionMode !== session.permission_config?.mode
          ) {
            throw new Forbidden('Preset-backed sessions cannot override permission mode per task');
          }
        } catch (error) {
          // Another daemon can cross the dispatch fence between the first
          // stable-Task read and launch admission. Re-check before surfacing a
          // mutable configuration failure; the winner no longer needs launch.
          const concurrentlyDurableTask = await reconcileDurablyDispatchedTask();
          if (concurrentlyDurableTask) return concurrentlyDurableTask;
          throw error;
        }

        // Prompting is an explicit request to revive this Session only. Its
        // archived local ancestors and descendants keep their own state, so
        // the Session can intentionally appear as a root until they are
        // restored separately.
        if (session.archived) {
          console.log(
            `📦 [Prompt] Auto-unarchiving session ${shortId(id)} (was archived: ${session.archived_reason || 'unknown reason'})`
          );
          const restored = await runWithTenantDatabaseScope(db, promptTenantId, () =>
            sessionsService.unarchive(id, { includeChildren: false }, params)
          );
          session = restored.session as typeof session;
        }

        if (session.status === SessionStatus.STOPPING) {
          throw new Error('Cannot send prompt: session is currently stopping');
        }

        // Admission decides direct dispatch vs durable queueing under one
        // Branch/Session fence. Preflight reads never authorize a launch.
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to prompt a session');
        }
        const createdBy = params.user.user_id;

        return await withSessionTurnLock(
          sessionTurnLocks,
          id as SessionID,
          async () => {
            let lockedSession = await runWithTenantDatabaseScope(db, promptTenantId, () =>
              sessionsService.get(id, params)
            );
            if (lockedSession.status === SessionStatus.STOPPING) {
              // The earlier STOPPING check was against pre-lock state — re-check
              // here so a session that entered STOPPING while we waited for our
              // turn doesn't accept a prompt.
              throw new Error('Cannot send prompt: session is currently stopping');
            }
            lockedSession = await reconcileSessionPromptStateIfStuck(
              lockedSession,
              taskRepo,
              params
            );

            const prior = data.idempotencyTaskId
              ? await taskRepo.findById(data.idempotencyTaskId)
              : null;
            if (prior && prior.session_id !== id) {
              throw new Conflict(`Task identity ${data.idempotencyTaskId} is already in use`);
            }

            // A fenced gateway provider never admits a Task without its event fence.
            const admissionFence = gatewayAdmissionFenceFromParams(params);
            if (
              !admissionFence &&
              requiresGatewayAdmissionFence(data.metadata?.gateway_task_source?.channel_type)
            ) {
              throw new Forbidden('Gateway Task admission requires its provider event fence');
            }
            const taskMetadata = buildPromptTaskMetadata(data.metadata, messageSource, createdBy, {
              trustedInternalMetadata: !params.provider,
            });
            taskMetadata.launch_options = {
              permissionMode: data.permissionMode,
              stream: data.stream !== false,
            };
            if (data.idempotencyTaskId) {
              taskMetadata.initial_message_id = data.idempotencyTaskId as MessageID;
            }
            if (params._taskCompletionCallback) {
              taskMetadata.completion_callback = params._taskCompletionCallback;
            }
            if (provenance) {
              taskMetadata.prompt_provenance = provenance.metadata;
            }
            // A preflight hint avoids preparation for known-busy sessions. The
            // repository rechecks queue/active work under its durable locks.
            // Stable-ID callback/widget producers keep their existing protocol.
            const preparedLaunch =
              !data.idempotencyTaskId &&
              sessionCanStartTask(lockedSession.status, lockedSession.ready_for_prompt)
                ? await prepareTaskDispatch(id as SessionID, params)
                : undefined;
            const task = await runPromptAdmissionTransaction(
              db,
              promptTenantId,
              async (operationDb) => {
                // Serialize against user/group and capability-policy mutations,
                // then re-authorize at the exact durable admission boundary.
                await lockTenantAuthorizationFence(operationDb, params);
                if (!isPromptServiceAccount) {
                  const current = await resolveCurrentTenantAuthorityActor(operationDb, params);
                  if (current.service || !hasMinimumRole(current.role, ROLES.MEMBER)) {
                    throw new Forbidden('Member access is required to prompt a session');
                  }
                }
                const admissionSession = (await sessionsService.get(id, params)) as Session;
                await assertCurrentPromptAuthority(operationDb, admissionSession);
                // An already-admitted initial Task is re-checked at its launch fence instead.
                if (
                  !prior &&
                  data.idempotencyTaskId &&
                  (await isScheduledInitialTaskRevoked(operationDb, {
                    sessionId: id,
                    taskId: data.idempotencyTaskId,
                    principalUserId: createdBy,
                  }))
                ) {
                  throw new Forbidden(
                    "This schedule's creator no longer has Manager access to its branch"
                  );
                }
                if (admissionFence) await admissionFence(operationDb);
                return new TaskRepository(operationDb).createPending({
                  task_id: data.idempotencyTaskId,
                  session_id: id as SessionID,
                  full_prompt: admittedPrompt,
                  created_by: createdBy,
                  status: TaskStatus.QUEUED,
                  metadata: Object.keys(taskMetadata).length > 0 ? taskMetadata : undefined,
                  dispatchIfIdle: preparedLaunch?.updates,
                  retryOfTaskId: taskMetadata.startup_retry?.previous_task_id,
                });
              }
            );
            await tasksService.autoTitleSession(task, params);

            if (!prior) {
              // Repository admission bypasses TasksService.create. Publish the
              // entity before its possible patched/dispatch event so reactive
              // clients observe a coherent lifecycle.
              emitServiceEvent(app, {
                path: 'tasks',
                event: 'created',
                data: task,
                params,
                id: task.task_id,
              });
            }

            const admitted = await spawnTaskExecutor(
              task,
              {
                permissionMode: data.permissionMode,
                stream: data.stream !== false,
                messageSource,
                ...(task.status === TaskStatus.DISPATCHING && preparedLaunch
                  ? {
                      dispatch: {
                        kind: 'admitted' as const,
                        taskId: task.task_id,
                        preparation: preparedLaunch,
                      },
                    }
                  : {}),
                ...(data.idempotencyTaskId
                  ? { stableInitialMessageId: data.idempotencyTaskId as MessageID }
                  : {}),
              },
              params
            );

            if (admitted.status === TaskStatus.QUEUED) {
              console.log(
                `📬 [Prompt] Queued task for session ${shortId(id)} at position ${admitted.queue_position} ` +
                  `(observed session status: ${lockedSession.status})`
              );
              app.service('tasks').emit('queued', admitted);

              // Immediate triggers are a latency hint. Durable all-daemon
              // discovery remains the recovery path if this process dies or
              // another claim changes the Session after our observation.
              deferInFreshTenantScope(params, async () => {
                try {
                  await sessionsService.triggerQueueProcessing(id as SessionID, params);
                } catch (error) {
                  console.error(
                    `[prompt.queue_trigger] failed sqlstate=${getPostgresSqlState(error) ?? 'unknown'} recovery=durable_queue_discovery`
                  );
                }
              });
            }

            // Uniform response: QUEUED means durable wait; DISPATCHING/RUNNING
            // means this or another daemon already won the launch claim.
            return admitted;
          },
          { waiterTimeoutMs: 30_000 }
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'execute prompts' },
    },
    requireAuth
  );

  // ============================================================================
  // Task run endpoint
  //
  // Explicit executor trigger for an already-created task. Lets pure-REST
  // harnesses (Python, Go, shell+curl — anything without an MCP client) drive
  // the executor by POSTing a Task row first (`POST /tasks`) and then poking
  // it awake here. Wraps `spawnTaskExecutor` via `runExistingTask` (status
  // revalidation) under `withSessionTurnLock` — the same shared session-level
  // mutex that `/sessions/:id/prompt`'s idle branch and the queue drainer
  // also acquire — so the on-the-wire effect is identical to "create a task
  // and run it now."
  //
  // Only CREATED tasks on IDLE sessions are accepted. QUEUED tasks are
  // rejected with a hint to wait for the queue drainer (running them out of
  // order would violate the queue-position invariant); busy sessions are
  // rejected with a hint to use `POST /sessions/:id/prompt` (which owns the
  // atomic create-and-queue path). Splitting the two responsibilities keeps
  // this endpoint a narrow "run this thing now" trigger.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/run',
    {
      async create(
        data: {
          permissionMode?: import('@agor/core/types').PermissionMode;
          stream?: boolean;
          messageSource?: MessageSource;
        },
        params: RouteParams
      ) {
        const taskId = params.route?.id;
        if (!taskId) throw new BadRequest('Task ID required');

        const taskRepo = new TaskRepository(db);
        const task = await taskRepo.findById(taskId);
        if (!task) {
          throw new NotFound(`Task ${taskId} not found`);
        }

        // Only CREATED tasks may be triggered. QUEUED tasks must drain in
        // queue-position order via the queue processor — running them out of
        // order would violate the invariant documented in
        // `context/concepts/task-queueing.md`. Terminal/in-flight states are
        // rejected so the caller doesn't try to revive a finished task or
        // race a live executor.
        if (task.status !== TaskStatus.CREATED) {
          const hint =
            task.status === TaskStatus.QUEUED
              ? `Queued tasks drain automatically in queue-position order ` +
                `when the session becomes idle — wait for it, or stop the ` +
                `currently running task to free the queue.`
              : `Only 'created' tasks may be triggered.`;
          throw new Conflict(
            `Task ${shortId(taskId)} cannot be run: status is '${task.status}'. ${hint}`
          );
        }

        // Branch RBAC — defense in depth. Without this, a member with
        // 'view' permission could trigger execution; the eventual
        // `tasks.patch` inside spawnTaskExecutor would still 403 via the
        // `ensureCanPromptInSession` hook, but only after we'd done extra
        // work and emitted partial state. Mirrors the upload route's
        // pattern (~L1467) and `ensureCanPromptInSession` semantics —
        // including the service-account / no-provider bypasses so executor
        // callbacks aren't held to the same checks as user requests.
        const isInternalCall = !params.provider;
        const isServiceAccount =
          (params.user as { _isServiceAccount?: boolean } | undefined)?._isServiceAccount === true;
        if (!isInternalCall && !isServiceAccount) {
          // A collaborator may prompt this Session, but cannot take over a
          // pre-created Task whose credential/audit identity belongs to a
          // different user. `/sessions/:id/prompt` creates a caller-owned Task.
          assertTaskExecutorPrincipal(task, params);
        }
        if (task.session_id && !isInternalCall && !isServiceAccount) {
          const session = await sessionsService.get(task.session_id, params);
          if (!session.branch_id) {
            // Sessions without branches are out of RBAC scope; fall through.
          } else {
            const userId = params.user?.user_id as UUID | undefined;
            if (!userId) {
              throw new Forbidden('Authentication required to run tasks');
            }
            const wt = await branchRepository.findById(session.branch_id);
            if (!wt) {
              throw new NotFound(`Branch ${session.branch_id} not found`);
            }
            const { allowed, effectiveLevel, denialReason } = await resolveSessionPromptAccess({
              branchRepository,
              branch: wt,
              session,
              userId,
            });
            if (!allowed) {
              throw new Forbidden(
                `${sessionPromptDeniedMessage({ denial_reason: denialReason })} ` +
                  `(Current branch permission: '${effectiveLevel}'.)`
              );
            }
          }
        }

        // The local lock coalesces same-process contenders. The repository's
        // Session-first dispatch claim is authoritative against other daemons
        // and also refuses to jump a durable prompt queue.
        return await withSessionTurnLock(
          sessionTurnLocks,
          task.session_id,
          async () => {
            // Re-read session state inside the lock — it may have flipped to
            // RUNNING while we waited for our turn.
            const session = await reconcileSessionPromptStateIfStuck(
              await sessionsService.get(task.session_id, params),
              taskRepo,
              params,
              { ignoredTaskIds: [task.task_id] }
            );

            if (session.status === SessionStatus.STOPPING) {
              throw new BadRequest('Cannot run task: session is currently stopping');
            }
            if (!sessionCanStartTask(session.status, session.ready_for_prompt)) {
              throw new Conflict(
                `Cannot run task ${shortId(taskId)}: session is '${session.status}'. ` +
                  `To enqueue a prompt on a busy session, POST to /sessions/:id/prompt instead — ` +
                  `it creates and queues a task atomically.`
              );
            }

            const result = await runExistingTask(
              task,
              {
                permissionMode: data.permissionMode,
                stream: data.stream !== false,
                messageSource: normalizeMessageSource(data.messageSource, params),
              },
              params,
              {
                findTaskById: (id) => taskRepo.findById(id),
                spawnFn: spawnTaskExecutor,
              }
            );
            if (result.status === TaskStatus.CREATED) {
              throw new Conflict(
                `Cannot run task ${shortId(taskId)}: another Task or queued prompt owns the Session turn.`
              );
            }
            return result;
          },
          { waiterTimeoutMs: 30_000 }
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'execute prompts' },
    },
    requireAuth
  );

  // ============================================================================
  // Spawn-subsession prompt endpoint
  //
  // Renders the bundled spawn-subsession meta-prompt server-side and forwards
  // it to /sessions/:id/prompt in a single round-trip. Clients send raw
  // `{userPrompt, config}` instead of doing the render-then-prompt dance.
  // The daemon owns the meta-prompt template, so the UI bundle stays
  // Handlebars-free.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/spawn-prompt',
    createSpawnPromptService(app),
    {
      create: { role: ROLES.MEMBER, action: 'send spawn-subsession prompts' },
    },
    requireAuth
  );

  // ============================================================================
  // Zone-trigger fire endpoint (always_new behaviour)
  //
  // Daemon is the source of truth for the zone's trigger template / agent /
  // label — the UI only sends the zone id. The shared
  // `fireAlwaysNewZoneTrigger` helper (also used by the MCP
  // `agor_branches_set_zone(triggerTemplate: true)` always_new branch)
  // does render → validate → resolve defaults → create session → attach MCPs
  // → prompt in one round-trip.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/branches/:id/fire-zone-trigger',
    {
      async create(data: { zoneId?: string }, params: RouteParams) {
        const branchId = params.route?.id;
        if (!branchId) throw new BadRequest('Branch ID required');
        if (typeof data?.zoneId !== 'string' || !data.zoneId.trim()) {
          throw new BadRequest('zoneId (string) is required');
        }

        const branch = await app.service('branches').get(branchId, params);
        if (!branch.board_id) {
          throw new BadRequest('Branch is not on a board; cannot resolve zone');
        }
        const board = await app.service('boards').get(branch.board_id, params);

        // Zones live on `board.objects` keyed by zone id; type === 'zone'.
        const zoneObj = (board as { objects?: Record<string, unknown> }).objects?.[data.zoneId] as
          | {
              type?: string;
              label?: string;
              status?: string;
              trigger?: {
                template?: string;
                agent?: import('@agor/core/types').AgenticToolName;
                behavior?: string;
              };
            }
          | undefined;
        if (zoneObj?.type !== 'zone') {
          throw new BadRequest(`Zone ${data.zoneId} not found on board ${branch.board_id}`);
        }
        if (zoneObj.trigger?.behavior !== 'always_new') {
          // This endpoint is the always_new server-side action. show_picker
          // zones flow through the modal-driven explicit-target path, not this
          // route — refuse instead of silently creating a session.
          throw new BadRequest(
            `Zone "${zoneObj.label}" trigger behaviour is "${zoneObj.trigger?.behavior}", expected "always_new"`
          );
        }

        const userId = params.user?.user_id;
        if (!userId) throw new BadRequest('Authenticated user required');
        const user = await app.service('users').get(userId, params);

        const { fireAlwaysNewZoneTrigger } = await import('./services/zone-trigger.js');
        try {
          return await fireAlwaysNewZoneTrigger({
            app,
            params,
            branch,
            board,
            zone: zoneObj,
            user,
            userId: userId as string,
          });
        } catch (err) {
          // Surface helper validation errors as BadRequest for HTTP semantics.
          const message = err instanceof Error ? err.message : String(err);
          throw new BadRequest(message);
        }
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'fire zone triggers' },
    },
    requireAuth
  );

  // ============================================================================
  // File upload endpoint
  // ============================================================================

  const branchRepo = new BranchRepository(db);
  const uploadRepo = new UploadRepository(db);
  const uploadMiddleware = createUploadMiddleware(getUploadStagingStore());

  // Executor-only data plane for staged upload materialization. The bounded
  // delegated-user command token stays in the Authorization header (never
  // URL/query/logs) and binds exactly one tenant + branch + session + handle.
  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on FeathersJS Application type
  (app as any).get('/executor/uploads/:uploadRef/content', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const params = await authenticateBearerHttpRequest({
        authentication: app.service('authentication'),
        multiTenancy,
        headers: req.headers,
        token: authHeader.slice(7),
      });
      const claims = params.authentication?.payload as Record<string, unknown> | undefined;
      const uploadRef = req.params.uploadRef;
      const sessionId = String(req.headers['x-agor-session-id'] ?? '');
      const branchId = claims?.branch_id;
      const tenant = params.tenant;
      if (
        typeof branchId !== 'string' ||
        !tenant?.tenant_id ||
        !sessionId ||
        !matchesExecutorCommandRuntimeScope(
          params,
          uploadMaterializeExecutorCommandId(sessionId, uploadRef),
          branchId
        )
      ) {
        return res.status(403).json({ error: 'Upload transfer capability denied' });
      }
      const store = getUploadStagingStore();
      const owner = {
        tenantId: tenant.tenant_id,
        sessionId: sessionId as SessionID,
        branchId: branchId as import('@agor/core/types').BranchID,
        ref: uploadRef as import('@agor/core/types').UploadRef,
      };
      const metadata = await store.inspect(owner);
      const stream = await store.read(owner);
      res.status(200);
      res.setHeader('Content-Type', metadata.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', String(metadata.size));
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      stream.once('error', (error) => {
        if (!res.headersSent) res.status(500);
        res.destroy(error as Error);
      });
      res.once('close', () =>
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.()
      );
      stream.pipe(res);
    } catch (error) {
      const status = (error as { status?: number }).status ?? 404;
      if (!res.headersSent) res.status(status).json({ error: 'Upload transfer unavailable' });
      else res.destroy();
    }
  });

  // Raw streaming executor -> daemon Slack upload data plane. Metadata is
  // bounded in headers; file bytes never enter Feathers/JSON/base64.
  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on FeathersJS Application type
  (app as any).post('/executor/gateway/slack-file-upload', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const params = await authenticateBearerHttpRequest({
        authentication: app.service('authentication'),
        multiTenancy,
        headers: req.headers,
        token: authHeader.slice(7),
      });
      const claims = params.authentication?.payload as Record<string, unknown> | undefined;
      const gatewayChannelId = String(req.headers['x-agor-gateway-channel-id'] ?? '');
      const channel = String(req.headers['x-agor-slack-channel-id'] ?? '');
      const size = Number.parseInt(String(req.headers['content-length'] ?? ''), 10);
      const branchId = claims?.branch_id;
      if (
        typeof branchId !== 'string' ||
        !matchesExecutorCommandRuntimeScope(
          params,
          gatewaySlackUploadExecutorCommandId(gatewayChannelId, channel),
          branchId
        ) ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > getUploadLimits().maxFileBytes
      ) {
        return res.status(403).json({ error: 'Slack upload capability denied' });
      }
      let received = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.byteLength;
          if (received > size || received > getUploadLimits().maxFileBytes) {
            callback(new Error('Slack upload stream exceeds its authorized size'));
            return;
          }
          callback(null, chunk);
        },
        flush(callback) {
          callback(received === size ? undefined : new Error('Slack upload stream size mismatch'));
        },
      });
      req.pipe(limiter);
      const uploaded = await (
        app.service(
          'gateway-channels'
        ) as unknown as import('./services/gateway-channels.js').GatewayChannelsService
      ).uploadFileStreamFromExecutor(
        {
          gatewayChannelId,
          channel,
          size,
          filename: decodeURIComponent(String(req.headers['x-agor-filename'] ?? 'upload')),
          ...(req.headers['x-agor-thread-ts']
            ? { threadTs: String(req.headers['x-agor-thread-ts']) }
            : {}),
          ...(req.headers['x-agor-comment']
            ? { comment: decodeURIComponent(String(req.headers['x-agor-comment'])) }
            : {}),
        },
        limiter,
        params
      );
      res.json({ uploaded });
    } catch (error) {
      const status = (error as { code?: number }).code ?? 400;
      res.status(status).json({ error: error instanceof Error ? error.message : 'Upload failed' });
    }
  });
  // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
  const authorizeUpload: any = async (req: any, res: any, next: any) => {
    try {
      const { sessionId } = req.params;
      const params = req.feathers as AuthenticatedParams;

      ensureMinimumRole(params, ROLES.MEMBER, 'upload files');

      const session = await runWithTenantDatabaseScope(db, params.tenant?.tenant_id, () =>
        sessionsService.get(sessionId, params)
      );
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }

      // Branch RBAC: mirror ensureCanPromptInSession semantics.
      // - 'prompt'/'all' → upload to any session
      // - 'session'      → upload only to own sessions
      // - 'view'/'none'  → denied
      const userId = params.user?.user_id as UUID;
      if (!session.branch_id) {
        return res.status(403).json({ error: 'Not authorized to upload to this session' });
      }
      const access = await resolveUploadPromptAccess({
        db,
        tenantId: params.tenant?.tenant_id,
        branchRepository: branchRepo,
        session,
        userId,
      });
      if (!access) {
        return res.status(404).json({ error: 'Branch not found' });
      }
      if (!access.allowed) {
        return res.status(403).json({ error: 'Not authorized to upload to this session' });
      }

      if (!params.tenant?.tenant_id || !params.user?.user_id || !session.branch_id) {
        return res.status(403).json({ error: 'Upload ownership context unavailable' });
      }
      req._uploadOwner = {
        tenantId: params.tenant.tenant_id,
        sessionId: session.session_id,
        branchId: session.branch_id,
        createdBy: params.user.user_id,
      };
      next();
    } catch (error) {
      next(error);
    }
  };

  // biome-ignore lint/suspicious/noExplicitAny: Express 5 + multer type compatibility
  const uploadHandler: any = async (req: any, res: any, next: any) => {
    try {
      const { sessionId } = req.params;
      const { notifyAgent, message } = req.body;
      const files = req.files as StagedMulterFile[];

      const params = req.feathers as AuthenticatedParams;

      if (!files || files.length === 0) {
        return res.status(400).json({ error: 'No files uploaded' });
      }

      const uploadedFiles = files.map((staged) => ({
        ref: staged.ref,
        filename: staged.name,
        size: staged.size,
        mimeType: staged.mimeType,
        createdAt: staged.createdAt,
        expiresAt: staged.expiresAt,
      }));

      let notificationError: string | null = null;
      if ((notifyAgent === 'true' || notifyAgent === true) && message) {
        try {
          const handles = uploadedFiles.map((f) => f.ref).join(', ');
          const promptText = message.replace(/\{filepath\}/g, handles);

          const promptService = app.service('/sessions/:id/prompt');
          // biome-ignore lint/suspicious/noExplicitAny: Express 5 + FeathersJS type mismatch
          const promptParams: any = {
            route: { id: sessionId },
            user: params.user,
            authentication: params.authentication,
            tenant: params.tenant,
          };
          // This provider-less nested service call represents text submitted
          // by the authenticated uploader, not daemon-authored automation.
          await promptService.create({ prompt: promptText, messageSource: 'agor' }, promptParams);
        } catch (_error) {
          console.error('❌ [Upload Handler] Failed to notify agent');
          notificationError = 'Failed to send notification to agent';
        }
      }

      res.json({
        success: true,
        files: uploadedFiles,
        ...(notificationError && { warning: notificationError }),
      });
    } catch (error) {
      next(error);
    }
  };

  type UploadRouteRequest = Request & {
    _uploadRequestId?: string;
    _uploadFailureStage?: UploadFailureStage;
  };

  // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
  const uploadLogger: any = (req: UploadRouteRequest, res: Response, next: NextFunction) => {
    const requestId = randomUUID();
    req._uploadRequestId = requestId;
    req._uploadFailureStage = 'authentication';
    res.setHeader(UPLOAD_REQUEST_ID_HEADER, requestId);
    res.setHeader(
      'Access-Control-Expose-Headers',
      appendResponseHeaderValue(
        res.getHeader('Access-Control-Expose-Headers'),
        UPLOAD_REQUEST_ID_HEADER
      )
    );
    res.once('finish', () => {
      if (res.statusCode < 400) return;
      console.error(
        formatStructuredLog('[upload]', {
          event: 'upload.failed',
          request_id: requestId,
          stage: req._uploadFailureStage ?? 'authentication',
          code: res.locals.uploadFailureCode ?? `HTTP_${res.statusCode}`,
          status: res.statusCode,
          type: res.locals.uploadFailureType ?? 'request',
          route: '/sessions/:sessionId/upload',
          session_id: uuidOrUndefined(req.params?.sessionId),
          // Verified identity once authentication succeeded; otherwise the
          // rejected token's claimed (unverified) subject and expiry.
          user_id: (req as { feathers?: AuthenticatedParams }).feathers?.user?.user_id,
          auth_reason: res.locals.uploadAuthFailure?.reason,
          token_sub_unverified: res.locals.uploadAuthFailure?.claimedSubject,
          token_expires_at_unverified: res.locals.uploadAuthFailure?.claimedExpiresAt,
        })
      );
    });

    next();
  };

  const setUploadFailureStage =
    (stage: UploadFailureStage) =>
    (req: UploadRouteRequest, _res: Response, next: NextFunction) => {
      req._uploadFailureStage = stage;
      next();
    };

  const uploadAuthMiddleware = createUploadAuthMiddleware({
    authentication: app.service('authentication'),
    multiTenancy,
  });

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on FeathersJS Application type
  (app as any).post(
    '/sessions/:sessionId/upload',
    uploadLogger,
    uploadAuthMiddleware,
    setUploadFailureStage('request_size'),
    // Cheap pre-multer Content-Length check — short-circuits before we spend
    // time writing oversize uploads to disk.
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    enforceTotalUploadSize() as any,
    setUploadFailureStage('authorization'),
    authorizeUpload,
    setUploadFailureStage('multipart'),
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 + multer type compatibility
    uploadMiddleware.array('files', 10) as any,
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    ((req: any, res: any, next: any) => {
      req._uploadFailureStage = 'handler';
      next();
      // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    }) as any,
    uploadHandler,
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    ((err: any, req: any, res: any, next: any) => {
      const requestId = req._uploadRequestId ?? randomUUID();
      const failure = toUploadErrorResponse(err, requestId);
      res.setHeader(UPLOAD_REQUEST_ID_HEADER, requestId);
      res.locals.uploadFailureCode = failure.body.code;
      res.locals.uploadFailureType = failure.type;
      res.status(failure.status).json(failure.body);
      // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    }) as any
  );

  type UploadHttpRequest = Request & {
    feathers?: AuthenticatedParams;
    params: { uploadRef: string };
  };
  const loadAuthorizedUpload = async (req: UploadHttpRequest) => {
    const params = req.feathers as AuthenticatedParams;
    const tenantId = params.tenant?.tenant_id;
    const userId = params.user?.user_id as UUID | undefined;
    if (!tenantId || !userId) throw new NotAuthenticated('Authentication required');
    const ref = req.params.uploadRef as import('@agor/core/types').UploadRef;
    const upload = await runWithTenantDatabaseScope(db, tenantId, () =>
      uploadRepo.findOwned(tenantId, ref)
    );
    if (upload?.status !== 'active') throw new NotFound('Upload unavailable');
    if (upload.expiresAt && Date.parse(upload.expiresAt) <= Date.now()) {
      throw new NotFound('Upload unavailable');
    }
    if (upload.createdBy === userId) return upload;
    const allowed = await runWithTenantDatabaseScope(db, tenantId, async () => {
      const branch = await branchRepo.findById(upload.branchId);
      if (!branch) return false;
      const access = await branchRepo.resolveUserAccess(branch, userId);
      return access.is_owner || access.can !== 'none';
    });
    if (
      !allowed &&
      !(superadminOpts.allowSuperadmin && hasMinimumRole(params.user?.role, ROLES.SUPERADMIN))
    ) {
      throw new NotFound('Upload unavailable');
    }
    return upload;
  };

  // User Settings: owner-scoped logical upload inventory.
  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).get(
    '/uploads',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const params = req.feathers as AuthenticatedParams;
        if (!params.tenant?.tenant_id || !params.user?.user_id) {
          throw new NotAuthenticated('Authentication required');
        }
        const tenantId = params.tenant.tenant_id;
        const userId = params.user.user_id as UUID;
        const uploads = await runWithTenantDatabaseScope(db, tenantId, () =>
          uploadRepo.listByUploader(tenantId, userId)
        );
        res.json({ uploads });
      } catch (error) {
        next(error);
      }
    }
  );

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).get(
    '/uploads/:uploadRef/content',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        const store = getUploadStagingStore();
        const readOwner = {
          tenantId: upload.tenantId,
          sessionId: upload.sessionId,
          branchId: upload.branchId,
          ref: upload.ref,
        };
        let offset = 0;
        let length: number | undefined;
        const range = req.headers.range;
        if (typeof range === 'string') {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (!match) return res.status(416).end();
          offset = Number(match[1]);
          const end = match[2] ? Number(match[2]) : upload.size - 1;
          if (
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(end) ||
            end < offset ||
            offset >= upload.size
          ) {
            return res.status(416).end();
          }
          length = Math.min(end, upload.size - 1) - offset + 1;
          res.status(206);
          res.setHeader('Content-Range', `bytes ${offset}-${offset + length - 1}/${upload.size}`);
        }
        const stream = await store.read({ ...readOwner, offset, ...(length ? { length } : {}) });
        // Never echo an arbitrary client-declared MIME: see uploadContentHeaders.
        for (const [name, value] of Object.entries(uploadContentHeaders(upload))) {
          res.setHeader(name, value);
        }
        res.setHeader('Content-Length', String(length ?? upload.size));
        res.setHeader('Accept-Ranges', 'bytes');
        stream.once('error', (error) => res.destroy(error as Error));
        res.once('close', () =>
          (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.()
        );
        stream.pipe(res);
      } catch (error) {
        next(error);
      }
    }
  );

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).delete(
    '/uploads/:uploadRef',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        const params = req.feathers as AuthenticatedParams;
        if (
          upload.createdBy !== params.user?.user_id &&
          !hasMinimumRole(params.user?.role, ROLES.ADMIN)
        ) {
          throw new NotFound('Upload unavailable');
        }
        await getUploadStagingStore().delete({
          tenantId: upload.tenantId,
          sessionId: upload.sessionId,
          branchId: upload.branchId,
          ref: upload.ref,
        });
        await runWithTenantDatabaseScope(db, upload.tenantId, () =>
          uploadRepo.remove(upload.tenantId, upload.ref)
        );
        res.status(204).end();
      } catch (error) {
        next(error);
      }
    }
  );

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).patch(
    '/uploads/:uploadRef',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        const params = req.feathers as AuthenticatedParams;
        if (
          upload.createdBy !== params.user?.user_id &&
          !hasMinimumRole(params.user?.role, ROLES.ADMIN)
        ) {
          throw new NotFound('Upload unavailable');
        }
        const displayName =
          typeof req.body?.displayName === 'string'
            ? req.body.displayName
                .split('')
                .filter((character: string) => {
                  const code = character.charCodeAt(0);
                  return code >= 32 && code !== 127;
                })
                .join('')
                .trim()
                .slice(0, 200)
            : '';
        if (!displayName) throw new BadRequest('displayName is required');
        const updated = await runWithTenantDatabaseScope(db, upload.tenantId, () =>
          uploadRepo.rename(upload.tenantId, upload.ref, displayName)
        );
        res.json({ upload: updated });
      } catch (error) {
        next(error);
      }
    }
  );

  // ============================================================================
  // Stop endpoint
  // ============================================================================

  // Stop coordinates durable state with an external executor and may wait for
  // its socket acknowledgement. It must not hold the route-wide tenant DB
  // transaction while waiting: emitServiceEvent correctly defers realtime
  // publication until commit, so a long transaction here would withhold the
  // Stop event until after the cooperative grace expired and containment had
  // already fallen back to SIGTERM. Internal service calls still use their
  // normal short tenant transactions.
  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/stop',
    {
      async create(data: unknown, params: RouteParams): Promise<SessionStopResult> {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
        const sessionsServiceWithHooks = app.service('sessions') as unknown as SessionsServiceImpl;
        const terminationTenantId = getCurrentTenantId();
        const runInFreshTerminationTenantWriteDatabase = <T>(work: () => Promise<T>) =>
          withFreshTenantWrite(db, terminationTenantId, work);
        const session = await inCurrentTenantDatabaseScope(() =>
          app.service('sessions').get(id, params)
        );

        // Stop is Session lifecycle control. Managers may stop any Session on
        // the branch; collaborators may stop a foreign branch Session only
        // when the workspace and branch sharing switches allow them to prompt
        // it. Force-fail deliberately skips this check and applies its narrower
        // owner-or-admin policy below.
        if (
          body.force_unverified !== true &&
          params.provider &&
          !(params.user as { _isServiceAccount?: boolean } | undefined)?._isServiceAccount
        ) {
          const stopUserId = params.user?.user_id as UUID | undefined;
          if (!stopUserId) {
            throw new NotAuthenticated('Authentication required to stop a session');
          }
          if (!session.branch_id) {
            throw new Forbidden('Not authorized to stop this session');
          }
          const access = await inCurrentTenantDatabaseScope(async () => {
            const branch = await branchRepository.findById(session.branch_id);
            if (!branch) return null;
            const branchAccess = await branchRepository.resolveUserAccess(branch, stopUserId);
            const { allowed: hasPromptAuthority } = await resolveSessionPromptAccess({
              branchRepository,
              branch,
              session,
              userId: stopUserId,
            });
            return { branchAccess, hasPromptAuthority };
          });
          if (!access) {
            throw new NotFound(`Branch ${session.branch_id} not found`);
          }
          const { hasPromptAuthority } = access;
          const isManager = access.branchAccess.can === 'all';
          const isGlobalSuperadmin =
            superadminOpts.allowSuperadmin && hasMinimumRole(params.user?.role, ROLES.SUPERADMIN);
          if (!hasPromptAuthority && !isManager && !isGlobalSuperadmin) {
            throw new Forbidden(
              session.created_by === stopUserId
                ? `Collaborator access is required to stop this session.`
                : `Manager access or permission from the session owner is required to stop this session.`
            );
          }
        }
        const triggerPreservedQueue = () => {
          deferInFreshTenantScope(params, async () => {
            try {
              await sessionsServiceWithHooks.triggerQueueProcessing(id as SessionID, params);
            } catch (error) {
              console.error(
                `❌ [Stop] Failed to process queue after stopping session ${shortId(id)}:`,
                error
              );
            }
          });
        };
        if (body.force_unverified === true) {
          const result = await withSessionTurnLock(sessionTurnLocks, id as SessionID, async () => {
            const target = await inCurrentTenantDatabaseScope(async () => {
              const session = await app.service('sessions').get(id, params);
              return authorizeForceFailRoute({
                session,
                params,
                body,
                findTask: async (taskId) => {
                  try {
                    return await app.service('tasks').get(taskId, params);
                  } catch (error) {
                    if (isNotFoundError(error)) return undefined;
                    throw error;
                  }
                },
                isBranchOwner: (branchId, userId) =>
                  stopRouteRepositories.branchRepo.isOwner(branchId, userId),
              });
            });
            const forceFail = await runInFreshTerminationTenantWriteDatabase(() =>
              forceFailUnverifiedTask({
                app,
                taskId: target.task.task_id,
                terminationRequestedAt: target.terminationRequestedAt,
                recoveryRevision:
                  typeof body.recovery_revision === 'string' ? body.recovery_revision : undefined,
                confirmation: target.confirmation,
                params,
              })
            );
            if (forceFail.outcome === 'already_terminal') {
              return {
                success: false as const,
                outcome: 'condition_changed' as const,
                reason: 'Task completed before force-fail could be applied.',
                stoppedTaskId: forceFail.task.task_id,
              };
            }
            return {
              success: true as const,
              outcome: 'force_failed' as const,
              status: TaskStatus.FAILED,
              stoppedTaskId: forceFail.task.task_id,
            };
          });
          triggerPreservedQueue();
          return result;
        }

        if (body.retry_cleanup === true) {
          const tasksService = app.service('tasks') as unknown as TasksServiceImpl;
          const { target, retry } = await runInFreshTerminationTenantWriteDatabase(async () => {
            const target = await resolveCleanupRetryTarget({
              sessionId: session.session_id,
              body,
              findTask: (taskId) => app.service('tasks').get(taskId, params),
            });
            const retry = await tasksService.retryTermination(
              target.taskId,
              target.requestedAt,
              target.revision,
              { ...params, provider: undefined }
            );
            return { target, retry };
          });
          const taskId = target.taskId;
          if (!retry?.termination_request)
            return {
              success: false,
              outcome: 'condition_changed',
              reason: 'Recovery has already changed. Check the latest session status.',
              stoppedTaskId: taskId,
            };
          // The retry marker commits before this begins; realtime owns progress, not a long UI request.
          await beginExecutorTermination({
            app,
            taskId,
            cause: retry.termination_request.cause,
            errorMessage:
              retry.termination_request.error_message ?? 'The agent stopped responding.',
            params,
            remoteConnectDeadlineExpired: true,
            allowUnownedLocalContainment: true,
            runInFreshTenantWriteDatabase: runInFreshTerminationTenantWriteDatabase,
          });
          return {
            success: false,
            outcome: 'pending',
            status: SessionStatus.STOPPING,
            pendingCode: 'coordination_in_progress',
            reason: 'Retrying cleanup.',
            stoppedTaskId: taskId,
          };
        }

        const stopReason = typeof body.reason === 'string' ? body.reason : undefined;
        if (body.expected_task_id !== undefined && !isCanonicalFullUuid(body.expected_task_id)) {
          throw new BadRequest('expected_task_id must be a canonical Task ID.');
        }
        const expectedTaskId = body.expected_task_id as TaskID | undefined;
        const result = await withSessionTurnLock(sessionTurnLocks, id as SessionID, async () =>
          stopSessionPreserveQueue(
            {
              app,
              taskRepo: stopRouteRepositories.taskRepo,
              sessionsService: sessionsServiceWithHooks,
              findActiveTasks: findActiveTasksForSession,
              runInTenantDatabaseScope: inCurrentTenantDatabaseScope,
              runInFreshTenantWriteDatabase: runInFreshTerminationTenantWriteDatabase,
            },
            id as SessionID,
            params,
            { reason: stopReason, expectedTaskId }
          )
        );

        if (result.success) {
          triggerPreservedQueue();
        }

        return result;
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'stop sessions' },
    },
    requireAuth
  );

  // ============================================================================
  // Queue listing — task-centric (was message-centric pre-never-lose-prompt).
  // The queue is the set of tasks with status='queued', ranked by
  // queue_position. Each queued task carries the full prompt + metadata; on
  // drain it transitions queued → dispatching via spawnTaskExecutor.
  //
  // Enqueueing goes through `POST /sessions/:id/prompt`: every admission first
  // takes a durable position, then the database claim decides whether it may
  // leave the queue immediately and reports the actual status to the caller.
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/tasks/queue',
    {
      async find(params: RouteParams) {
        const sessionId = params.route?.id;
        if (!sessionId) throw new Error('Session ID required');
        // Queued Tasks carry full prompts: require Session view through the hooked service.
        const { query: _query, ...readParams } = params;
        const session = await app.service('sessions').get(sessionId, readParams);

        const taskQueueRepo = new TaskRepository(db);
        const queued = await taskQueueRepo.findQueued(session.session_id);

        return {
          total: queued.length,
          data: queued,
        };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view queue' },
    },
    requireAuth
  );

  // Queue processing implementation — task-centric. `sessionTurnLocks` and
  // `queueRetryScheduled` only coalesce duplicate work inside this daemon.
  // They may disappear on process death without losing correctness: the
  // durable queue head plus Session-first dispatch claim are authoritative,
  // and the all-daemon queue worker rediscovers missed work.
  const queueRetryScheduled = new Set<SessionID>();

  async function processNextQueuedTask(sessionId: SessionID, params: RouteParams): Promise<void> {
    await runWithSessionQueueTenantScope(
      {
        db,
        config,
        sessionId,
        params,
        label: 'processNextQueuedTask',
      },
      async (scopedParams) => processNextQueuedTaskInTenantScope(sessionId, scopedParams)
    );
  }

  async function processNextQueuedTaskInTenantScope(
    sessionId: SessionID,
    params: RouteParams
  ): Promise<void> {
    const existingLock = sessionTurnLocks.get(sessionId);
    if (existingLock) {
      console.log(`⏳ [Queue] Session turn in progress for ${shortId(sessionId)}, waiting...`);

      // Race the lock against a timeout. A half-open TCP connection can leave
      // a DB query pending forever, which holds the lock indefinitely and
      // deadlocks all subsequent prompts for this session. statement_timeout
      // (60s) handles normal cases; this is the client-side backstop.
      const LOCK_WAIT_TIMEOUT_MS = 65_000;
      const outcome = await Promise.race([
        existingLock.catch(() => undefined).then(() => 'released' as const),
        new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), LOCK_WAIT_TIMEOUT_MS)
        ),
      ]);

      if (outcome === 'timeout') {
        console.error(
          `❌ [Queue] Session ${shortId(sessionId)}: turn lock held >${LOCK_WAIT_TIMEOUT_MS / 1000}s — ` +
            `holder may be stuck on a broken DB connection. Skipping this drain trigger; ` +
            `the next natural trigger (user prompt or task completion) will retry.`
        );
        return;
      }

      if (!queueRetryScheduled.has(sessionId)) {
        queueRetryScheduled.add(sessionId);
        deferWithSessionQueueTenantScope(
          {
            db,
            config,
            sessionId,
            params,
            label: 'processNextQueuedTask retry',
          },
          async (retryParams) => {
            queueRetryScheduled.delete(sessionId);
            try {
              await processNextQueuedTask(sessionId, retryParams);
            } catch (error) {
              console.error(`❌ [Queue] Retry failed for session ${shortId(sessionId)}:`, error);
            }
          },
          (error) => {
            queueRetryScheduled.delete(sessionId);
            console.error(`❌ [Queue] Retry failed for session ${shortId(sessionId)}:`, error);
          }
        );
      } else {
        console.log(
          `⏭️  [Queue] Retry already scheduled for session ${shortId(sessionId)}, not queueing another`
        );
      }
      return;
    }

    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      resolveLock = resolve;
    });
    sessionTurnLocks.set(sessionId, lockPromise);

    // Race the drain against a holder timeout. A half-open TCP connection can
    // keep spawnTaskExecutor waiting indefinitely on a DB query that never
    // completes on the Node.js side (statement_timeout only fires if Postgres
    // actually received the query). Releasing the lock after 30s lets waiting
    // prompts make progress; the background drain will eventually fail and DB
    // state will be reconciled by reconcileSessionPromptStateIfStuck.
    const HOLDER_TIMEOUT_MS = 30_000;
    try {
      await Promise.race([
        processNextQueuedTaskInternal(sessionId, params),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `processNextQueuedTaskInternal timed out for ${shortId(sessionId)} after ${HOLDER_TIMEOUT_MS / 1000}s`
                )
              ),
            HOLDER_TIMEOUT_MS
          )
        ),
      ]);
    } catch (err) {
      console.error(
        `❌ [Queue] processNextQueuedTask holder error for ${shortId(sessionId)}:`,
        err instanceof Error ? err.message : err
      );
    } finally {
      sessionTurnLocks.delete(sessionId);
      resolveLock();
    }
  }

  async function processNextQueuedTaskInternal(
    sessionId: SessionID,
    params: RouteParams
  ): Promise<void> {
    const taskRepo = bindRepositoryToTenantUnitOfWork(db, new TaskRepository(db));
    const nextTask = await taskRepo.getNextQueued(sessionId);

    if (!nextTask) {
      taskQueueDebug(`📭 No queued tasks for session ${shortId(sessionId)}`);
      return;
    }

    // Recovery triggers carry trusted tenant routing but no request user.
    // `Task.created_by` is the canonical prompt actor and credential identity;
    // callback scheduling metadata is provenance only and must never select
    // another user's token, environment, mounts, or private MCP servers.
    const userRepo = bindRepositoryToTenantUnitOfWork(db, new UsersRepository(db));
    let queuedByUser = await resolveQueuedTaskActor(nextTask, (userId) =>
      userRepo.findById(userId)
    );
    if (!queuedByUser) {
      const actorCheck = await runWithTenantDatabaseTransaction(
        db,
        getCurrentTenantId(),
        async (operationDb) => {
          await lockTenantAuthorizationFence(operationDb, params);
          return new TaskRepository(operationDb).failQueuedTaskIfCreatorMissing(nextTask.task_id);
        }
      );
      if (actorCheck.outcome === 'condition_changed') return;
      if (actorCheck.outcome === 'actor_available') {
        queuedByUser = await userRepo.findById(nextTask.created_by);
        if (queuedByUser) {
          // Continue below; the final dispatch admission rechecks this actor
          // under the same tenant fence as hard deletion.
        } else {
          deferWithSessionQueueTenantScope(
            { db, config, sessionId, params, label: 'processNextQueuedTask actor race' },
            async (retryParams) => processNextQueuedTask(sessionId, retryParams),
            (error) => console.error('❌ [Queue] Actor-race continuation failed:', error)
          );
          return;
        }
      } else {
        emitServiceEvent(app, {
          path: 'tasks',
          event: 'patched',
          data: actorCheck.task,
          params,
          id: actorCheck.task.task_id,
        });
        console.warn(
          `[task-queue] event=actor_missing task_id=${JSON.stringify(nextTask.task_id)} actor_id=${JSON.stringify(nextTask.created_by)}`
        );
        // A missing actor must not strand later valid work behind this queue
        // head. Re-enter through the ordinary drain coalescer after returning.
        deferWithSessionQueueTenantScope(
          { db, config, sessionId, params, label: 'processNextQueuedTask missing actor' },
          async (retryParams) => processNextQueuedTask(sessionId, retryParams),
          (error) => console.error('❌ [Queue] Missing-actor continuation failed:', error)
        );
        return;
      }
    }
    if (!queuedByUser) return;
    const taskParams = { ...params, user: queuedByUser } as RouteParams;

    const queuedSession = await runWithTenantDatabaseScope(db, getCurrentTenantId(), () =>
      sessionsService.get(sessionId, taskParams)
    );
    const session = await reconcileSessionPromptStateIfStuck(queuedSession, taskRepo, taskParams);

    if (!sessionCanStartTask(session.status, session.ready_for_prompt)) {
      return;
    }

    // Re-read the task — defend against the case where it was already drained
    // by a concurrent caller, or removed by an admin via DELETE /tasks/:id.
    const stillQueued = await taskRepo.findById(nextTask.task_id);
    if (!stillQueued || stillQueued.status !== TaskStatus.QUEUED) {
      console.log(`⚠️  Queued task ${shortId(nextTask.task_id)} no longer queued, skipping`);
      return;
    }

    // spawnTaskExecutor handles the QUEUED → DISPATCHING claim (recomputes
    // message_range/git_state, writes the user-message row, appends to
    // session.tasks, spawns the executor). We pass the messageSource from
    // task.metadata so callback styling survives the queue → run hop.
    const persistedSource = nextTask.metadata?.source;
    const source =
      persistedSource === 'gateway' || persistedSource === 'agor' ? persistedSource : undefined;
    const scheduledInitialTaskId = queuedSession.custom_context?.scheduled_run?.initial_task_id;
    const stableInitialMessageId = stableInitialMessageIdForTask(
      stillQueued,
      scheduledInitialTaskId === stillQueued.task_id
        ? (scheduledInitialTaskId as MessageID)
        : undefined
    );
    const admitted = await spawnTaskExecutor(
      stillQueued,
      {
        stream: true,
        messageSource: source,
        ...(stableInitialMessageId ? { stableInitialMessageId } : {}),
      },
      taskParams
    );
    if (admitted.status === TaskStatus.QUEUED) {
      taskQueueDebug(
        `⏸️  Queue head ${shortId(admitted.task_id)} remains queued after a lost/changed claim`
      );
      return;
    }
    if (
      admitted.status === TaskStatus.FAILED &&
      admitted.error_message === MISSING_TASK_ACTOR_ERROR
    ) {
      deferWithSessionQueueTenantScope(
        { db, config, sessionId, params, label: 'processNextQueuedTask actor revoked' },
        async (retryParams) => processNextQueuedTask(sessionId, retryParams),
        (error) => console.error('❌ [Queue] Actor-revoked continuation failed:', error)
      );
      return;
    }
    console.log(
      `[task-queue] event=dispatched session_id=${JSON.stringify(sessionId)} task_id=${JSON.stringify(admitted.task_id)} status=${JSON.stringify(admitted.status)}`
    );
  }

  // Inject queue processor into sessions service.
  sessionsService.setQueueProcessor(async (sessionId: SessionID, params?: RouteParams) => {
    try {
      await processNextQueuedTask(sessionId, params || {});
    } catch (error) {
      console.error(`❌ [Sessions] Failed to process queued task:`, error);
    }
  });

  // ============================================================================
  // Permission decision endpoint
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/permission-decision',
    {
      async create(data: PermissionDecisionSubmission, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        return deliverPermissionDecision({
          app,
          sessionId: id as SessionID,
          data,
          params,
          authorization: {
            branchRepository,
            allowSuperadmin: superadminOpts.allowSuperadmin,
          },
        });
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'respond to permission requests' },
    },
    requireAuth
  );

  // ============================================================================
  // Widget submission / dismissal endpoints
  //
  // The resolver handles auth, idempotency, registry dispatch, message patching,
  // auto-resume task queueing, and the `widget:resolved` broadcast.
  // ============================================================================

  const widgetResolutionMessages = bindRepositoryToTenantUnitOfWork(db, new MessagesRepository(db));
  const widgetResolutionBranches = bindRepositoryToTenantUnitOfWork(db, new BranchRepository(db));
  const widgetResolutionStore = new WidgetResolutionStore(widgetResolutionMessages, (message) => {
    emitServiceEvent(app, {
      path: 'messages',
      event: 'patched',
      data: message,
      id: message.message_id,
    });
    // A widget that also has a Slack card must retire, redraw, or complete it
    // in the same breath. This is the one writer of widget lifecycle state, so
    // hooking it here means no transition — resolve, fail, supersede — can
    // leave a live Connect button in a thread behind a settled row.
    notifyMcpSlackConnectCard(app, message);
  });
  // Every writer of widget lifecycle state goes through this one store, so it
  // is published where an in-process caller that is not a route can reach it —
  // notably the MCP tool that supersedes a replaced Connect button. The
  // repository is bound to the tenant unit of work, so it resolves its tenant
  // from the caller's ambient scope rather than from whoever constructed it.
  app.set(WIDGET_RESOLUTION_STORE_KEY, widgetResolutionStore);
  const widgetResolverDeps = {
    // biome-ignore lint/suspicious/noExplicitAny: Feathers Application shape
    app: app as any,
    runInTenantDatabaseScope: inCurrentTenantDatabaseScope,
    resolutionStore: widgetResolutionStore,
    publishResolved: (payload: Record<string, unknown>) =>
      emitServiceEvent(app, {
        path: 'messages',
        event: 'widget:resolved',
        data: payload,
        method: 'patch',
        id: payload.widget_id as string,
      }),
    resolveSessionPromptAuthority: async (
      branchId: string,
      callerUserId: UUID,
      sessionOwnerUserId: UUID,
      sessionSdkHomeScope: import('@agor/core/types').SessionSdkHomeScope
    ) =>
      widgetResolutionBranches.resolveSessionPromptAuthority(
        branchId as import('@agor/core/types').BranchID,
        callerUserId,
        sessionOwnerUserId,
        sessionSdkHomeScope
      ),
  };

  registerLongAuthenticatedRoute(
    app,
    '/widgets/:id/submit',
    {
      async create(data: Record<string, unknown>, params: RouteParams) {
        const widgetId = params.route?.id;
        if (!widgetId) throw new Error('Widget ID required');
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to submit a widget');
        }
        return resolveWidget(
          widgetId,
          { kind: 'submit', body: data ?? {} },
          { user_id: params.user.user_id as UUID, role: params.user.role as string | undefined },
          widgetResolverDeps
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'submit widgets' },
    },
    requireAuth
  );

  // The OAuth lane. The browser has finished the provider flow (or a catalog
  // connect) and is asking the daemon to check; nothing it supplies is
  // trusted, so everything that decides the outcome is read server-side from
  // the pinned widget params, the server row, and the persisted grant.
  registerLongAuthenticatedRoute(
    app,
    '/widgets/:id/oauth-resolve',
    {
      async create(
        data: { attempt_id?: unknown; mcp_server_id?: unknown } | undefined,
        params: RouteParams
      ) {
        const widgetId = params.route?.id;
        if (!widgetId) throw new Error('Widget ID required');
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to resolve a widget');
        }
        const attemptId = typeof data?.attempt_id === 'string' ? data.attempt_id : undefined;
        const mcpServerId =
          typeof data?.mcp_server_id === 'string' ? data.mcp_server_id : undefined;
        return resolveWidget(
          widgetId,
          {
            kind: 'oauth_callback',
            evidence: { attempt_id: attemptId, mcp_server_id: mcpServerId },
          },
          { user_id: params.user.user_id as UUID, role: params.user.role as string | undefined },
          widgetResolverDeps
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'resolve OAuth widgets' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/widgets/:id/dismiss',
    {
      async create(_data: unknown, params: RouteParams) {
        const widgetId = params.route?.id;
        if (!widgetId) throw new Error('Widget ID required');
        if (!params.user?.user_id) {
          throw new NotAuthenticated('Authentication required to dismiss a widget');
        }
        return resolveWidget(
          widgetId,
          { kind: 'dismiss' },
          { user_id: params.user.user_id as UUID, role: params.user.role as string | undefined },
          widgetResolverDeps
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'dismiss widgets' },
    },
    requireAuth
  );

  // ============================================================================
  // Tasks custom routes
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/complete',
    {
      async create(
        data: { git_state?: { sha_at_end?: string; commit_message?: string } },
        params: RouteParams
      ) {
        const id = params.route?.id;
        if (!id) throw new Error('Task ID required');
        const internalParams = await authorizeTaskTerminalRoute({
          id,
          params,
          tasksService,
        });
        return tasksService.complete(id, data, internalParams);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'complete tasks' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/fail',
    {
      async create(data: { error?: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Task ID required');
        const internalParams = await authorizeTaskTerminalRoute({
          id,
          params,
          tasksService,
        });
        return tasksService.fail(id, data, internalParams);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'fail tasks' },
    },
    requireAuth
  );

  // ============================================================================
  // Repos custom routes
  // ============================================================================

  registerLongAuthenticatedRoute(
    app,
    '/repos/local',
    {
      async create(data: { path: string; slug?: string }, params: RouteParams) {
        return reposService.addLocalRepository(data, params);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'add local repositories' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/repos/clone',
    {
      async create(
        data: { url: string; name?: string; slug?: string; default_branch?: string },
        params: RouteParams
      ) {
        return reposService.cloneRepository(data, params);
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'clone repositories' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/repos/:id/branches',
    {
      async create(
        data: {
          name: string;
          ref: string;
          createBranch?: boolean;
          refType?: 'branch' | 'tag';
          pullLatest?: boolean;
          sourceBranch?: string;
          /** Remote that owns sourceBranch when it differs from the destination repo. */
          sourceRemoteUrl?: string;
          issue_url?: string;
          pull_request_url?: string;
          boardId: string;
          /** Explicit board position. Omit to let the service compute a
           *  smart default — preferred for MCP/agent callers. The UI
           *  passes the viewport center so the new card lands where the
           *  user invoked the dialog. */
          position?: { x: number; y: number };
          // Branch storage model.
          storage_mode?: 'worktree' | 'clone';
          clone_depth?: number;
        },
        params: RouteParams
      ) {
        const id = params.route?.id;
        if (!id) throw new Error('Repo ID required');
        return reposService.createBranch(
          id,
          { ...data, refType: data.refType ?? 'branch' },
          params
        );
      },
    },
    {
      create: { role: ROLES.MEMBER, action: 'create branches' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/repos/:id/branches/:name',
    {
      async remove(_id: unknown, params: RouteParams & { route?: { name?: string } }) {
        const id = params.route?.id;
        const name = params.route?.name;
        if (!id) throw new Error('Repo ID required');
        if (!name) throw new Error('Branch name required');
        return reposService.removeBranch(id, name, params);
      },
    },
    {
      remove: { role: ROLES.MEMBER, action: 'remove branches' },
    },
    requireAuth
  );

  // Long route: `.agor.yml` is read by an executor, so tenant identity is armed
  // without a request-long transaction and the service opens a short unit per
  // database access (see ReposService.importFromAgorYml).
  registerLongAuthenticatedRoute(
    app,
    '/repos/:id/import-agor-yml',
    {
      async create(data: { branch_id: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Repo ID required');
        if (!data?.branch_id) throw new Error('branch_id is required');
        return reposService.importFromAgorYml(id, data, params);
      },
    },
    {
      create: { role: ROLES.ADMIN, action: 'import environment config from .agor.yml' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/repos/:id/export-agor-yml',
    {
      async create(data: { branch_id: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Repo ID required');
        if (!data?.branch_id) throw new Error('branch_id is required');
        return reposService.exportToAgorYml(id, data, params);
      },
    },
    {
      // Admin-only, matching Import and repo.environment edit. Export writes a
      // file to the branch working tree, so even though the content is
      // derivable, the side effect warrants the same permission bar as import.
      create: { role: ROLES.ADMIN, action: 'export .agor.yml' },
    },
    requireAuth
  );

  // ============================================================================
  // User API Keys routes
  // ============================================================================

  const userApiKeysService = createUserApiKeysService(userApiKeysRepo);

  registerAuthenticatedRoute(
    app,
    // Literal on purpose: the realtime-publish and tenant-classification source
    // scans read registered paths from this file (USER_API_KEYS_SERVICE_PATH).
    '/api/v1/user/api-keys',
    {
      async find(params: AuthenticatedParams) {
        return userApiKeysService.find(params);
      },
      async create(data: CreateUserApiKeyRequest, params: AuthenticatedParams) {
        return userApiKeysService.create(data, params);
      },
      async patch(id: string, data: { name?: string }, params: AuthenticatedParams) {
        if (!id) throw new BadRequest('API key ID required');
        return userApiKeysService.patch(id, data, params);
      },
      async remove(id: string, params: AuthenticatedParams) {
        if (!id) throw new BadRequest('API key ID required');
        return userApiKeysService.remove(id, params);
      },
    },
    {
      find: { role: ROLES.MEMBER, action: 'list API keys' },
      create: { role: ROLES.MEMBER, action: 'create API keys' },
      patch: { role: ROLES.MEMBER, action: 'update API keys' },
      remove: { role: ROLES.MEMBER, action: 'delete API keys' },
    },
    requireAuth
  );

  // Credential self-check for non-browser clients (`agor login --api-key`).
  // Returns only the caller's own identity and the tenant the request was
  // authenticated in, so a raw key can be validated without exchanging it for
  // refresh-capable browser tokens.
  registerAuthenticatedRoute(
    app,
    '/api/v1/user/me', // USER_IDENTITY_SERVICE_PATH; literal for the source scans
    {
      async find(params: AuthenticatedParams): Promise<CurrentUserIdentity> {
        const user = params.user;
        if (!user) throw new NotAuthenticated('Authentication required');
        const authentication = params.authentication as
          | { strategy?: string; api_key_id?: unknown; api_key_source?: unknown }
          | undefined;
        return {
          user_id: user.user_id as UserID,
          email: user.email,
          name: (user as { name?: string }).name,
          role: normalizeRole(user.role),
          tenant_id: params.tenant?.tenant_id,
          auth_strategy: authentication?.strategy,
          ...(authentication?.strategy === 'api-key' &&
          typeof authentication.api_key_id === 'string'
            ? {
                api_key_id: authentication.api_key_id,
                api_key_source: isUserApiKeySource(authentication.api_key_source)
                  ? authentication.api_key_source
                  : 'manual',
              }
            : {}),
        };
      },
    },
    { find: { role: ROLES.VIEWER, action: 'read own identity' } },
    requireAuth
  );

  // ============================================================================
  // Board comments custom routes (threading + reactions)
  // ============================================================================

  const boardCommentRouteRepository = new BoardCommentsRepository(db);
  const boardCommentBoardRepository = new BoardRepository(db);
  const authorizeBoardCommentRoute = (id: string, params: RouteParams) =>
    authorizeBoardCommentRouteAccess({
      commentId: id,
      params,
      findComment: (commentId) => boardCommentRouteRepository.findById(commentId),
      findVisibleComment: (commentId, userId) =>
        boardCommentRouteRepository.findVisibleById(userId, commentId),
    });
  const boardCommentsService = safeService('board-comments') as unknown as {
    toggleReaction: (
      id: string,
      data: { user_id: string; emoji: string },
      params?: unknown
    ) => Promise<import('@agor/core/types').BoardComment>;
    createReply: (
      parentId: string,
      data: Partial<import('@agor/core/types').BoardComment>,
      params?: unknown
    ) => Promise<import('@agor/core/types').BoardComment>;
    reposition: (
      id: string,
      data: BoardCommentReposition,
      params?: unknown
    ) => Promise<import('@agor/core/types').BoardComment>;
  };

  if (boardCommentsService)
    registerAuthenticatedRoute(
      app,
      '/board-comments/:id/toggle-reaction',
      {
        async create(data: { user_id?: string; emoji?: string }, params: RouteParams) {
          const id = params.route?.id;
          if (!id) throw new Error('Comment ID required');
          const comment = await authorizeBoardCommentRoute(id, params);
          const updated = await boardCommentsService.toggleReaction(
            comment.comment_id,
            boardCommentReactionInput(data, params),
            params
          );
          emitServiceEvent(app, {
            path: 'board-comments',
            event: 'patched',
            data: updated,
            params,
            id: updated.comment_id,
          });
          return updated;
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'react to board comments' },
      },
      requireAuth
    );

  if (boardCommentsService)
    registerAuthenticatedRoute(
      app,
      '/board-comments/:id/reply',
      {
        async create(data: Partial<import('@agor/core/types').BoardComment>, params: RouteParams) {
          const id = params.route?.id;
          if (!id) throw new Error('Comment ID required');
          const parent = await authorizeBoardCommentRoute(id, params);
          const reply = await boardCommentsService.createReply(
            parent.comment_id,
            boardCommentReplyInput(data, params),
            params
          );
          emitServiceEvent(app, {
            path: 'board-comments',
            event: 'created',
            data: reply,
            params,
            id: reply.comment_id,
          });
          return reply;
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'reply to board comments' },
      },
      requireAuth
    );

  if (boardCommentsService)
    registerAuthenticatedRoute(
      app,
      '/board-comments/:id/reposition',
      {
        async create(data: unknown, params: RouteParams) {
          const id = params.route?.id;
          if (!id) throw new Error('Comment ID required');
          const comment = await authorizeBoardCommentRoute(id, params);
          const reposition = publicBoardCommentRepositionInput(data);
          await authorizeBoardCommentReposition({
            comment,
            data: reposition,
            params,
            findBoard: (boardId) => boardCommentBoardRepository.findById(boardId),
            findVisibleBoard: (userId, boardId) =>
              boardCommentBoardRepository.findVisibleById(userId, boardId),
          });
          const updated = await boardCommentsService.reposition(
            comment.comment_id,
            reposition,
            params
          );
          emitServiceEvent(app, {
            path: 'board-comments',
            event: 'patched',
            data: updated,
            params,
            id: updated.comment_id,
          });
          return updated;
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'reposition board comments' },
      },
      requireAuth
    );

  // ============================================================================
  // Branch environment management routes
  // ============================================================================

  const branchesService = app.service('branches') as unknown as BranchesServiceImpl;

  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/start',
    {
      async create(data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        const input = z
          .object({ confirmation_of: z.string().uuid().optional() })
          .strict()
          .parse(data ?? {});
        return branchesService.startEnvironment(
          id as import('@agor/core/types').BranchID,
          params,
          input.confirmation_of
        );
      },
    },
    {
      // Branch `all`/admin control is enforced at the service layer. This
      // route-level gate is just "authenticated" so the service remains
      // the single source of truth across REST, WebSocket, and MCP.
      create: { role: ROLES.VIEWER, action: 'start branch environments' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/stop',
    {
      async create(_data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        return branchesService.stopEnvironment(id as import('@agor/core/types').BranchID, params);
      },
    },
    {
      // Branch `all`/admin control is enforced at the service layer.
      create: { role: ROLES.VIEWER, action: 'stop branch environments' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/restart',
    {
      async create(_data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        return branchesService.restartEnvironment(
          id as import('@agor/core/types').BranchID,
          params
        );
      },
    },
    {
      // Branch `all`/admin control is enforced at the service layer.
      create: { role: ROLES.VIEWER, action: 'restart branch environments' },
    },
    requireAuth
  );

  // Explicit, non-destructive repair for a branch whose filesystem provisioning
  // landed in 'failed', or an active stale archive outcome. Creating is not retryable. Shares
  // the exact same service implementation the MCP tool and UI use, so REST, MCP
  // and UI can never drift. A live 'creating' attempt conflicts, 'ready' no-ops;
  // the transition is an atomic claim. Returns the (possibly-updated) branch row.
  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/retry-provisioning',
    {
      async create(_data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        return reposService.retryBranchProvisioning(id, params);
      },
    },
    {
      // Global-role floor only. The branch-scoped gate that actually matters —
      // effective `all` permission, branch owner, or global admin — is asserted
      // inside `reposService.retryBranchProvisioning`, because the retry writes
      // through the repository CAS and so never passes through the
      // branches-service `patch` hook that normally demands `all`. Enforcing it
      // in the service (not here) is what keeps REST, MCP and the UI on one
      // check.
      //
      // Recovery uses the authorized caller's execution identity and credentials.
      create: { role: ROLES.MEMBER, action: 'retry branch provisioning' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/nuke',
    {
      async create(_data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        return branchesService.nukeEnvironment(id as import('@agor/core/types').BranchID, params);
      },
    },
    {
      // Branch `all`/admin control is enforced at the service layer.
      create: { role: ROLES.VIEWER, action: 'nuke branch environments' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/render-environment',
    {
      async create(data: unknown, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        return branchesService.renderEnvironment(
          id as import('@agor/core/types').BranchID,
          data as { variant?: string } | undefined,
          params
        );
      },
    },
    {
      // Branch `all`/admin control is enforced at the service layer.
      create: { role: ROLES.VIEWER, action: 'render branch environment' },
    },
    requireAuth
  );

  registerLongAuthenticatedRoute(
    app,
    '/branches/:id/health',
    {
      async find(params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Branch ID required');
        return branchesService.checkHealth(id as import('@agor/core/types').BranchID, params);
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.VIEWER, action: 'check branch health' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    BRANCH_WORKSPACE_NOTIFICATION_DISMISS_SERVICE,
    new BranchWorkspaceNotificationService(db),
    { create: { role: ROLES.VIEWER, action: 'dismiss branch workspace notifications' } },
    requireAuth
  );
  app.service(BRANCH_WORKSPACE_NOTIFICATION_DISMISS_SERVICE).hooks({
    after: {
      create: [
        async (context: HookContext) => {
          emitServiceEvent(app, {
            path: 'branches',
            event: 'patched',
            data: context.result,
            params: context.params,
            id: (context.result as import('@agor/core/types').Branch).branch_id,
          });
          return context;
        },
      ],
    },
  });

  app.use('/branches/:id/clean', {
    async create(data: unknown, params: RouteParams) {
      if (
        !params.route?.id ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        Object.keys(data).length
      )
        throw new BadRequest('Cleanup accepts an empty body and branch route ID only');
      return branchesService.clean(
        { branchId: params.route.id as import('@agor/core/types').BranchID },
        params
      );
    },
  });
  app.service('/branches/:id/clean').hooks({
    around: { all: [tenantIdentityAround, tenantWriteAdmissionAround] },
    before: { create: [requireAuth, requireMinimumRole(ROLES.MEMBER, 'clean branches')] },
  });

  // Administrator recovery for a fenced deletion with no containment evidence.
  app.use('/branches/:id/release-deletion', {
    async create(data: unknown, params: RouteParams) {
      if (
        !params.route?.id ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        Object.keys(data).length
      )
        throw new BadRequest('Deletion release accepts an empty body and branch route ID only');
      return branchesService.forceReleaseDeletion(
        params.route.id as import('@agor/core/types').BranchID,
        params
      );
    },
  });
  app.service('/branches/:id/release-deletion').hooks({
    around: { all: [tenantIdentityAround, tenantWriteAdmissionAround] },
    before: {
      create: [requireAuth, requireMinimumRole(ROLES.ADMIN, 'release fenced branch deletions')],
    },
  });

  // Explicit, metadata-only retirement: same tenant/write boundary as cleanup.
  app.use('/branches/:id/retire-teammate', {
    async create(data: unknown, params: RouteParams) {
      if (
        !params.route?.id ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        Object.keys(data).length
      )
        throw new BadRequest('Retirement accepts an empty body and branch route ID only');
      return branchesService.retireTeammate(
        params.route.id as import('@agor/core/types').BranchID,
        params
      );
    },
  });
  app.service('/branches/:id/retire-teammate').hooks({
    around: { all: [tenantIdentityAround, tenantWriteAdmissionAround] },
    before: { create: [requireAuth, requireMinimumRole(ROLES.MEMBER, 'retire teammates')] },
  });

  // Archive/delete branch
  app.use('/branches/:id/archive-or-delete', {
    async create(data: unknown, params: RouteParams) {
      const id = params.route?.id;
      if (!id) throw new Error('Branch ID required');
      if (!isBranchArchiveOrDeleteOptions(data)) {
        throw new BadRequest('Invalid branch archive/delete options');
      }
      const options: BranchArchiveOrDeleteOptions = data;
      return branchesService.archiveOrDelete(
        id as import('@agor/core/types').BranchID,
        options,
        params
      );
    },
  });

  app.service('/branches/:id/archive-or-delete').hooks({
    around: { all: [tenantIdentityAround, tenantWriteAdmissionAround] },
    before: {
      create: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'archive or delete branches'),
        inTenantDatabaseScope((context: HookContext) =>
          authorizeBranchArchiveDelete(context, {
            branchRepository,
            superadminOpts,
          })
        ),
      ],
    },
  });

  // Unarchive branch
  app.use('/branches/:id/unarchive', {
    async create(data: unknown, params: RouteParams) {
      const id = params.route?.id;
      if (!id) throw new Error('Branch ID required');
      const options = data as { boardId?: import('@agor/core/types').BoardID };
      return branchesService.unarchive(id as import('@agor/core/types').BranchID, options, params);
    },
  });

  app.service('/branches/:id/unarchive').hooks({
    around: { all: [tenantIdentityAround, tenantWriteAdmissionAround] },
    before: {
      create: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'unarchive branches'),
        inTenantDatabaseScope(async (context: HookContext) => {
          const id = context.params.route?.id;
          if (!id) throw new Error('Branch ID required');

          const branch = await branchRepository.findById(id);
          if (!branch) {
            throw new Forbidden(`Branch not found: ${id}`);
          }

          await cacheBranchAccess(context.params, branchRepository, branch);

          return context;
        }),
        ensureBranchPermission('all', 'unarchive branches', superadminOpts),
      ],
    },
  });

  // ============================================================================
  // Run-now (canonical): manually trigger a scheduled run for a schedule.
  // ============================================================================
  // Reuses the scheduler's spawn code path so scheduled and manual triggers
  // produce indistinguishable sessions (beyond a triggered_manually marker).
  // Requires branch-level 'all' permission on the schedule's parent branch
  // (same tier as editing the schedule); see §4.4 of the design doc.
  const scheduleRepository = new ScheduleRepository(db);

  app.use('/schedules/:id/run-now', {
    async create(_data: unknown, params: RouteParams) {
      const id = params.route?.id;
      if (!id) throw new BadRequest('Schedule ID required');

      const scheduler = app.get('scheduler') as SchedulerService | undefined;
      if (!scheduler) {
        throw new NotFound('Scheduler service is not enabled on this instance.');
      }

      const triggeredBy = params.user?.user_id;
      if (!triggeredBy) {
        throw new NotAuthenticated('Authentication required to trigger schedule.');
      }

      try {
        const session = await scheduler.executeScheduleNow({
          scheduleId: id as ScheduleID,
          triggeredBy: triggeredBy as UUID,
        });
        return {
          session_id: session.session_id,
          schedule_id: session.schedule_id,
          branch_id: session.branch_id,
          scheduled_run_at: session.scheduled_run_at,
          triggered_manually: true,
        };
      } catch (err) {
        if (err instanceof ScheduleBusyError) {
          throw new Conflict(err.message, { code: err.code });
        }
        if (err instanceof ScheduleNotReadyError) {
          throw new BadRequest(err.message, { code: err.code });
        }
        throw err;
      }
    },
  });

  app.service('/schedules/:id/run-now').hooks({
    around: { all: [tenantIdentityAround] },
    before: {
      create: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'run schedule'),
        // Reuse the canonical hook so caching semantics (params.schedule
        // / params.branch / params.isBranchOwner) match every other
        // schedule-touching path.
        inTenantDatabaseScope(loadScheduleAndBranch(scheduleRepository, branchRepository)),
        ensureScheduleRunsAsCaller(superadminOpts),
        ensureBranchPermission('all', 'run schedule', superadminOpts),
      ],
    },
  });

  // ============================================================================
  // Back-compat shim: POST /branches/:id/execute-schedule-now
  // ============================================================================
  // Pre-#1253 callers fired a single per-branch schedule via this route.
  // Now that a branch can have N schedules, the unambiguous case is "exactly
  // one schedule on this branch" — we forward to that schedule's run-now.
  // Zero or multiple → 400 with a pointer to /schedules/:id/run-now.
  app.use('/branches/:id/execute-schedule-now', {
    async create(_data: unknown, params: RouteParams) {
      const branchId = params.route?.id;
      if (!branchId) throw new BadRequest('Branch ID required');

      const scheduler = app.get('scheduler') as SchedulerService | undefined;
      if (!scheduler) {
        throw new NotFound('Scheduler service is not enabled on this instance.');
      }

      const triggeredBy = params.user?.user_id;
      if (!triggeredBy) {
        throw new NotAuthenticated('Authentication required to trigger schedule.');
      }

      const { branch, branchSchedules } = await runWithTenantDatabaseScope(
        db,
        (params as AuthenticatedParams).tenant?.tenant_id,
        async () => {
          const branch = await branchRepository.findById(branchId);
          if (!branch) throw new NotFound(`Branch not found: ${branchId}`);
          const branchSchedules = await scheduleRepository.findByBranchId(branch.branch_id);
          return { branch, branchSchedules };
        }
      );
      if (branchSchedules.length === 0) {
        throw new BadRequest(
          `Branch "${branch.name}" has no schedules. Create one and call POST /schedules/:id/run-now instead.`,
          { code: 'no_schedules' }
        );
      }
      if (branchSchedules.length > 1) {
        throw new BadRequest(
          `Branch "${branch.name}" has ${branchSchedules.length} schedules. ` +
            `This route is back-compat only for the single-schedule case. ` +
            `Pick one and call POST /schedules/:id/run-now.`,
          { code: 'ambiguous_schedule' }
        );
      }

      try {
        const session = await scheduler.executeScheduleNow({
          scheduleId: branchSchedules[0].schedule_id,
          triggeredBy: triggeredBy as UUID,
        });
        return {
          session_id: session.session_id,
          schedule_id: session.schedule_id,
          branch_id: session.branch_id,
          scheduled_run_at: session.scheduled_run_at,
          triggered_manually: true,
        };
      } catch (err) {
        if (err instanceof ScheduleBusyError) {
          throw new Conflict(err.message, { code: err.code });
        }
        if (err instanceof ScheduleNotReadyError) {
          throw new BadRequest(err.message, { code: err.code });
        }
        throw err;
      }
    },
  });

  app.service('/branches/:id/execute-schedule-now').hooks({
    around: { all: [tenantIdentityAround] },
    before: {
      create: [
        requireAuth,
        requireMinimumRole(ROLES.MEMBER, 'execute scheduled runs'),
        inTenantDatabaseScope(async (context: HookContext) => {
          const id = context.params.route?.id;
          if (!id) throw new BadRequest('Branch ID required');

          const branch = await branchRepository.findById(id);
          if (!branch) {
            throw new NotFound(`Branch not found: ${id}`);
          }

          await cacheBranchAccess(context.params, branchRepository, branch);
          return context;
        }),
        ensureBranchPermission('all', 'execute scheduled runs', superadminOpts),
      ],
    },
  });

  // Branch logs
  registerLongAuthenticatedRoute(
    app,
    '/branches/logs',
    {
      async find(params: Params) {
        const id = params?.query?.branch_id;

        if (!id) {
          throw new Error('branch_id query parameter required');
        }

        return branchesService.getLogs(id as import('@agor/core/types').BranchID, params);
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      // Branch `all`/admin control is enforced at the service layer.
      find: { role: ROLES.VIEWER, action: 'view branch logs' },
    },
    requireAuth
  );

  // ============================================================================
  // Boards custom routes
  // ============================================================================

  if (boardsService) {
    registerAuthenticatedRoute(
      app,
      '/boards/:id/sessions',
      {
        async create(data: { sessionId: string }, params: RouteParams) {
          const id = params.route?.id;
          if (!id) throw new Error('Board ID required');
          if (!data.sessionId) throw new Error('Session ID required');
          return boardsService.addSession(id, data.sessionId, params);
        },
      },
      {
        create: { role: ROLES.MEMBER, action: 'modify board sessions' },
      },
      requireAuth
    );
  }

  // Route-side mutation wrapper for session-scoped runtime configuration.
  // These settings can influence what a session process receives, so only the
  // Session owner or a global admin/superadmin may mutate them.
  const requireSessionScopedConfigOwnerOrAdmin = async (
    sessionId: string,
    // biome-ignore lint/suspicious/noExplicitAny: FeathersJS params type
    params: any
  ): Promise<Session> => {
    const user = params?.user;
    if (!user) {
      throw new NotAuthenticated('Authentication required');
    }
    const session = await sessionsService.get(sessionId, { provider: undefined });
    if (!session) {
      throw new NotFound(`Session not found: ${sessionId}`);
    }
    if (!user._isServiceAccount) checkSessionOwnerOrAdmin(user, session, superadminOpts);
    return session as Session;
  };

  /**
   * A selection must name an existing session-scoped variable owned by this
   * Session's creator. Keeping the check at the route boundary prevents an
   * admin, provider-less caller, or malformed import from wiring arbitrary
   * metadata that a later execution path might reinterpret as a secret grant.
   */
  const assertSelectableSessionEnvVarNames = async (
    session: Session,
    envVarNames: string[]
  ): Promise<void> => {
    const owner = (await usersService.get(session.created_by as UserID, {
      provider: undefined,
    })) as User;
    for (const name of envVarNames) {
      if (!ENV_VAR_CONSTRAINTS.NAME_PATTERN.test(name) || !isEnvVarAllowed(name)) {
        throw new BadRequest(`Invalid session environment variable name: ${name}`);
      }
      if (owner.env_vars?.[name]?.scope !== 'session') {
        throw new BadRequest(
          `Environment variable ${name} is not a session-scoped variable owned by this session creator`
        );
      }
    }
  };

  // Human/API reads retain the owner/admin rule. The sole exception is the
  // executor projection read for the exact signed Task, Session, and actor.
  const authorizeAndLoadSessionForMcpConfig = async (
    sessionId: string,
    // biome-ignore lint/suspicious/noExplicitAny: FeathersJS params type
    params: any,
    options: { allowExecutorProjection?: boolean } = {}
  ): Promise<Session> => {
    const user = params?.user;
    if (!user) throw new NotAuthenticated('Authentication required');
    const session = (await sessionsService.get(sessionId, { provider: undefined })) as
      | Session
      | undefined;
    if (!session) throw new NotFound(`Session not found: ${sessionId}`);
    const executorScope = authenticatedTaskExecutorRuntimeScope(params);
    authorizeMcpSessionConfigAccess({
      user,
      session,
      executorScope,
      operation: options.allowExecutorProjection ? 'projection' : 'mutation',
      allowSuperadmin: superadminOpts.allowSuperadmin,
    });
    if (executorScope) {
      const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
      const executorAuthorized = await authorizeTaskExecutorSessionMcpRead(
        params,
        session,
        async (taskId) => {
          if (!tenantId) throw new NotAuthenticated('Executor MCP read requires tenant identity');
          return runWithTenantDatabaseScope(db, tenantId, (tenantDb) =>
            new TaskRepository(tenantDb).findById(taskId)
          );
        }
      );
      if (!executorAuthorized) {
        throw new Forbidden('Executor task scope is no longer current');
      }
    }
    return session;
  };

  /** Read-only MCP views need only session view access (they carry no credentials). */
  const loadSessionForMcpView = async (sessionId: string, params: RouteParams) => {
    if (!params.user) throw new NotAuthenticated('Authentication required');
    await app.service('sessions').get(sessionId, { ...params, query: {} });
    return (await sessionsService.get(sessionId, { provider: undefined })) as Session;
  };

  const projectMcpServersForExecutor = async (
    servers: MCPServer[],
    session: Session,
    params: RouteParams
  ): Promise<MCPServer[]> => {
    const executorScope = authenticatedTaskExecutorRuntimeScope(params);
    const tenantId =
      (params as RouteParams & { tenant?: { tenant_id?: string } }).tenant?.tenant_id ??
      getCurrentTenantId();
    if (!tenantId) throw new NotAuthenticated('MCP gateway projection requires tenant identity');
    const mode = await getMCPEgressGatewayMode(db);
    if (!executorScope) {
      if (mode === 'compatibility' || mode === 'enforced') {
        throw new Forbidden(
          'MCP credentials are available only through a live task-scoped daemon capability'
        );
      }
      return servers;
    }
    if (mode === 'off') return servers;
    if (mode === 'observe') {
      for (const server of servers) {
        console.info(
          `[MCP Egress] event=direct_client_observed transport=${server.transport} server_id=${server.mcp_server_id}`
        );
      }
      return servers;
    }
    const gatewayBaseUrl =
      config.daemon?.public_url ?? config.daemon?.base_url ?? `http://localhost:${_DAEMON_PORT}`;
    return runWithTenantDatabaseScope(db, tenantId, async (tenantDb) => {
      const task = await new TaskRepository(tenantDb).findById(executorScope.taskId);
      if (
        !task ||
        executorScope.sessionId !== session.session_id ||
        task.session_id !== session.session_id ||
        task.created_by !== params.user?.user_id ||
        !isLiveMcpTaskStatus(task.status)
      ) {
        throw new Forbidden('Executor task scope is no longer current');
      }
      if (await currentMcpReprojectionAuthority(task, session)) {
        throw new Forbidden('Executor MCP authority is no longer current');
      }
      // The native conversation/home belongs to the Session owner, but every
      // credential projection belongs to the actor who created this Task.
      const credentialUserId = task.created_by;
      const resolvedEnv = await resolveMCPEgressEnvironment(tenantDb, credentialUserId, session);
      const projected: MCPServer[] = [];
      for (const server of servers) {
        const eligibility = mcpEgressEligibility(server);
        if (!eligibility.eligible) {
          console.info(
            `[MCP Egress] event=projection_excluded reason=${eligibility.reason} transport=${server.transport} server_id=${server.mcp_server_id}`
          );
          continue;
        }
        let grantIdentity: string | undefined;
        if (server.auth?.type === 'oauth') {
          const tokenUserId =
            (server.auth.oauth_mode ?? 'per_user') === 'shared'
              ? null
              : (credentialUserId as import('@agor/core/types').UserID);
          const grant = await new UserMCPOAuthTokenRepository(tenantDb).getToken(
            tokenUserId,
            server.mcp_server_id
          );
          grantIdentity = mcpOAuthGrantIdentity(grant);
          if (!grantIdentity) {
            console.info(
              `[MCP Egress] event=projection_excluded reason=oauth_reauth_required server_id=${server.mcp_server_id}`
            );
            continue;
          }
        }
        const materialHash = mcpEgressMaterialHash(server, resolvedEnv, jwtSecret);
        const toolPolicyHash = mcpToolPolicyHash(server.tool_permissions, jwtSecret);
        const capability = issueMCPEgressCapability(
          {
            tid: tenantId,
            task_id: task.task_id,
            session_id: session.session_id,
            principal_user_id: task.created_by,
            credential_user_id: credentialUserId,
            mcp_server_id: server.mcp_server_id,
            config_version: server.config_version ?? 1,
            material_hash: materialHash,
            tool_policy_hash: toolPolicyHash,
            authority_fingerprint: mcpAuthorityFingerprint(
              {
                serverId: server.mcp_server_id,
                rolloutMode: mode,
                configVersion: server.config_version ?? 1,
                materialHash,
                toolPolicyHash,
                grantIdentity,
              },
              jwtSecret
            ),
            grant_identity: grantIdentity,
            rollout_mode: mode,
            recovery_generation:
              task.metadata?.mcp_recovery?.generation ??
              task.metadata?.mcp_recovery_generation ??
              0,
            ...(task.metadata?.mcp_recovery?.request_id
              ? { recovery_request_id: task.metadata.mcp_recovery.request_id }
              : {}),
            jti: randomUUID(),
          },
          jwtSecret
        );
        projected.push(
          projectMCPServerForExecutor(
            server,
            new URL(
              `/mcp-egress/${encodeURIComponent(server.mcp_server_id)}`,
              gatewayBaseUrl
            ).toString(),
            capability
          )
        );
      }
      return projected;
    });
  };

  // Relationship mutation is authoritative in its existing transaction. New
  // calls re-check attachment state in PostgreSQL/SQLite. Local cancellation is
  // an availability accelerator only; already-admitted calls may complete.
  const coordinateSessionMcpRevocation = async <T>(
    _sessionId: string,
    serverIds: string[],
    params: RouteParams,
    mutate: () => Promise<T>
  ): Promise<T> => {
    const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
    return coordinateSessionMCPRevocation({
      db,
      gateway: mcpEgressGateway,
      tenantId,
      sessionId: _sessionId,
      serverIds,
      mutate,
    });
  };

  const isLiveMcpTaskStatus = (status: TaskStatus): boolean =>
    status === TaskStatus.RUNNING ||
    status === TaskStatus.AWAITING_PERMISSION ||
    status === TaskStatus.AWAITING_INPUT;

  const currentMcpReprojectionAuthority = async (
    task: Task,
    session: Session
  ): Promise<'principal_revoked' | 'branch_revoked' | null> => {
    const users = new UsersRepository(db);
    const principal = await users.findById(task.created_by);
    if (!principal || !hasMinimumRole(principal.role, ROLES.MEMBER)) {
      return 'principal_revoked';
    }
    const branch = await branchRepository.findById(session.branch_id);
    if (!branch) return 'branch_revoked';
    return (
      await resolveSessionPromptAccess({
        branchRepository,
        branch,
        session,
        userId: task.created_by as UserID,
      })
    ).allowed
      ? null
      : 'branch_revoked';
  };

  const MCP_RUNTIME_HINT_PAGE_SIZE = 100;
  const MCP_REFRESH_REQUEST_TIMEOUT_MS = 30_000;

  const visitActiveMcpTasks = async (
    code: string,
    visitor: (task: Task) => Promise<void>,
    filters: {
      sessionId?: SessionID;
      attachedServerId?: MCPServerID;
      authorityUserId?: UserID;
      credentialUserId?: UserID;
    } = {},
    tenantId = getCurrentTenantId()
  ): Promise<void> => {
    if (!tenantId) {
      console.warn(`[MCP Runtime] event=fanout_skipped code=${code} reason=missing_tenant`);
      return;
    }
    let beforeTaskId: TaskID | undefined;
    let visited = 0;
    while (visited < MCP_RUNTIME_HINT_TASK_BUDGET) {
      // Do not retain a PG tenant transaction (or any task row locks acquired
      // by visitors) across the bounded 500-task fanout. Each page read and
      // each task write is one independent, short tenant unit of work.
      const page = await withFreshTenantWrite(db, tenantId, () =>
        new TaskRepository(db).findActiveMCPRefreshPage({
          beforeTaskId,
          ...filters,
          limit: Math.min(MCP_RUNTIME_HINT_PAGE_SIZE, MCP_RUNTIME_HINT_TASK_BUDGET - visited),
        })
      ).catch(() => null);
      if (!page) {
        console.warn(
          `[MCP Runtime] event=fanout_page_failed code=${code} continuation_task_id=${beforeTaskId ? shortId(beforeTaskId) : 'start'}`
        );
        return;
      }
      for (const task of page.tasks) {
        try {
          await withFreshTenantWrite(db, tenantId, () => visitor(task));
        } catch {
          console.warn(
            `[MCP Runtime] event=fanout_task_failed task_id=${shortId(task.task_id)} code=${code}`
          );
        }
      }
      visited += page.tasks.length;
      if (!page.nextTaskId) return;
      beforeTaskId = page.nextTaskId;
    }
    console.warn(
      `[MCP Runtime] event=fanout_truncated code=${code} limit=${MCP_RUNTIME_HINT_TASK_BUDGET} continuation_task_id=${beforeTaskId ? shortId(beforeTaskId) : 'none'}`
    );
  };

  const signalTaskMcpAuthorityChange = async (
    task: Task,
    session: Session,
    params: RouteParams,
    code: 'stale_capability' | 'server_detached' | 'tool_permission_changed',
    serverId?: string
  ): Promise<void> => {
    const provider = mcpRuntimeProviderCapability(session.agentic_tool);
    const requestId = randomUUID();
    const updated = await new TaskRepository(db).recordMCPRecovery(
      task.task_id,
      (current, lockedTask) => {
        if (!isLiveMcpTaskStatus(lockedTask.status)) return null;
        const observedAt = new Date();
        return {
          generation: (current?.generation ?? 0) + 1,
          code,
          status: provider.transport_reload ? 'refresh_requested' : 'action_required',
          task_id: lockedTask.task_id,
          session_id: lockedTask.session_id,
          ...(serverId ? { mcp_server_id: serverId as MCPServerID } : {}),
          provider,
          action: provider.transport_reload ? 'reconnect_mcp' : 'retry_next_turn',
          message: provider.transport_reload
            ? 'MCP configuration changed. Rebuilding only this task’s MCP transport with current authority.'
            : 'MCP configuration changed. This provider can apply it only on the next turn; the conversation handle is preserved.',
          observed_at: observedAt.toISOString(),
          ...(provider.transport_reload
            ? {
                request_id: requestId,
                refresh_deadline_at: new Date(
                  observedAt.getTime() + MCP_REFRESH_REQUEST_TIMEOUT_MS
                ).toISOString(),
              }
            : {}),
          provider_dispatch: 'not_started',
        };
      }
    );
    const recovery = updated.metadata?.mcp_recovery;
    if (!isLiveMcpTaskStatus(updated.status) || !recovery || recovery.code !== code) return;
    emitServiceEvent(app, {
      path: 'tasks',
      event: 'patched',
      data: updated,
      id: updated.task_id,
      params,
    });
    if (provider.transport_reload) {
      if (recovery.request_id !== requestId) return;
      emitServiceEvent(app, {
        path: 'tasks',
        event: 'mcp_refresh_requested',
        data: {
          task_id: task.task_id,
          session_id: task.session_id,
          request_id: requestId,
          generation: recovery.generation,
          reason: 'authority_changed',
        },
        id: task.task_id,
        params,
      });
    }
  };

  const degradeTaskMcpRecoveryForDirectMode = async (
    task: Task,
    session: Session,
    params: RouteParams
  ): Promise<MCPRuntimeRecovery | undefined> => {
    const { task: updated, changed } = await degradeMcpRuntimeRecoveryForDirectMode(
      db,
      task.task_id,
      mcpRuntimeProviderCapability(session.agentic_tool)
    );
    const recovery = updated.metadata?.mcp_recovery;
    if (!changed) return recovery;
    emitServiceEvent(app, {
      path: 'tasks',
      event: 'patched',
      data: updated,
      id: updated.task_id,
      params,
    });
    return recovery;
  };

  const degradeActiveMcpRecoveryForDirectMode = async (params: RouteParams): Promise<void> => {
    const sessions = new Map<string, Session | null>();
    await visitActiveMcpTasks('rollout_direct_mode', async (task) => {
      const recovery = task.metadata?.mcp_recovery;
      if (recovery?.status !== 'refresh_requested' && recovery?.action !== 'reconnect_mcp') return;
      if (!sessions.has(task.session_id)) {
        sessions.set(task.session_id, await sessionsRepository.findById(task.session_id));
      }
      const session = sessions.get(task.session_id);
      if (session) await degradeTaskMcpRecoveryForDirectMode(task, session, params);
    });
  };

  /** Targeted availability hint; gateway admission remains authoritative. */
  const signalSessionMcpAuthorityChange = async (
    sessionId: string,
    params: RouteParams,
    code: 'stale_capability' | 'server_detached',
    serverId?: string
  ): Promise<void> => {
    const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
    if (!tenantId) return;
    if (!(await withFreshTenantWrite(db, tenantId, () => isMcpRuntimeRecoveryEnabled(db)))) return;
    const session = await withFreshTenantWrite(db, tenantId, () =>
      sessionsRepository.findById(sessionId).catch(() => null)
    );
    if (!session) {
      console.warn(
        `[MCP Runtime] event=fanout_session_unavailable code=${code} session_id=${shortId(sessionId)}`
      );
      return;
    }
    await visitActiveMcpTasks(
      code,
      (task) => signalTaskMcpAuthorityChange(task, session, params, code, serverId),
      { sessionId: session.session_id },
      tenantId
    );
  };

  // Hooks are installed before routes, so expose a late-bound, tenant-scoped
  // callback for authoritative server/auth/tool-policy writes. It targets only
  // Sessions that currently reference the server (or can use a global one).
  (
    app as unknown as {
      signalMcpServerAuthorityChange?: (
        serverId: string,
        params: RouteParams,
        affectedCredentialUserId?: string,
        exactTasks?: Task[],
        code?: 'stale_capability' | 'tool_permission_changed'
      ) => Promise<void>;
    }
  ).signalMcpServerAuthorityChange = async (
    serverId,
    params,
    affectedCredentialUserId,
    exactTasks,
    recoveryCode = 'stale_capability'
  ) => {
    const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
    if (!tenantId) return;
    if (!(await withFreshTenantWrite(db, tenantId, () => isMcpRuntimeRecoveryEnabled(db)))) return;
    const server = await withFreshTenantWrite(db, tenantId, () =>
      new MCPServerRepository(db).findById(serverId).catch(() => null)
    );
    const sessions = new Map<string, Session | null>();
    const attached = new Map<string, boolean>();
    if (exactTasks) {
      const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
      if (!tenantId) {
        console.warn(
          '[MCP Runtime] event=fanout_skipped code=server_authority_changed reason=missing_tenant'
        );
        return;
      }
      for (const task of exactTasks) {
        try {
          await withFreshTenantWrite(db, tenantId, async () => {
            if (!sessions.has(task.session_id)) {
              sessions.set(task.session_id, await sessionsRepository.findById(task.session_id));
            }
            const session = sessions.get(task.session_id);
            if (session) {
              await signalTaskMcpAuthorityChange(task, session, params, recoveryCode, serverId);
            }
          });
        } catch {
          console.warn(
            `[MCP Runtime] event=fanout_task_failed task_id=${shortId(task.task_id)} code=server_authority_changed`
          );
        }
      }
      return;
    }
    await visitActiveMcpTasks(
      'server_authority_changed',
      async (task) => {
        if (!sessions.has(task.session_id)) {
          sessions.set(task.session_id, await sessionsRepository.findById(task.session_id));
        }
        const session = sessions.get(task.session_id);
        if (!session) return;
        if (affectedCredentialUserId && task.created_by !== affectedCredentialUserId) return;
        if (!attached.has(task.session_id)) {
          attached.set(
            task.session_id,
            await sessionMCPServersService
              .listServers(task.session_id, false, { ...params, provider: undefined })
              .then((refs) => refs.some((item) => item.mcp_server_id === serverId))
          );
        }
        const global = Boolean(
          server?.scope === 'global' && isMCPServerUsableBy(server, task.created_by)
        );
        if (attached.get(task.session_id) || global) {
          await signalTaskMcpAuthorityChange(task, session, params, recoveryCode, serverId);
        }
      },
      server?.scope === 'global'
        ? (affectedCredentialUserId ?? server.owner_user_id)
          ? { credentialUserId: (affectedCredentialUserId ?? server.owner_user_id) as UserID }
          : {}
        : { attachedServerId: serverId as MCPServerID },
      tenantId
    );
  };
  (
    app as unknown as {
      signalMcpPrincipalAuthorityChange?: (userId: string, params: RouteParams) => Promise<void>;
    }
  ).signalMcpPrincipalAuthorityChange = async (userId, params) => {
    const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
    if (!tenantId) return;
    if (!(await withFreshTenantWrite(db, tenantId, () => isMcpRuntimeRecoveryEnabled(db)))) return;
    const sessions = new Map<string, Session | null>();
    await visitActiveMcpTasks(
      'principal_authority_changed',
      async (task) => {
        if (task.created_by !== userId) return;
        if (!sessions.has(task.session_id)) {
          sessions.set(task.session_id, await sessionsRepository.findById(task.session_id));
        }
        const session = sessions.get(task.session_id);
        if (session) await signalTaskMcpAuthorityChange(task, session, params, 'stale_capability');
      },
      { authorityUserId: userId as UserID },
      tenantId
    );
  };

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/mcp-servers',
    {
      async find(params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        // `effective`: the session MCP pill / `attached_mcp_servers` view, every
        // entry with its state, for the caller. Reading it needs only session
        // view access; it never carries credentials.
        const effectiveView =
          params.query?.effective === 'true' || params.query?.effective === true;
        const session =
          effectiveView && !authenticatedTaskExecutorRuntimeScope(params)
            ? await loadSessionForMcpView(id, params)
            : await authorizeAndLoadSessionForMcpConfig(id, params, {
                allowExecutorProjection: true,
              });
        if (params.query?.available === true || params.query?.available === 'true') {
          // Configuration choices are not administrative inventory. Even admins
          // may attach private rows only to their owner's sessions, and a shared
          // session must not offer credentials belonging to a different caller.
          await authorizeAndLoadSessionForMcpConfig(id, params);
          const candidates = await sessionMCPServersService.listAvailableServers(
            session,
            params.user?.user_id as UserID | undefined
          );
          return candidates.map(redactMCPServerSecrets);
        }
        const enabledOnly =
          params.query?.enabledOnly === 'true' || params.query?.enabledOnly === true;
        const includeGlobal =
          params.query?.includeGlobal === 'true' || params.query?.includeGlobal === true;
        const includeMetadata =
          params.query?.includeMetadata === 'true' || params.query?.includeMetadata === true;
        const mcpService = app.service('mcp-servers');
        const queryForUserId =
          typeof params.query?.forUserId === 'string' ? params.query.forUserId : undefined;
        const routeUser = params.user as
          | (NonNullable<RouteParams['user']> & { _isServiceAccount?: boolean })
          | undefined;
        const userId = resolveForUserIdWithGate({
          queryForUserId,
          isServiceAccount: routeUser?._isServiceAccount,
          callerUserId: params.user?.user_id,
        });
        // Personal session sharing preserves the Session owner/home but runs
        // each prompt with the Task creator's Agor credentials. A private MCP
        // server owned by the Session owner must therefore disappear when a
        // different prompt actor executes the turn.
        const credentialUserId = userId ?? session.created_by;
        const rawLookupParams = {
          ...params,
          provider: undefined,
          query: {
            ...(userId ? { forUserId: userId } : {}),
          },
        };
        if (includeMetadata) {
          const linksResult = await app.service('session-mcp-servers').find({
            ...params,
            provider: undefined,
            query: {
              session_id: id,
              ...(enabledOnly ? { enabled: true } : {}),
              $limit: 1000,
            },
          });
          const links = (Array.isArray(linksResult) ? linksResult : linksResult.data) as Array<
            SessionMCPServer & { added_at: Date | string | number }
          >;
          const withMetadata = await Promise.all(
            links.map(async (link) => {
              try {
                const server = await mcpService.get(link.mcp_server_id, rawLookupParams);
                return {
                  server,
                  added_at: new Date(link.added_at).getTime(),
                  enabled: Boolean(link.enabled),
                };
              } catch (_error) {
                return null;
              }
            })
          );
          const entries = withMetadata
            .filter(
              (entry): entry is Exclude<(typeof withMetadata)[number], null> => entry !== null
            )
            .filter((entry) => isMCPServerUsableBy(entry.server, credentialUserId));
          if (
            !(params as RouteParams & { _forceMcpRuntimeRedaction?: boolean })
              ._forceMcpRuntimeRedaction &&
            shouldExposeMCPServerSecrets(params, {
              allowSessionToken: true,
              sessionId: id,
            })
          ) {
            // Project the full set once: mode/task/environment authority is
            // shared by this response, and omitted servers must not leave
            // protocol-incomplete `{ server: undefined }` list entries.
            const projectedServers = await projectMcpServersForExecutor(
              entries.map((entry) => entry.server),
              session,
              params
            );
            const projectedById = new Map(
              projectedServers.map((server) => [server.mcp_server_id, server])
            );
            return entries.flatMap((entry) => {
              const server = projectedById.get(entry.server.mcp_server_id);
              return server ? [{ ...entry, server }] : [];
            });
          }
          return entries.map((entry) => ({
            ...entry,
            server: redactMCPServerSecrets(entry.server),
          }));
        }
        const exposeSecrets =
          !(params as RouteParams & { _forceMcpRuntimeRedaction?: boolean })
            ._forceMcpRuntimeRedaction &&
          shouldExposeMCPServerSecrets(params, {
            allowSessionToken: true,
            sessionId: id,
          });
        if (includeGlobal || effectiveView) {
          const entries = await resolveSessionMcpViewForSession(db, session, credentialUserId);
          if (effectiveView) {
            return {
              selection_explicit: session.mcp_selection_explicit === true,
              entries: entries.map((entry) => ({
                mcp_server_id: entry.server.mcp_server_id,
                source: entry.source,
                state: entry.state,
                server: redactMCPServerSecrets(entry.server),
              })),
            };
          }
          const servers = activeSessionMcpServers(entries);
          return exposeSecrets
            ? projectMcpServersForExecutor(servers, session, params)
            : servers.map(redactMCPServerSecrets);
        }
        const sessionServerRefs = await sessionMCPServersService.listServers(
          id as import('@agor/core/types').SessionID,
          enabledOnly,
          params
        );
        const sessionServers = await Promise.all(
          sessionServerRefs.map(async (server) => {
            try {
              return await mcpService.get(server.mcp_server_id, rawLookupParams);
            } catch (_error) {
              return server;
            }
          })
        );
        const servers = sessionServers.filter((server) =>
          isMCPServerUsableBy(server, credentialUserId)
        );
        return exposeSecrets
          ? projectMcpServersForExecutor(servers, session, params)
          : servers.map(redactMCPServerSecrets);
      },
      async create(data: { mcpServerId: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!data.mcpServerId) throw new Error('MCP Server ID required');
        await authorizeAndLoadSessionForMcpConfig(id, params);

        try {
          await sessionMCPServersService.addServer(
            id as import('@agor/core/types').SessionID,
            data.mcpServerId as import('@agor/core/types').MCPServerID,
            params
          );
        } catch (error) {
          if (isMCPServerNotUsableError(error)) {
            throw new Forbidden('That MCP server is private to another user');
          }
          throw error;
        }

        const relationship = {
          session_id: id,
          mcp_server_id: data.mcpServerId,
          enabled: true,
          added_at: new Date(),
        };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: 'created',
          data: relationship,
          params,
        });

        scheduleMcpRuntimeHint(
          db,
          (params as AuthenticatedParams).tenant?.tenant_id,
          'session_server_attached',
          () => signalSessionMcpAuthorityChange(id, params, 'stale_capability', data.mcpServerId)
        );

        return relationship;
      },
      async update(_id: string | null, data: { mcpServerIds?: unknown }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!Array.isArray(data?.mcpServerIds)) {
          throw new BadRequest('mcpServerIds (array) required');
        }
        if (
          !data.mcpServerIds.every((serverId): serverId is string => typeof serverId === 'string')
        ) {
          throw new BadRequest('mcpServerIds must contain strings');
        }

        await authorizeAndLoadSessionForMcpConfig(id, params);
        const serverIds = [...new Set(data.mcpServerIds)] as Array<
          import('@agor/core/types').MCPServerID
        >;
        const existing = await sessionMCPServersService.listServers(
          id as import('@agor/core/types').SessionID,
          false,
          params
        );
        const removedServerIds = existing
          .map((item) => item.mcp_server_id)
          .filter((serverId) => !serverIds.includes(serverId));
        try {
          await coordinateSessionMcpRevocation(id, removedServerIds, params, () =>
            sessionMCPServersService.setServers(
              id as import('@agor/core/types').SessionID,
              serverIds,
              params
            )
          );
        } catch (error) {
          if (isMCPServerNotUsableError(error)) {
            throw new Forbidden('That MCP server is private to another user');
          }
          throw error;
        }

        const replacement = {
          session_id: id,
          mcp_server_ids: serverIds,
        };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: 'patched',
          data: replacement,
          params,
        });
        scheduleMcpRuntimeHint(
          db,
          (params as AuthenticatedParams).tenant?.tenant_id,
          'session_servers_replaced',
          () => signalSessionMcpAuthorityChange(id, params, 'stale_capability')
        );
        return replacement;
      },
      async remove(mcpId: string, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!mcpId) throw new Error('MCP Server ID required');
        await authorizeAndLoadSessionForMcpConfig(id, params);

        await coordinateSessionMcpRevocation(id, [mcpId], params, () =>
          sessionMCPServersService.removeServer(
            id as import('@agor/core/types').SessionID,
            mcpId as import('@agor/core/types').MCPServerID,
            params
          )
        );

        const relationship = {
          session_id: id,
          mcp_server_id: mcpId,
        };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: 'removed',
          data: relationship,
          params,
        });

        scheduleMcpRuntimeHint(
          db,
          (params as AuthenticatedParams).tenant?.tenant_id,
          'session_server_detached',
          () => signalSessionMcpAuthorityChange(id, params, 'server_detached', mcpId)
        );

        return relationship;
      },
      async patch(mcpId: string, data: { enabled: boolean }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new Error('Session ID required');
        if (!mcpId) throw new Error('MCP Server ID required');
        if (typeof data.enabled !== 'boolean') throw new Error('enabled field required');
        await authorizeAndLoadSessionForMcpConfig(id, params);
        // Upserts the link, so a global server can be switched off for just
        // this session (a disabled link is the opt-out).
        const toggle = async () => {
          try {
            return await sessionMCPServersService.setServerEnabled(
              id as import('@agor/core/types').SessionID,
              mcpId as import('@agor/core/types').MCPServerID,
              data.enabled,
              params
            );
          } catch (error) {
            if (isMCPServerNotUsableError(error)) {
              throw new Forbidden('That MCP server is private to another user');
            }
            throw error;
          }
        };
        await (data.enabled
          ? toggle()
          : coordinateSessionMcpRevocation(id, [mcpId], params, toggle));
        // Link events describe enabled links, which is what clients hold.
        const relationship = { session_id: id, mcp_server_id: mcpId, enabled: data.enabled };
        emitServiceEvent(app, {
          path: 'session-mcp-servers',
          event: data.enabled ? 'created' : 'removed',
          data: relationship,
          params,
        });
        scheduleMcpRuntimeHint(
          db,
          (params as AuthenticatedParams).tenant?.tenant_id,
          'session_server_toggled',
          () =>
            signalSessionMcpAuthorityChange(
              id,
              params,
              data.enabled ? 'stale_capability' : 'server_detached',
              mcpId
            )
        );
        return relationship;
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view session MCP servers' },
      create: { role: ROLES.MEMBER, action: 'modify session MCP servers' },
      update: { role: ROLES.MEMBER, action: 'replace session MCP servers' },
      remove: { role: ROLES.MEMBER, action: 'modify session MCP servers' },
      patch: { role: ROLES.MEMBER, action: 'modify session MCP servers' },
    },
    requireAuth
  );

  // Availability protection is deliberately local, but capacity is partitioned
  // by tenant so one tenant cannot evict or exhaust another tenant's bucket.
  const mcpRefreshAttempts: MCPRefreshAttemptState = new Map();

  /** Executor-only reprojection. Browser callers can request a hint, never capabilities. */
  registerAuthenticatedRoute(
    app,
    '/tasks/:id/mcp-reprojection',
    {
      async create(data: MCPRuntimeRefreshRequest, params: RouteParams) {
        const id = params.route?.id;
        const scope = authenticatedTaskExecutorRuntimeScope(params);
        if (!id || !scope || scope.taskId !== id) {
          throw new Forbidden('A token scoped to this active executor Task is required');
        }
        if (
          !data ||
          typeof data.request_id !== 'string' ||
          !data.request_id ||
          data.request_id.length > 128 ||
          !Number.isSafeInteger(data.expected_generation) ||
          data.expected_generation < 0
        ) {
          throw new BadRequest('A bounded request_id and recovery generation are required');
        }
        const task = await new TaskRepository(db).findById(id);
        if (
          !task ||
          task.session_id !== scope.sessionId ||
          task.created_by !== params.user?.user_id ||
          !isLiveMcpTaskStatus(task.status)
        ) {
          throw new Conflict('MCP reprojection requires the exact live Task and principal');
        }
        const tenantId = (params as AuthenticatedParams).tenant?.tenant_id;
        if (!tenantId || !params.user?.user_id) {
          throw new Forbidden('MCP reprojection requires exact tenant and principal identity');
        }
        const authorityKey = `${params.user.user_id}:${id}`;
        const fingerprint = JSON.stringify({
          reason: data.reason,
          expected_generation: data.expected_generation,
        });
        const now = Date.now();
        const durableClaim = task.metadata?.mcp_reprojection_claim;
        const isExactDurableRetry =
          durableClaim?.request_id === data.request_id &&
          durableClaim.recovery_generation === data.expected_generation &&
          durableClaim.fingerprint === fingerprint;
        const limitOutcome = consumeMcpRefreshAttempt(mcpRefreshAttempts, {
          tenantId,
          authorityKey,
          now,
          isExactDurableRetry,
        });
        if (limitOutcome === 'tenant_capacity') {
          throw new Conflict('MCP refresh tenant limiter capacity exceeded');
        }
        if (limitOutcome === 'key_capacity') {
          throw new Conflict('MCP refresh limiter capacity exceeded');
        }
        if (limitOutcome === 'rate_limited') {
          throw new Conflict('MCP refresh rate limit exceeded');
        }

        const session = await authorizeAndLoadSessionForMcpConfig(scope.sessionId, params, {
          allowExecutorProjection: true,
        });
        const revoked = await currentMcpReprojectionAuthority(task, session);
        if (revoked) {
          const updated = await new TaskRepository(db).recordMCPRecovery(
            task.task_id,
            (current, lockedTask) =>
              current?.status === 'refresh_requested' &&
              current.generation === data.expected_generation &&
              current.request_id === data.request_id &&
              lockedTask.session_id === scope.sessionId &&
              lockedTask.created_by === params.user?.user_id &&
              isLiveMcpTaskStatus(lockedTask.status)
                ? {
                    generation: (current?.generation ?? 0) + 1,
                    code: revoked,
                    status: 'action_required',
                    task_id: lockedTask.task_id,
                    session_id: lockedTask.session_id,
                    provider: mcpRuntimeProviderCapability(session.agentic_tool),
                    action: 'contact_admin',
                    message:
                      revoked === 'branch_revoked'
                        ? 'Branch prompt authority changed. Contact an administrator.'
                        : 'Task or credential-owner authority changed. Contact an administrator.',
                    observed_at: new Date().toISOString(),
                    request_id: data.request_id,
                    provider_dispatch: 'not_started',
                  }
                : null
          );
          if (
            !isLiveMcpTaskStatus(updated.status) ||
            updated.metadata?.mcp_recovery?.request_id !== data.request_id ||
            updated.metadata.mcp_recovery.code !== revoked
          ) {
            throw new Conflict('MCP reprojection requires the exact live Task and principal');
          }
          emitServiceEvent(app, {
            path: 'tasks',
            event: 'patched',
            data: updated,
            id: task.task_id,
            params,
          });
          throw new Forbidden('MCP reprojection authority changed; contact an administrator');
        }
        const provider = mcpRuntimeProviderCapability(session.agentic_tool);
        const mode = await getMCPEgressGatewayMode(db);
        if (mode !== 'compatibility' && mode !== 'enforced') {
          await degradeTaskMcpRecoveryForDirectMode(task, session, params);
          throw new Conflict(
            'MCP gateway mediation is not active; current direct configuration applies next turn'
          );
        }

        const claim = await new TaskRepository(db).claimMCPReprojection(task.task_id, {
          sessionId: scope.sessionId as SessionID,
          principalUserId: params.user.user_id,
          requestId: data.request_id,
          expectedGeneration: data.expected_generation,
          fingerprint,
        });
        if (claim.outcome === 'stale') {
          throw new Conflict('MCP recovery state changed; reload before reconnecting');
        }
        // A duplicate exact claim is re-derived for restart/cache-miss safety,
        // but its first bound authority projection is immutable: authority
        // drift below fails closed instead of rebinding this durable identity.

        const mcpRoute = app.service(
          `/sessions/${scope.sessionId}/mcp-servers` as never
        ) as unknown as { find(params: RouteParams): Promise<MCPServer[]> };
        const commonParams: RouteParams = {
          ...params,
          route: { id: scope.sessionId },
          query: { includeGlobal: true, enabledOnly: true },
        };
        const projected = await mcpRoute.find(commonParams);
        const authorityFingerprints = projected.flatMap((server) => {
          const token = server.headers?.['X-Agor-Mcp-Capability'];
          if (!token) return [];
          const authorityFingerprint = verifyMCPEgressCapability(
            token,
            jwtSecret
          ).authority_fingerprint;
          return authorityFingerprint ? [authorityFingerprint] : [];
        });
        const boundClaim = await new TaskRepository(db).bindMCPReprojectionAuthority(task.task_id, {
          sessionId: scope.sessionId as SessionID,
          principalUserId: params.user.user_id,
          requestId: data.request_id,
          expectedGeneration: data.expected_generation,
          fingerprint,
          authorityFingerprints,
        });
        if (boundClaim.outcome !== 'bound') {
          throw new Conflict('MCP recovery authority changed during reprojection');
        }
        const visible = await mcpRoute.find({
          ...commonParams,
          _forceMcpRuntimeRedaction: true,
        } as RouteParams);
        const states = classifyMCPRuntimeProjection(projected, visible, provider);
        const actionable = states.find((state) => state.code !== 'ready');
        if (actionable) {
          const nonReadyStates = states.filter((state) => state.code !== 'ready');
          const action =
            actionable.action === 'reauthenticate'
              ? ('reauthenticate' as const)
              : actionable.action === 'reconnect_next_turn'
                ? ('retry_next_turn' as const)
                : ('review_configuration' as const);
          const recovery = await new TaskRepository(db).recordMCPRecovery(
            task.task_id,
            (current, lockedTask) => {
              if (
                !isLiveMcpTaskStatus(lockedTask.status) ||
                current?.status !== 'refresh_requested' ||
                current.generation !== data.expected_generation ||
                current.request_id !== data.request_id
              ) {
                return null;
              }
              return {
                generation: current.generation,
                code:
                  actionable.code === 'oauth_reauth_required'
                    ? 'oauth_reauth_required'
                    : 'stale_capability',
                status: 'action_required',
                task_id: lockedTask.task_id,
                session_id: lockedTask.session_id,
                mcp_server_id: actionable.mcp_server_id,
                mcp_server_name: actionable.name,
                server_states: nonReadyStates,
                provider,
                action,
                message: actionable.message,
                observed_at: new Date().toISOString(),
                request_id: data.request_id,
                provider_dispatch: 'not_started',
              };
            }
          );
          if (
            !isLiveMcpTaskStatus(recovery.status) ||
            recovery.metadata?.mcp_recovery?.request_id !== data.request_id ||
            recovery.metadata.mcp_recovery.generation !== data.expected_generation
          ) {
            throw new Conflict('MCP reprojection requires the exact live Task and principal');
          }
          emitServiceEvent(app, {
            path: 'tasks',
            event: 'patched',
            data: recovery,
            id: task.task_id,
            params,
          });
        } else if (claim.task.metadata?.mcp_recovery?.code === 'tool_permission_changed') {
          // Claude's current SDK can replace MCP transports, but it cannot
          // replace the query's immutable disallowedTools option. Gateway
          // admission enforces the new policy immediately; tool visibility is
          // therefore reported truthfully as next-turn instead of cleared as a
          // complete current-turn refresh.
          const permissionRecovery = await new TaskRepository(db).recordMCPRecovery(
            task.task_id,
            (current, lockedTask) =>
              current?.status === 'refresh_requested' &&
              current.generation === data.expected_generation &&
              current.request_id === data.request_id &&
              isLiveMcpTaskStatus(lockedTask.status)
                ? {
                    ...current,
                    status: 'action_required',
                    action: 'retry_next_turn',
                    message:
                      'MCP transport was refreshed and gateway policy is current. Claude tool visibility updates on the next turn because this SDK cannot replace disallowedTools in place.',
                    observed_at: new Date().toISOString(),
                    refresh_deadline_at: undefined,
                  }
                : null
          );
          emitServiceEvent(app, {
            path: 'tasks',
            event: 'patched',
            data: permissionRecovery,
            id: task.task_id,
            params,
          });
        }
        const finalTask = await new TaskRepository(db).findById(task.task_id);
        const finalAuthorityRevoked = finalTask
          ? await currentMcpReprojectionAuthority(finalTask, session)
          : null;
        if (
          !finalTask ||
          finalTask.session_id !== scope.sessionId ||
          finalTask.created_by !== params.user?.user_id ||
          !isLiveMcpTaskStatus(finalTask.status) ||
          finalAuthorityRevoked ||
          finalTask.metadata?.mcp_recovery?.generation !== data.expected_generation ||
          finalTask.metadata.mcp_recovery.request_id !== data.request_id
        ) {
          throw new Conflict('MCP recovery authority changed during reprojection');
        }
        return {
          task_id: task.task_id,
          session_id: session.session_id,
          request_id: data.request_id,
          recovery_generation: data.expected_generation,
          provider,
          servers: projected,
          states,
        } satisfies MCPRuntimeReprojection;
      },
      // biome-ignore lint/suspicious/noExplicitAny: custom route service
    } as any,
    { create: { role: ROLES.MEMBER, action: 'reproject live MCP configuration' } },
    requireAuth
  );

  /** Durable executor-only fence checked immediately before provider transport apply. */
  registerAuthenticatedRoute(
    app,
    '/tasks/:id/mcp-reprojection-validate',
    {
      async create(data: MCPRuntimeRefreshRequest, params: RouteParams) {
        const id = params.route?.id;
        const scope = authenticatedTaskExecutorRuntimeScope(params);
        if (!id || !scope || scope.taskId !== id) {
          throw new Forbidden('A token scoped to this active executor Task is required');
        }
        if (
          !data ||
          typeof data.request_id !== 'string' ||
          !data.request_id ||
          data.request_id.length > 128 ||
          !Number.isSafeInteger(data.expected_generation) ||
          data.expected_generation < 0
        ) {
          throw new BadRequest('A bounded request_id and recovery generation are required');
        }
        const tenantId = (params as AuthenticatedParams).tenant?.tenant_id;
        const principalUserId = params.user?.user_id;
        if (!tenantId || !principalUserId) {
          throw new Forbidden('MCP reprojection requires exact tenant and principal identity');
        }
        const session = await authorizeAndLoadSessionForMcpConfig(scope.sessionId, params, {
          allowExecutorProjection: true,
        });
        const mode = await getMCPEgressGatewayMode(db);
        if (mode !== 'compatibility' && mode !== 'enforced') {
          const task = await new TaskRepository(db).findById(id);
          if (task) await degradeTaskMcpRecoveryForDirectMode(task, session, params);
          throw new Conflict(
            'MCP gateway mediation is not active; current direct configuration applies next turn'
          );
        }
        const fingerprint = JSON.stringify({
          reason: data.reason,
          expected_generation: data.expected_generation,
        });
        const validation = await new TaskRepository(db).validateMCPReprojectionClaim(id, {
          sessionId: scope.sessionId as SessionID,
          principalUserId,
          requestId: data.request_id,
          expectedGeneration: data.expected_generation,
          fingerprint,
        });
        if (validation.outcome !== 'current') {
          throw new Conflict('MCP recovery authority changed before transport apply');
        }
        const revoked = await currentMcpReprojectionAuthority(validation.task, session);
        if (revoked) {
          throw new Forbidden('MCP reprojection authority changed; contact an administrator');
        }
        return { ok: true };
      },
      // biome-ignore lint/suspicious/noExplicitAny: custom route service
    } as any,
    { create: { role: ROLES.MEMBER, action: 'validate live MCP reprojection' } },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/mcp-refresh-result',
    {
      async create(data: MCPRuntimeRefreshResultRequest, params: RouteParams) {
        const id = params.route?.id;
        const scope = authenticatedTaskExecutorRuntimeScope(params);
        if (!id || !scope || scope.taskId !== id) {
          throw new Forbidden('A token scoped to this active executor Task is required');
        }
        if (
          !data ||
          typeof data.request_id !== 'string' ||
          !data.request_id ||
          data.request_id.length > 128 ||
          !Number.isSafeInteger(data.expected_generation) ||
          data.expected_generation < 0 ||
          typeof data.ok !== 'boolean' ||
          (data.failure !== undefined && data.failure !== 'transport_outcome_uncertain') ||
          (data.ok && data.failure !== undefined)
        ) {
          throw new BadRequest(
            'A bounded request_id, recovery generation, and boolean ok are required'
          );
        }
        const repo = new TaskRepository(db);
        const task = await repo.findById(id);
        if (
          !task ||
          task.session_id !== scope.sessionId ||
          task.created_by !== params.user?.user_id ||
          !isLiveMcpTaskStatus(task.status)
        ) {
          throw new Conflict('MCP refresh result requires the exact live Task and principal');
        }
        const settlement = await repo.settleMCPReprojection(id, {
          sessionId: scope.sessionId as SessionID,
          principalUserId: params.user.user_id,
          requestId: data.request_id,
          expectedGeneration: data.expected_generation,
          ok: data.ok,
          failure: data.failure,
        });
        if (settlement.outcome !== 'settled') {
          throw new Conflict('MCP refresh result no longer matches the active reprojection');
        }
        const updated = settlement.task;
        if (!isLiveMcpTaskStatus(updated.status)) {
          throw new Conflict('MCP refresh result requires the exact live Task and principal');
        }
        emitServiceEvent(app, {
          path: 'tasks',
          event: 'patched',
          data: updated,
          id: updated.task_id,
          params,
        });
        return { ok: true };
      },
      // biome-ignore lint/suspicious/noExplicitAny: custom route service
    } as any,
    { create: { role: ROLES.MEMBER, action: 'report live MCP refresh result' } },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/tasks/:id/mcp-reconnect',
    {
      async create(data: { generation?: unknown }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Task ID required');
        await authorizeMcpReconnectRoute({ id, params, tasksService });
        const task = await new TaskRepository(db).findById(id);
        if (!task) throw new NotFound(`Task not found: ${id}`);
        const session = await sessionsRepository.findById(task.session_id);
        if (!session) throw new NotFound(`Session not found: ${task.session_id}`);
        const forViewer = (recovery: MCPRuntimeRecovery) =>
          projectMcpReconnectRecoveryForViewer({ recovery, task, session, params });
        const current = task.metadata?.mcp_recovery;
        if (
          typeof data?.generation !== 'number' ||
          !current ||
          current.generation !== data.generation
        ) {
          throw new Conflict('MCP recovery state changed; reload before reconnecting');
        }
        if (!isLiveMcpTaskStatus(task.status)) {
          throw new Conflict('Only the current live Task can reconnect MCP');
        }
        const mode = await getMCPEgressGatewayMode(db);
        if (mode !== 'compatibility' && mode !== 'enforced') {
          return forViewer(
            (await degradeTaskMcpRecoveryForDirectMode(task, session, params)) ?? {
              ...current,
              action: 'retry_next_turn' as const,
              message:
                'MCP gateway mediation is not active. Current direct-mode MCP configuration applies on the next turn; this conversation is unchanged.',
            }
          );
        }
        const provider = mcpRuntimeProviderCapability(session.agentic_tool);
        if (!provider.transport_reload) {
          return forViewer({
            ...current,
            action: 'retry_next_turn' as const,
            message:
              'This provider cannot rebuild MCP transport during a turn. The next turn will use current MCP authority without changing the conversation handle.',
          });
        }
        const now = new Date();
        const pendingIsCurrent =
          current.status === 'refresh_requested' &&
          current.request_id &&
          current.refresh_deadline_at &&
          new Date(current.refresh_deadline_at).getTime() > now.getTime();
        const requestId = pendingIsCurrent ? current.request_id! : randomUUID();
        const updated = await new TaskRepository(db).recordMCPRecovery(
          task.task_id,
          (lockedCurrent, lockedTask) => {
            if (
              !lockedCurrent ||
              lockedCurrent.generation !== data.generation ||
              !isLiveMcpTaskStatus(lockedTask.status)
            ) {
              return null;
            }
            const lockedPendingIsCurrent =
              lockedCurrent.status === 'refresh_requested' &&
              lockedCurrent.request_id === requestId &&
              lockedCurrent.refresh_deadline_at &&
              new Date(lockedCurrent.refresh_deadline_at).getTime() > Date.now();
            if (lockedPendingIsCurrent) {
              return lockedCurrent;
            }
            return {
              ...lockedCurrent,
              generation: lockedCurrent.generation + 1,
              status: 'refresh_requested',
              action: 'reconnect_mcp',
              request_id: requestId,
              observed_at: now.toISOString(),
              refresh_deadline_at: new Date(
                now.getTime() + MCP_REFRESH_REQUEST_TIMEOUT_MS
              ).toISOString(),
            };
          }
        );
        const recovery = updated.metadata?.mcp_recovery;
        if (
          !isLiveMcpTaskStatus(updated.status) ||
          !recovery ||
          recovery.request_id !== requestId
        ) {
          throw new Conflict('MCP recovery state changed; reload before reconnecting');
        }
        emitServiceEvent(app, {
          path: 'tasks',
          event: 'patched',
          data: updated,
          id: task.task_id,
          params,
        });
        emitServiceEvent(app, {
          path: 'tasks',
          event: 'mcp_refresh_requested',
          data: {
            task_id: task.task_id,
            session_id: task.session_id,
            request_id: requestId,
            generation: recovery.generation,
            reason: 'user_reconnect',
          },
          id: task.task_id,
          params,
        });
        return forViewer(recovery);
      },
      // biome-ignore lint/suspicious/noExplicitAny: custom route service
    } as any,
    { create: { role: ROLES.MEMBER, action: 'request live MCP reconnect' } },
    requireAuth
  );

  // ============================================================================
  // MCP member policy
  //
  // Routes:
  //   GET   /mcp-member-policy   — the policy in force for the caller
  //   PATCH /mcp-member-policy   — set the tenant-wide value (admin)
  // ============================================================================

  registerAuthenticatedRoute(
    app,
    '/mcp-member-policy',
    {
      async find(params: RouteParams): Promise<MCPMemberPolicySetting> {
        const policy = await resolveMcpMemberPolicy(db, params.user?.user_id, getCurrentTenantId());
        // The policy alone does not answer "may I add one?" — the role floor
        // beneath it does too. Answering here keeps a client from rebuilding
        // the rule out of `isAdmin` and a policy value, which is the shape that
        // loses the floor. Advisory: the write path still decides.
        return {
          policy,
          can_configure: canConfigureMcpServers(params.user?.role, policy),
        };
      },
      async patch(
        _id: unknown,
        data: { policy: MCPMemberPolicy },
        params: RouteParams
      ): Promise<MCPMemberPolicySetting> {
        if (!MCP_MEMBER_POLICIES.includes(data?.policy)) {
          throw new BadRequest(`policy must be one of: ${MCP_MEMBER_POLICIES.join(', ')}`);
        }
        await setMcpMemberPolicy(db, data.policy, getCurrentTenantId(), params.user?.user_id);
        // Do not publish the caller-shaped endpoint response: `can_configure`
        // differs by role. An empty tenant-scoped invalidation makes every
        // connected browser refetch its own authoritative answer. The event is
        // queued until the tenant DB unit of work commits by emitServiceEvent.
        emitServiceEvent(app, {
          path: 'mcp-servers',
          event: MCP_MEMBER_POLICY_CHANGED_EVENT,
          data: {},
          params,
          method: 'patch',
        });
        return {
          policy: data.policy,
          can_configure: canConfigureMcpServers(params.user?.role, data.policy),
        };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      // Readable by any authenticated caller, because what it answers is
      // partly about the caller: `can_configure` is their own capability, and
      // the role floor means the interesting answer is the one a below-member
      // caller gets. Gating this at member would leave that answer unreachable
      // by the only people it refuses, who would then be shown a control that
      // fails instead of a reason it is off.
      find: { role: ROLES.VIEWER, action: 'read the MCP member policy' },
      patch: { role: ROLES.ADMIN, action: 'change the MCP member policy' },
    },
    requireAuth
  );

  registerAuthenticatedRoute(
    app,
    '/mcp-egress/status',
    {
      async find(params: RouteParams) {
        const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
        if (!tenantId) throw new NotAuthenticated('MCP gateway status requires tenant identity');
        const mode = await getMCPEgressGatewayMode(db);
        const runtime = mcpEgressGateway.status(tenantId);
        const mediated = mode === 'compatibility' || mode === 'enforced';
        const visibleServerPage = params.user?.user_id
          ? await new MCPServerRepository(db).findAll({
              enabled: true,
              usableByUserId: params.user.user_id,
              limit: 101,
            })
          : [];
        const excludedServersTruncated = visibleServerPage.length > 100;
        const visibleServers = visibleServerPage.slice(0, 100);
        const excludedServers = (
          await Promise.all(
            visibleServers.map(async (server) => {
              const eligibility = mcpEgressEligibility(server);
              if (!eligibility.eligible) {
                return {
                  mcp_server_id: server.mcp_server_id,
                  name: server.display_name ?? server.name,
                  reason: eligibility.reason,
                  recovery:
                    eligibility.reason === 'approval_not_mediated'
                      ? 'Change ask rules to allow or deny. Interactive ask is not mediated in compatibility or enforced mode.'
                      : eligibility.reason === 'template_configuration'
                        ? 'Use only static user.env.KEY references with balanced supported helpers; relative, lookup, and scoped templates are excluded.'
                        : 'Configure bounded Streamable HTTP; stdio, legacy SSE, and WebSocket are unavailable in mediated modes.',
                };
              }
              if (server.auth?.type === 'oauth') {
                const tokenUserId =
                  (server.auth.oauth_mode ?? 'per_user') === 'shared'
                    ? null
                    : (params.user!.user_id as import('@agor/core/types').UserID);
                const grant = await new UserMCPOAuthTokenRepository(db).getToken(
                  tokenUserId,
                  server.mcp_server_id
                );
                if (!mcpOAuthGrantIdentity(grant)) {
                  return {
                    mcp_server_id: server.mcp_server_id,
                    name: server.display_name ?? server.name,
                    reason: 'oauth_reauth_required' as const,
                    recovery: 'Reconnect this MCP server to create a current OAuth grant.',
                  };
                }
              }
              return undefined;
            })
          )
        ).filter((entry) => entry !== undefined);
        return {
          mode,
          supported_transports: mediated ? ['streamable-http-buffered'] : [],
          unsupported_transports: [
            'stdio',
            'legacy-sse-endpoint-handoff',
            'websocket',
            'unbounded-streaming-response',
            'servers-requiring-ask-approval',
          ],
          provider_capabilities: MCP_RUNTIME_PROVIDER_CAPABILITIES,
          in_flight_requests: runtime.activeRequests,
          provider_in_flight_requests: runtime.providerInFlightRequests,
          reserved_requests: runtime.reservedRequests,
          oldest_request_ms: runtime.oldestRequestMs,
          excluded_servers: excludedServers,
          excluded_servers_truncated: excludedServersTruncated,
          // The status read proves this database request succeeded; it is not
          // an independent admission-path availability probe.
          admission_available: null,
          operator: hasMinimumRole(params.user?.role, ROLES.ADMIN),
          guarantee: mediated
            ? 'No request hop is admitted after a committed config, grant, task, attachment, role, or rollout change. Requests admitted before that commit may complete.'
            : 'Direct mode has no gateway admission or revocation guarantee.',
        };
      },
      async patch(
        _id: unknown,
        data: {
          mode?: unknown;
          acknowledge_raw_secret_downgrade?: unknown;
          verified_legacy_executors_fenced?: unknown;
        },
        params: RouteParams
      ) {
        if (!['off', 'observe', 'compatibility', 'enforced'].includes(String(data?.mode))) {
          throw new BadRequest('mode must be off, observe, compatibility, or enforced');
        }
        const nextMode = data.mode as import('@agor/core/types').MCPEgressGatewayMode;
        const currentMode = await getMCPEgressGatewayMode(db);
        if (currentMode === nextMode) return { mode: nextMode };
        const violation = validateMCPEgressRolloutChange({
          currentMode,
          nextMode,
          acknowledgeRawSecretDowngrade: data.acknowledge_raw_secret_downgrade === true,
          verifiedLegacyExecutorsFenced: data.verified_legacy_executors_fenced === true,
        });
        // Emergency rollback remains available even with active calls. It is an
        // explicit restoration of direct credential projection, not revocation.
        if (violation === 'raw_secret_downgrade_acknowledgement_required') {
          throw new BadRequest(
            'acknowledge_raw_secret_downgrade must be true because rollback restores direct credential egress'
          );
        }
        if (violation === 'legacy_executor_fence_attestation_required') {
          throw new BadRequest(
            'verified_legacy_executors_fenced must be true after pre-gateway executors are terminated'
          );
        }
        const tenantId = (params as AuthenticatedParams).tenant?.tenant_id ?? getCurrentTenantId();
        await coordinateMCPEgressRolloutChange({
          gateway: mcpEgressGateway,
          tenantId,
          mutate: async () => {
            await setMCPEgressGatewayMode(db, nextMode, params.user?.user_id);
            console.warn(
              `[SECURITY] event=mcp_egress_rollout_changed tenant_id=${(params as AuthenticatedParams).tenant?.tenant_id ?? '<unknown>'} actor_user_id=${params.user?.user_id ?? '<unknown>'} previous_mode=${currentMode} next_mode=${nextMode} raw_secret_downgrade_acknowledged=${data.acknowledge_raw_secret_downgrade === true}`
            );
          },
        });
        if (
          (currentMode === 'compatibility' || currentMode === 'enforced') &&
          (nextMode === 'off' || nextMode === 'observe')
        ) {
          scheduleMcpRuntimeHint(db, tenantId, 'rollout_direct_mode', () =>
            degradeActiveMcpRecoveryForDirectMode(params)
          );
        }
        return { mode: nextMode };
      },
      // biome-ignore lint/suspicious/noExplicitAny: custom Feathers route method shape
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view MCP gateway status' },
      patch: { role: ROLES.ADMIN, action: 'configure MCP gateway rollout' },
    },
    requireAuth
  );

  /**
   * The Slack MCP connect card's kill switch, as something an operator can
   * actually reach.
   *
   * It was a setting with a setter and no caller: `setMCPSlackConnectCardEnabled`
   * is plumbing, and "write an app variable by hand" is not an incident
   * procedure. This is the narrow control surface that makes the switch
   * operable — read it, change it, and read back what took effect, for the
   * caller's tenant and no other.
   *
   * Narrow on purpose:
   *
   *  - Admin for BOTH methods. Unlike `/mcp-egress/status`, nothing here is a
   *    statement about the caller's own capabilities, so there is no answer a
   *    non-admin needs. A member who cannot see the switch is not shown a
   *    control that fails.
   *  - One tenant per call, because the setting is one app variable per tenant
   *    and a deployment-wide incident is one write per tenant — exactly as
   *    `mcp_egress_gateway.mode` is. The response names the tenant it acted on
   *    so an operator working through several can prove which.
   *  - No third state. `enabled` is a boolean; an unreadable or mistyped value
   *    leaves the card ON (`isMCPSlackConnectCardEnabled`), deliberately, and
   *    this route never writes one.
   *
   * The operator runbook — including what happens to work stranded while it
   * is off — is in the MCP Administration guide (`mcp-administration.mdx`).
   */
  registerAuthenticatedRoute(
    app,
    '/mcp-slack-connect/card',
    createMCPSlackConnectCardControl(db),
    {
      find: { role: ROLES.ADMIN, action: 'read the Slack MCP connect card switch' },
      patch: { role: ROLES.ADMIN, action: 'change the Slack MCP connect card switch' },
    },
    requireAuth
  );

  // ============================================================================
  // MCP marketplace connect
  // ============================================================================

  // A "long" route: it probes a remote endpoint before writing anything, so it
  // carries tenant identity without holding a transaction open across the
  // network call. Every write it makes goes through a service that opens its
  // own unit of work.
  registerLongAuthenticatedRoute(
    app,
    '/mcp-catalog/connect',
    createRegisteredMCPCatalogConnectService(app, db),
    { create: { role: ROLES.MEMBER, action: 'connect MCP catalog entries' } },
    requireAuth
  );

  // A connect result is an answer to the caller, not tenant news, so it is
  // published to nobody.
  //
  // The daemon's global publisher (`utils/realtime-publish.ts`) has no path
  // allowlist: every service that emits `created` fans out to the whole
  // tenant's authenticated channel unless it says otherwise. That put a
  // `mcp_server` payload on every socket in the tenant, and now
  // that an install can carry an API key in `mcp_server.auth.token`, this is a
  // second route out for it — one the `mcp-servers` redaction hook does not
  // cover, because that hook is registered on `mcp-servers` and this is a
  // different service forwarding the same object.
  //
  // It happens to be redacted today: connect obtains the row from
  // `mcp-servers` with the caller's own params, so the after hook has already
  // replaced the token by the time it lands in this result. That is a property
  // of where the object came from rather than of where it is going, and the
  // next person to change what connect returns has no reason to know a
  // broadcast depends on it.
  //
  // Nothing is lost by silence. `mcp-servers` emits `created`/`patched` for the
  // install through its own redaction hooks, so clients still learn about it
  // from the service that owns the row.
  app.service('mcp-catalog/connect').publish(() => []);

  // Session creation is an explicit next step after a Catalog install. Keep
  // the multi-service orchestration out of a request-wide transaction: each
  // owning service enters its own tenant-scoped unit and runs its normal hooks.
  registerLongAuthenticatedRoute(
    app,
    '/mcp-catalog/start-session',
    createMCPCatalogStartSessionService(app),
    { create: { role: ROLES.MEMBER, action: 'start sessions from MCP Catalog' } },
    requireAuth
  );
  app.service('mcp-catalog/start-session').publish(() => []);

  // ============================================================================
  // Session env selections (v0.5 env-var-access)
  //
  // Routes:
  //   GET    /sessions/:id/env-selections           — list selected env var names
  //   POST   /sessions/:id/env-selections           — add one: { envVarName }
  //   DELETE /sessions/:id/env-selections/:name     — remove one
  //   PATCH  /sessions/:id/env-selections           — replace all: { envVarNames: [] }
  //
  // RBAC: only the session's creator or a global admin/superadmin may mutate.
  // Branch `all` permission does NOT grant access — selections expose the
  // creator's private credentials to the executor process.
  // ============================================================================

  // Validate + normalize an `envVarNames` payload: every entry must be a
  // non-empty string, with leading/trailing whitespace trimmed and duplicates
  // removed (first occurrence wins).
  const normalizeEnvVarNames = (value: unknown): string[] => {
    if (!Array.isArray(value)) {
      throw new BadRequest('envVarNames (array of strings) required');
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of value) {
      if (typeof entry !== 'string') {
        throw new BadRequest('envVarNames entries must be strings');
      }
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new BadRequest('envVarNames entries must be non-empty');
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  };

  registerAuthenticatedRoute(
    app,
    '/sessions/:id/env-selections',
    {
      // GET returns the selected env var names as a plain `string[]` — both
      // the comment above and the UI consumer expect names, not full rows.
      async find(params: RouteParams): Promise<string[]> {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        // Read permission: session creator OR admin (no branch tier).
        await requireSessionScopedConfigOwnerOrAdmin(id, params);
        const rows = await sessionEnvSelectionsService.list(id as SessionID, params);
        return rows.map((r) => r.env_var_name);
      },
      async create(data: { envVarName: string }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        if (!data?.envVarName || typeof data.envVarName !== 'string') {
          throw new BadRequest('envVarName required');
        }
        const name = data.envVarName.trim();
        if (!name) throw new BadRequest('envVarName must be non-empty');
        const session = await requireSessionScopedConfigOwnerOrAdmin(id, params);
        await assertSelectableSessionEnvVarNames(session, [name]);
        await sessionEnvSelectionsService.add(id as SessionID, name, params);
        const relationship = {
          session_id: id,
          env_var_name: name,
        };
        try {
          emitServiceEvent(app, {
            path: 'session-env-selections',
            event: 'created',
            data: relationship,
            params,
          });
        } catch {
          // Event emission is non-fatal
        }
        return relationship;
      },
      async remove(name: string, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        if (!name) throw new BadRequest('env var name required');
        await requireSessionScopedConfigOwnerOrAdmin(id, params);
        await sessionEnvSelectionsService.remove(id as SessionID, name, params);
        const relationship = {
          session_id: id,
          env_var_name: name,
        };
        try {
          emitServiceEvent(app, {
            path: 'session-env-selections',
            event: 'removed',
            data: relationship,
            params,
          });
        } catch {
          // Event emission is non-fatal
        }
        return relationship;
      },
      async patch(_nullId: null, data: { envVarNames: string[] }, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        const envVarNames = normalizeEnvVarNames(data?.envVarNames);
        const session = await requireSessionScopedConfigOwnerOrAdmin(id, params);
        await assertSelectableSessionEnvVarNames(session, envVarNames);
        await sessionEnvSelectionsService.setAll(id as SessionID, envVarNames, params);
        try {
          emitServiceEvent(app, {
            path: 'session-env-selections',
            event: 'patched',
            data: { session_id: id, env_var_names: envVarNames },
            params,
          });
        } catch {
          // Event emission is non-fatal
        }
        return { session_id: id, env_var_names: envVarNames };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      find: { role: ROLES.MEMBER, action: 'view session env selections' },
      create: { role: ROLES.MEMBER, action: 'modify session env selections' },
      remove: { role: ROLES.MEMBER, action: 'modify session env selections' },
      patch: { role: ROLES.MEMBER, action: 'modify session env selections' },
    },
    requireAuth
  );

  // ============================================================================
  // Session initialization
  //
  // Session creation and browser file upload remain separate because uploads
  // are multipart and require a durable session id. This route owns the
  // remaining orchestration: commit MCP/environment setup atomically, then use
  // the normal prompt admission path. If admission fails, the configured blank
  // session remains usable and the browser can put the prompt in its ordinary
  // composer without retaining a second retry protocol.
  // ============================================================================

  registerLongAuthenticatedRoute(
    app,
    '/sessions/:id/initialize',
    {
      async create(data: SessionInitializationRequest, params: RouteParams) {
        const id = params.route?.id;
        if (!id) throw new BadRequest('Session ID required');
        if (!data || typeof data !== 'object') {
          throw new BadRequest('Session initialization data required');
        }
        if (typeof data.expectedUserId !== 'string' || !data.expectedUserId) {
          throw new BadRequest('expectedUserId required');
        }
        if (data.prompt !== undefined && typeof data.prompt !== 'string') {
          throw new BadRequest('prompt must be a string');
        }
        const callerId = params.user?.user_id;
        if (!callerId || data?.expectedUserId !== callerId) {
          throw new Forbidden('Session initialization caller changed');
        }
        const session = await inCurrentTenantDatabaseScope(async () => {
          return authorizeAndLoadSessionForMcpConfig(id, params);
        });
        let configuredMcpServerIds: MCPServerID[] | undefined;
        let configuredEnvVarNames: string[] | undefined;

        if (data.mcpServerIds !== undefined) {
          if (
            !Array.isArray(data.mcpServerIds) ||
            !data.mcpServerIds.every((serverId) => typeof serverId === 'string' && serverId)
          ) {
            throw new BadRequest('mcpServerIds must contain non-empty strings');
          }
          configuredMcpServerIds = [...new Set(data.mcpServerIds)] as MCPServerID[];
        }

        if (data.envVarNames !== undefined) {
          configuredEnvVarNames = normalizeEnvVarNames(data.envVarNames);
        }

        const prompt = data.prompt?.trim();
        const task = await runSessionInitializationStages({
          db,
          mcpServerIds: configuredMcpServerIds,
          envVarNames: configuredEnvVarNames,
          setMcpServers: async (serverIds) => {
            try {
              // Initialization completes creation: its selection is explicit intent.
              await sessionMCPServersService.setServers(session.session_id, serverIds, params, {
                markSelectionExplicit: true,
              });
            } catch (error) {
              if (isMCPServerNotUsableError(error)) {
                throw new Forbidden('An MCP server is private to another user');
              }
              throw error;
            }
          },
          setEnvVarNames: (envVarNames) =>
            assertSelectableSessionEnvVarNames(session, envVarNames).then(() =>
              sessionEnvSelectionsService.setAll(session.session_id, envVarNames, params)
            ),
          publishMcpServersChanged: (serverIds) =>
            emitServiceEvent(app, {
              path: 'session-mcp-servers',
              event: 'patched',
              data: { session_id: session.session_id, mcp_server_ids: serverIds },
              params,
            }),
          publishEnvVarNamesChanged: (envVarNames) =>
            emitServiceEvent(app, {
              path: 'session-env-selections',
              event: 'patched',
              data: { session_id: session.session_id, env_var_names: envVarNames },
              params,
            }),
          admitPrompt: prompt
            ? () =>
                app.service('/sessions/:id/prompt').create(
                  {
                    prompt: data.prompt,
                    permissionMode: data.permissionMode,
                  },
                  { ...params, route: { id: session.session_id } }
                )
            : undefined,
        });

        return { sessionId: session.session_id, task };
      },
      // biome-ignore lint/suspicious/noExplicitAny: Service type not compatible with Express
    } as any,
    {
      create: { role: ROLES.MEMBER, action: 'initialize sessions' },
    },
    requireAuth
  );

  // ============================================================================
  // Health endpoint
  // ============================================================================

  app.use('/health', {
    async find(params?: AuthenticatedParams) {
      const identityAuthority = resolveIdentityAuthority(config);
      const passwordPolicy = identityAuthority.capabilities.users.passwordWrite
        ? resolvePasswordPolicyRequirements(config.identity?.password_policy)
        : undefined;
      // `/health` stays 200 always (pre-login UI fetches must not throw), so the
      // DB signal rides on `status`: ok | degraded. /readyz is the one that 503s.
      // Only { ok, latencyMs } is public; the raw error is authenticated-only below.
      const dbProbe = await probeDatabase(db);
      const publicResponse = {
        service: 'agor-daemon',
        deploymentId: requireDeploymentId(config),
        // Present only for daemons detached by `agor daemon start`. The CLI
        // compares this opaque ID with its local ownership record before it
        // sends a signal, preventing a stale/recycled PID from being killed.
        managedInstanceId: process.env.AGOR_MANAGED_DAEMON_INSTANCE_ID,
        status:
          healthStatus(dbProbe) === 'ok' && (!realtimeRuntime || realtimeRuntime.isReady())
            ? 'ok'
            : 'degraded',
        db: publicHealthDb(dbProbe),
        timestamp: Date.now(),
        version: DAEMON_VERSION,
        // Build identity for the version-sync banner (apps/agor-ui ConnectionStatus).
        // SHA precedence is resolved at startup — see setup/build-info.ts.
        // Tabs capture this SHA on first connect and prompt a refresh whenever
        // a later handshake reports a different value. 'dev' disables the check.
        buildSha: DAEMON_BUILD_INFO.sha,
        builtAt: DAEMON_BUILD_INFO.builtAt,
        auth: {
          requireAuth: true,
          externalLaunch: publicLaunchAuth,
          identity: identityAuthority,
          passwordPolicy,
        },
        instance: publicHealthInstance(config),
        realtime: realtimeRuntime
          ? { required: true, ready: realtimeRuntime.isReady() }
          : { required: false, ready: true },
        features: {
          environmentDisclaimerMarkdown: config.environment_disclaimer_markdown,
          environmentCommands: environmentCommandCapabilities(config),
          permanentBranchDeletion: permanentBranchDeletionCapability(config),
          teammateFrameworkRepoUrl: resolveTeammateFrameworkRepoUrl(config),
          // Web terminal availability: UI should hide terminal buttons when false.
          // Server-side gate in register-hooks.ts is the source of truth; this
          // flag exists so the UI can skip rendering buttons that would fail.
          // Defaults to true when the config key is unset.
          webTerminal: resolveWebTerminalCapability({ config, deployment }).enabled,
          webTerminalCapability: resolveWebTerminalCapability({ config, deployment }),
          // How managed environment lifecycle fields execute. In
          // webhook-only mode the UI/MCP may still show env controls, but
          // non-URL rendered commands are rejected server-side.
          managedEnvsExecutionMode:
            config.execution?.managed_envs_execution_mode ?? MANAGED_ENV_EXECUTION_MODE_DEFAULT,
          // True when the daemon runs in a multi-user Unix isolation mode
          // (sandbox). UI hides "trust everyone on this instance"
          // surfaces when true. Server-side gates (e.g. ArtifactsService.
          // grantTrust) are the source of truth and reject regardless.
          multiUser: (config.execution?.unix_user_mode ?? 'simple') !== 'simple',
          // Tenant agentic-tool settings provide the authoritative availability gate.
          cursorSdk: true,
          // Effective default-on capability; explicit opt-out and runtime
          // readiness are also enforced independently by the OAuth service.
          claudeSubscriptionOAuth: resolveClaudeOAuthCapability(config, deployment, {
            postgres: isPostgresDatabaseHandle(db),
            encryption: !!process.env.AGOR_MASTER_SECRET,
            localIsolation: sandboxManagedCredentialIsolationAvailable(),
          }).available,
          claudeOAuthCapability: resolveClaudeOAuthCapability(config, deployment, {
            postgres: isPostgresDatabaseHandle(db),
            encryption: !!process.env.AGOR_MASTER_SECRET,
            localIsolation: sandboxManagedCredentialIsolationAvailable(),
          }),
          // Resolved branch storage policy. The daemon still enforces this at
          // create time; the UI uses it to pick the right default and disable
          // unavailable storage modes before submit.
          branchStorage: resolveBranchStorageConfig(config),
          uploadPolicy: getUploadLimits(),
          // Retained temporarily for compatibility with older UIs. Current
          // daemons enforce normalized board/branch policies unconditionally.
          branchRbac: true,
        },
      };

      const isAuthenticated = params?.user !== undefined;

      if (isAuthenticated) {
        const dialect = process.env.AGOR_DB_DIALECT === 'postgresql' ? 'postgresql' : 'sqlite';
        const databaseInfo = buildDatabaseHealthInfo(dialect, DB_PATH);

        // Diagnostic only; not in the public payload, doesn't gate readiness.
        // Gated behind auth like the rest of this block (any authenticated
        // user, matching the existing `database`/`execution` fields below —
        // not admin-only).
        const healthTenantId =
          (params as AuthenticatedParams | undefined)?.tenant?.tenant_id ?? getCurrentTenantId();
        if (!healthTenantId) {
          throw new NotAuthenticated('Missing tenant context for authenticated health');
        }
        const migrations = await probePendingMigrations(db);
        const mcpEgressMode = await runWithTenantDatabaseScope(db, healthTenantId, (tenantDb) =>
          getMCPEgressGatewayMode(tenantDb)
        );
        const mcpEgressRuntime = mcpEgressGateway.status(healthTenantId);
        const instance = await authenticatedHealthInstance(config, () =>
          runWithTenantDatabaseScope(db, healthTenantId, (tenantDb) =>
            new TenantDisplayRepository(tenantDb).find()
          )
        );

        return {
          ...publicResponse,
          // Full DB probe detail, including the raw error, is authenticated-only
          // (never in the public payload).
          db: authenticatedHealthDb(dbProbe),
          migrations: healthMigrations(migrations),
          instance,
          database: databaseInfo,
          auth: {
            ...publicResponse.auth,
            user: params?.user?.email,
            role: params?.user?.role,
          },
          encryption: {
            enabled: !!process.env.AGOR_MASTER_SECRET,
            method: process.env.AGOR_MASTER_SECRET ? 'AES-256-GCM' : null,
          },
          mcp: {
            enabled: config.daemon?.mcpEnabled !== false,
            egress: {
              mode: mcpEgressMode,
              // A health read cannot prove the next admission. Keep this
              // explicitly unknown rather than turning DB reachability into a
              // false 99.99% gateway availability claim.
              admissionAvailable: null,
              // Backward-compatible name; this is the same truthful total as
              // activeRequests, not provider-only transport work.
              inFlightRequests: mcpEgressRuntime.inFlightRequests,
              activeRequests: mcpEgressRuntime.activeRequests,
              providerInFlightRequests: mcpEgressRuntime.providerInFlightRequests,
              reservedRequests: mcpEgressRuntime.reservedRequests,
              oldestRequestMs: mcpEgressRuntime.oldestRequestMs,
            },
          },
          // Execution mode surfaced so admins can confirm which security tier
          // the daemon booted under. Deployment env overrides (e.g.
          // AGOR_UNIX_USER_MODE) are projected into the effective config in
          // memory at boot — config.yaml is never rewritten — so
          // `config.execution` reflects them.
          execution: {
            branchRbac: true,
            unixUserMode: config.execution?.unix_user_mode ?? 'simple',
            managedEnvsExecutionMode:
              config.execution?.managed_envs_execution_mode ?? MANAGED_ENV_EXECUTION_MODE_DEFAULT,
          },
          deployment: {
            mode: deployment.mode,
            ...(deployment.mode === 'ha'
              ? {
                  // @agor/core's source owns these fields. The daemon package's
                  // no-build typecheck can temporarily see the previous core
                  // dist declaration while watch mode catches up.
                  supportProfile: (deployment as typeof deployment & { supportProfile: string })
                    .supportProfile,
                  capabilities: (
                    deployment as typeof deployment & {
                      capabilities: Record<string, boolean>;
                    }
                  ).capabilities,
                }
              : {}),
            instanceId: distributedWorkIdentity.instanceId,
            bootId: distributedWorkIdentity.bootId,
            realtime: realtimeRuntime?.health() ?? { required: false, ready: true },
          },
          // Resolved security posture — admins can confirm in Settings → About
          // which CSP/CORS policy the daemon booted with, without tailing logs
          // or reading response headers by hand. Keep the shape tight: the
          // full CSP header value is the one piece operators actually need
          // when debugging a blocked resource.
          security: {
            csp: {
              enabled: !resolvedSecurity.csp.disabled,
              reportOnly: resolvedSecurity.csp.reportOnly,
              reportUri: resolvedSecurity.csp.reportUri,
              header: resolvedSecurity.csp.headerValue,
            },
            cors: {
              mode: resolvedSecurity.cors.mode,
              credentials: resolvedSecurity.cors.credentials,
              originCount: resolvedSecurity.cors.origins.length,
              allowSandpack: resolvedSecurity.cors.allowSandpack,
            },
          },
        };
      }

      return publicResponse;
    },
  });

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS service type not fully typed
  const healthService = app.service('health') as any;
  healthService.docs = {
    description: 'Health check endpoint (always public)',
    security: [],
  };

  // Liveness (/livez) and readiness (/readyz) probes — see health/routes.ts.
  registerHealthProbeRoutes(app, db, [
    ...(realtimeRuntime ? [{ name: 'redis', isReady: () => realtimeRuntime.isReady() }] : []),
    ...(deployment.mode === 'ha'
      ? [
          {
            name: 'environment-health-monitor',
            isReady: () => {
              const monitor = app.get('environmentHealthMonitor') as
                | { isReady?: () => boolean }
                | undefined;
              return monitor?.isReady?.() === true;
            },
          },
        ]
      : []),
  ]);

  // ============================================================================
  // MCP routes
  // ============================================================================

  if (config.daemon?.mcpEnabled !== false) {
    const { setupMCPRoutes } = await import('./mcp/server.js');
    const toolSearchEnabled = config.daemon?.mcpToolSearch !== false;
    setupMCPRoutes(app, db, toolSearchEnabled, config, {
      serverVersion: AGOR_VERSION,
      apiKeyMembershipCheck,
    });
    console.log(
      `✅ MCP server enabled at POST /mcp${toolSearchEnabled ? ' (tool search mode)' : ''}`
    );
  } else {
    console.log('🔒 MCP server disabled via config (daemon.mcpEnabled=false)');
  }

  // ============================================================================
  // Global app hooks + error handler
  // ============================================================================

  // Health probes already have HTTP metrics/spans; auth strategies preserve the
  // provider for the serialized-entity lookup even though it is framework work.
  // Both instrumentation hooks skip the same set for a consistent boundary.
  const feathersInstrumentationOptions = {
    excludedServicePaths: ['health'],
    isInternalCall: (context: HookContext) => isAuthenticationUserLookup(context.params),
    operationalMetrics: getDaemonOperationalMetrics(app),
  };

  // Outermost: open the APM span first so it encloses the metrics timing and
  // every child (Postgres, Redis) span. Registered only when enabled, so
  // metrics.apm.trace_services=off adds nothing to the hook chain.
  const apmTraceDepth = config.metrics?.apm?.trace_services ?? 'off';
  const aroundAll =
    apmTraceDepth === 'off'
      ? [createFeathersMetricsHook(getDaemonMetrics(app), feathersInstrumentationOptions)]
      : [
          createFeathersTracingHook(apmTraceDepth, feathersInstrumentationOptions),
          createFeathersMetricsHook(getDaemonMetrics(app), feathersInstrumentationOptions),
        ];

  app.hooks({
    around: {
      all: aroundAll,
    },
    before: {
      // Every service's record hooks only ever see scalar IDs from transports.
      all: [rejectNonScalarExternalId, enforcePasswordChange],
    },
  });

  // biome-ignore lint/suspicious/noExplicitAny: FeathersJS app.use expects service path, but errorHandler is Express middleware
  (app as any).use(errorHandler());
}
