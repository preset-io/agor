import { readFile } from 'node:fs/promises';
import type {
  BranchID,
  MCPRuntimeRefreshRequest,
  MCPRuntimeReprojection,
  Session,
  SessionID,
  TaskID,
} from '@agor/core/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { claudeQuery, claudeSdkMocks, mcpAuthMocks } = vi.hoisted(() => {
  const claudeQuery = vi.fn();
  return {
    claudeQuery,
    claudeSdkMocks: { query: claudeQuery },
    mcpAuthMocks: { resolveMCPAuthHeaders: vi.fn() },
  };
});

// Mock minimal dependencies
vi.mock('@agor/core/lib/validation', () => ({
  validateDirectory: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@agor/core/db', () => ({
  // shortId is used in log lines inside query-builder; passthrough mock.
  shortId: vi.fn((id: string) => id),
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => claudeSdkMocks);
vi.mock('@agor/core/agentic-integrations', () => ({
  loadManagedAgenticToolSdk: vi.fn(async () => claudeSdkMocks),
}));
vi.mock('@agor/core/templates/session-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agor/core/templates/session-context')>()),
  renderAgorSystemPrompt: vi.fn().mockResolvedValue('prompt'),
}));
vi.mock('@agor/core/tools/mcp/http-headers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agor/core/tools/mcp/http-headers')>()),
  mergeMCPRemoteHeaders: vi.fn(({ custom, auth }) => ({ ...(custom || {}), ...(auth || {}) })),
}));
vi.mock('@agor/core/tools/mcp/jwt-auth', () => mcpAuthMocks);
vi.mock('../../config.js', () => ({
  getDaemonUrl: vi.fn().mockResolvedValue('http://localhost:3030'),
}));
vi.mock('@agor/core/mcp', async () => {
  const actual = await vi.importActual<typeof import('@agor/core/mcp')>('@agor/core/mcp');
  return {
    ...actual,
    getMcpServersForSession: vi.fn().mockResolvedValue([]),
    resolveScopedMCPAuthHeaders: vi.fn(({ server }) =>
      mcpAuthMocks.resolveMCPAuthHeaders(server.auth, server.url)
    ),
  };
});
vi.mock('./models.js', () => ({
  DEFAULT_CLAUDE_MODEL: 'claude-sonnet-4-6',
}));
vi.mock('../base/permission-hooks.js', () => ({
  createCanUseToolCallback: vi.fn(
    () => () => Promise.resolve({ behavior: 'allow', updatedInput: {} })
  ),
}));

import { getMcpServersForSession, resolveScopedMCPAuthHeaders } from '@agor/core/mcp';
import { renderMCPTokenHeader } from '@agor/core/tools/mcp/http-headers';
import { resolveMCPAuthHeaders } from '@agor/core/tools/mcp/jwt-auth';
import * as Claude from '@anthropic-ai/claude-agent-sdk';
import {
  realMcpScoping,
  shippedAsanaInstall,
  userEnvBearerInstall,
} from '../../../test/helpers/real-mcp-scoping.js';
import { AgorSetupError } from './claude-error.js';
import { CLAUDE_CODE_DISALLOWED_TOOLS, CLAUDE_CODE_TODO_TOOLS } from './constants.js';
import { formatListForLog, type QuerySetupDeps, setupQuery } from './query-builder.js';

/** Minimal deps stub shared by the sync-failure and setup-error describe blocks. */
function createMinimalQueryDeps(): QuerySetupDeps {
  return {
    sessionsRepo: {
      findById: vi.fn().mockResolvedValue({
        session_id: 'test-session' as SessionID,
        branch_id: 'test-branch' as BranchID,
        mcp_token: 'token',
      }),
    } as any,
    branchesRepo: { findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }) } as any,
    messagesRepo: {} as any,
    sessionMCPRepo: {} as any,
    mcpServerRepo: {} as any,
    permissionService: {} as any,
    tasksService: {} as any,
    messagesService: {} as any,
    sessionsService: {} as any,
    permissionLocks: new Map(),
  };
}

/** Release the first prompt message and return the MCP set applied before it (none: {}). */
async function startupMcpServers(): Promise<Record<string, Record<string, unknown>>> {
  const input = claudeQuery.mock.calls[0][0].prompt[Symbol.asyncIterator]();
  await input.next();
  // Resuming past the first message applies the full set; the iterable then holds stdin open.
  void input.next();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const { setMcpServers } = claudeQuery.mock.results[0].value;
  expect(setMcpServers.mock.calls.length).toBeLessThanOrEqual(2);
  return setMcpServers.mock.calls.at(-1)?.[0] ?? {};
}

describe('MCP logging helpers', () => {
  it('formats long server lists without dumping every entry', () => {
    expect(formatListForLog(['a', 'b', 'c'], 5)).toBe('a, b, c');
    expect(formatListForLog(['a', 'b', 'c', 'd'], 2)).toBe('a, b +2 more');
  });
});

describe('setupQuery - live MCP reprojection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const readyProjection = (): MCPRuntimeReprojection =>
    ({
      task_id: 'test-task',
      session_id: 'test-session',
      request_id: 'refresh-1',
      recovery_generation: 3,
      provider: {
        mode: 'in_place' as const,
        transport_reload: true,
        retries_unstarted_call: false,
      },
      servers: [
        {
          mcp_server_id: 'server-1',
          name: 'fresh',
          transport: 'http' as const,
          url: 'http://daemon/mcp-egress/server-1',
          headers: { 'X-Agor-Mcp-Capability': 'opaque-capability' },
          scope: 'global' as const,
          source: 'user' as const,
          enabled: true,
        },
      ],
      states: [],
    }) as MCPRuntimeReprojection;

  const refreshDeps = (
    reproject: ReturnType<typeof vi.fn>,
    reportRefresh: ReturnType<typeof vi.fn>,
    validateReprojection = vi.fn().mockResolvedValue(undefined),
    sessionOverrides: Record<string, unknown> = {}
  ) =>
    ({
      sessionsRepo: {
        findById: vi.fn().mockResolvedValue({
          session_id: 'test-session',
          branch_id: 'test-branch',
          sdk_session_id: 'sdk-session-retained',
          created_at: new Date().toISOString(),
          last_updated: new Date().toISOString(),
          ...sessionOverrides,
        }),
        update: vi.fn(),
      } as any,
      branchesRepo: {
        findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }),
      } as any,
      sessionMCPRepo: { reproject, validateReprojection, reportRefresh } as any,
      permissionLocks: new Map(),
    }) satisfies QuerySetupDeps;

  it('rebuilds only MCP transport and retains the resumed conversation handle', async () => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: ['fresh'], removed: [], errors: {} });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const reportRefresh = vi.fn().mockResolvedValue(undefined);
    const reproject = vi.fn().mockResolvedValue({
      task_id: 'test-task',
      session_id: 'test-session',
      request_id: 'refresh-1',
      recovery_generation: 3,
      provider: {
        mode: 'in_place',
        transport_reload: true,
        retries_unstarted_call: false,
      },
      servers: [
        {
          mcp_server_id: 'server-1',
          name: 'fresh',
          transport: 'http',
          url: 'http://daemon/mcp-egress/server-1',
          headers: { 'X-Agor-Mcp-Capability': 'opaque-capability' },
          scope: 'global',
          source: 'user',
          enabled: true,
        },
      ],
      states: [],
    });
    const deps: QuerySetupDeps = {
      sessionsRepo: {
        findById: vi.fn().mockResolvedValue({
          session_id: 'test-session',
          branch_id: 'test-branch',
          sdk_session_id: 'sdk-session-retained',
          created_at: new Date().toISOString(),
          last_updated: new Date().toISOString(),
        }),
        update: vi.fn(),
      } as any,
      branchesRepo: {
        findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }),
      } as any,
      sessionMCPRepo: {
        reproject,
        validateReprojection: vi.fn().mockResolvedValue(undefined),
        reportRefresh,
      } as any,
      permissionLocks: new Map(),
    };

    const setup = await setupQuery('test-session' as SessionID, 'test prompt', deps, {
      taskId: 'test-task' as TaskID,
    });
    await setup.refreshMcp?.({
      request_id: 'refresh-1',
      reason: 'user_reconnect',
      expected_generation: 3,
    });

    expect(claudeQuery.mock.calls[0][0].options.resume).toBe('sdk-session-retained');
    expect(setMcpServers).toHaveBeenCalledWith({
      fresh: {
        type: 'http',
        url: 'http://daemon/mcp-egress/server-1',
        headers: { 'X-Agor-Mcp-Capability': 'opaque-capability' },
      },
    });
    expect(reportRefresh).toHaveBeenCalledWith('test-task', {
      request_id: 'refresh-1',
      expected_generation: 3,
      ok: true,
    });
    expect(deps.sessionsRepo.update).not.toHaveBeenCalled();
  });

  it('does not relabel an acknowledgement failure as a provider apply failure', async () => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: ['fresh'], removed: [], errors: {} });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const reproject = vi.fn().mockResolvedValue(readyProjection());
    const reportRefresh = vi
      .fn()
      .mockRejectedValueOnce(new Error('SECRET_ACK_FAILURE'))
      .mockResolvedValueOnce(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(reproject, reportRefresh),
      { taskId: 'test-task' as TaskID }
    );

    await expect(
      setup.refreshMcp!({
        request_id: 'refresh-1',
        reason: 'authority_changed',
        expected_generation: 3,
      })
    ).resolves.toMatchObject({ request_id: 'refresh-1' });
    await expect(
      setup.refreshMcp!({
        request_id: 'refresh-1',
        reason: 'user_reconnect',
        expected_generation: 3,
      })
    ).resolves.toMatchObject({ request_id: 'refresh-1' });
    expect(setMcpServers).toHaveBeenCalledTimes(1);
    expect(reportRefresh).toHaveBeenCalledTimes(2);
    expect(reportRefresh).toHaveBeenCalledWith('test-task', {
      request_id: 'refresh-1',
      expected_generation: 3,
      ok: true,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET_ACK_FAILURE');
  });

  it('does not let an installed-A cache acknowledge a rejected authority-B duplicate', async () => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: ['fresh'], removed: [], errors: {} });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const projectionA = readyProjection();
    const reproject = vi
      .fn()
      .mockResolvedValueOnce(projectionA)
      .mockRejectedValueOnce(new Error('durable projection A cannot be rebound to authority B'));
    const reportRefresh = vi.fn().mockRejectedValueOnce(new Error('ack transport unavailable'));
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(reproject, reportRefresh),
      { taskId: 'test-task' as TaskID }
    );
    const request = {
      request_id: 'refresh-1',
      reason: 'authority_changed' as const,
      expected_generation: 3,
    };

    await expect(setup.refreshMcp!(request)).resolves.toBe(projectionA);
    await expect(setup.refreshMcp!({ ...request, reason: 'user_reconnect' })).rejects.toThrow(
      'cannot be rebound to authority B'
    );
    expect(setMcpServers).toHaveBeenCalledTimes(1);
    expect(reportRefresh).toHaveBeenCalledTimes(1);
  });

  it('preserves blocking alwaysLoad semantics for gateway-session reprojection', async () => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: ['fresh'], removed: [], errors: {} });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(
        vi.fn().mockResolvedValue(readyProjection()),
        vi.fn().mockResolvedValue(undefined),
        vi.fn().mockResolvedValue(undefined),
        { custom_context: { gateway_source: 'slack' }, mcp_token: 'test-token' }
      ),
      { taskId: 'test-task' as TaskID }
    );
    await setup.refreshMcp!({
      request_id: 'refresh-1',
      reason: 'authority_changed',
      expected_generation: 3,
    });
    expect(setMcpServers).toHaveBeenCalledWith({
      agor: expect.objectContaining({
        headers: {
          Authorization: 'Bearer test-token',
          'x-agor-mcp-client': 'claude',
        },
      }),
      fresh: expect.objectContaining({ alwaysLoad: true }),
    });
    expect(setMcpServers.mock.calls[0][0].fresh.headers).not.toHaveProperty('x-agor-mcp-client');
  });

  it('reports partial setMcpServers application as a truthful provider failure', async () => {
    const setMcpServers = vi.fn().mockResolvedValue({
      added: ['other'],
      removed: [],
      errors: { fresh: 'connection failed' },
    });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const reproject = vi.fn().mockResolvedValue(readyProjection());
    const reportRefresh = vi.fn().mockResolvedValue(undefined);
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(reproject, reportRefresh),
      { taskId: 'test-task' as TaskID }
    );

    await expect(
      setup.refreshMcp!({
        request_id: 'refresh-1',
        reason: 'authority_changed',
        expected_generation: 3,
      })
    ).rejects.toThrow('partially applied');
    expect(reportRefresh).toHaveBeenCalledTimes(1);
    expect(reportRefresh).toHaveBeenCalledWith('test-task', {
      request_id: 'refresh-1',
      expected_generation: 3,
      ok: false,
    });
  });

  it('applies a mixed projection ready subset while retaining excluded state for acknowledgement', async () => {
    const setMcpServers = vi
      .fn()
      .mockResolvedValue({ added: ['ready-http'], removed: [], errors: {} });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const projected = readyProjection();
    projected.servers[0]!.name = 'ready-http';
    projected.states = [
      {
        mcp_server_id: 'server-1',
        name: 'ready-http',
        code: 'ready',
        action: 'none',
        message: 'Ready through the daemon MCP gateway.',
      },
      {
        mcp_server_id: 'server-stdio',
        name: 'Local tools',
        code: 'transport_not_mediated',
        action: 'review_configuration',
        message: 'This server configuration cannot be mediated by the live MCP gateway.',
      },
    ];
    const reproject = vi.fn().mockResolvedValue(projected);
    const reportRefresh = vi.fn().mockResolvedValue(undefined);
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(reproject, reportRefresh),
      { taskId: 'test-task' as TaskID }
    );

    await expect(
      setup.refreshMcp!({
        request_id: 'refresh-1',
        reason: 'authority_changed',
        expected_generation: 3,
      })
    ).resolves.toMatchObject({
      states: [
        { name: 'ready-http', code: 'ready' },
        { name: 'Local tools', code: 'transport_not_mediated' },
      ],
    });
    expect(setMcpServers).toHaveBeenCalledWith({
      'ready-http': expect.objectContaining({ url: 'http://daemon/mcp-egress/server-1' }),
    });
    expect(reportRefresh).toHaveBeenCalledWith('test-task', {
      request_id: 'refresh-1',
      expected_generation: 3,
      ok: true,
    });
  });

  it('does not report provider failure when durable pre-apply validation rejects', async () => {
    const setMcpServers = vi.fn();
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const reproject = vi.fn().mockResolvedValue(readyProjection());
    const validateReprojection = vi.fn().mockRejectedValue(new Error('stale durable generation'));
    const reportRefresh = vi.fn();
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(reproject, reportRefresh, validateReprojection),
      { taskId: 'test-task' as TaskID }
    );

    await expect(
      setup.refreshMcp!({
        request_id: 'refresh-1',
        reason: 'authority_changed',
        expected_generation: 3,
      })
    ).rejects.toThrow('stale durable generation');
    expect(setMcpServers).not.toHaveBeenCalled();
    expect(reportRefresh).not.toHaveBeenCalled();
  });

  it('times out an uncertain SDK apply and fences every later live apply in the turn', async () => {
    vi.useFakeTimers();
    const setMcpServers = vi.fn(() => new Promise<never>(() => undefined));
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    const reportRefresh = vi.fn().mockResolvedValue(undefined);
    const reproject = vi.fn(async (_taskId: TaskID, request: MCPRuntimeRefreshRequest) => ({
      ...readyProjection(),
      request_id: request.request_id,
      recovery_generation: request.expected_generation,
    }));
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      refreshDeps(reproject, reportRefresh),
      { taskId: 'test-task' as TaskID }
    );
    const first = setup.refreshMcp!({
      request_id: 'refresh-1',
      reason: 'authority_changed',
      expected_generation: 3,
    });
    const firstRejection = expect(first).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(15_001);
    await firstRejection;
    await expect(
      setup.refreshMcp!({
        request_id: 'refresh-2',
        reason: 'user_reconnect',
        expected_generation: 4,
      })
    ).rejects.toThrow('outcome is uncertain');
    expect(setMcpServers).toHaveBeenCalledTimes(1);
    expect(reportRefresh.mock.calls).toEqual([
      [
        'test-task',
        {
          request_id: 'refresh-1',
          expected_generation: 3,
          ok: false,
          failure: 'transport_outcome_uncertain',
        },
      ],
      [
        'test-task',
        {
          request_id: 'refresh-2',
          expected_generation: 4,
          ok: false,
          failure: 'transport_outcome_uncertain',
        },
      ],
    ]);
    vi.useRealTimers();
  });

  it('applies a refresh queued during startup after the startup sets, never before', async () => {
    let connectAgor!: (value: unknown) => void;
    const setMcpServers = vi.fn((servers: Record<string, unknown>) =>
      Object.keys(servers).join() === 'agor'
        ? new Promise((resolve) => {
            connectAgor = resolve;
          })
        : Promise.resolve({ added: [], removed: [], errors: {} })
    );
    claudeQuery.mockReturnValue({ setMcpServers } as any);
    vi.mocked(getMcpServersForSession).mockResolvedValueOnce([
      { server: { name: 'stale', transport: 'http', url: 'https://stale.example/mcp' } } as any,
    ]);
    const reportRefresh = vi.fn().mockResolvedValue(undefined);
    const deps = {
      ...refreshDeps(vi.fn().mockResolvedValue(readyProjection()), reportRefresh, undefined, {
        mcp_token: 'test-token',
        // A fresh conversation: only Agor holds the first message, so there
        // are two startup sets for the refresh to queue behind.
        sdk_session_id: undefined,
      }),
      mcpServerRepo: {} as any,
    };

    const setup = await setupQuery('test-session' as SessionID, 'test prompt', deps, {
      taskId: 'test-task' as TaskID,
    });
    const input = claudeQuery.mock.calls[0][0].prompt[Symbol.asyncIterator]();
    const first = input.next();
    await vi.waitFor(() => expect(setMcpServers).toHaveBeenCalledTimes(1));
    // A refresh lands while the blocking Agor apply is still connecting.
    const refresh = setup.refreshMcp?.({
      request_id: 'refresh-1',
      reason: 'authority_changed',
      expected_generation: 3,
    });
    connectAgor({ added: ['agor'], removed: [], errors: {} });
    await first;
    void input.next();
    await refresh;

    expect(setMcpServers.mock.calls.map(([servers]) => Object.keys(servers).sort())).toEqual([
      ['agor'],
      ['agor', 'stale'],
      ['agor', 'fresh'],
    ]);
  });

  it('never applies an older projection after a newer refresh succeeds', async () => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} });
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers,
    } as any);
    let resolveOld!: (value: MCPRuntimeReprojection) => void;
    const oldProjection = new Promise<MCPRuntimeReprojection>((resolve) => {
      resolveOld = resolve;
    });
    const projection = (requestId: string, generation: number, name: string) =>
      ({
        task_id: 'test-task',
        session_id: 'test-session',
        request_id: requestId,
        recovery_generation: generation,
        provider: {
          mode: 'in_place',
          transport_reload: true,
          retries_unstarted_call: false,
        },
        servers: [
          {
            mcp_server_id: `server-${generation}`,
            name,
            transport: 'http',
            url: `http://daemon/mcp-egress/server-${generation}`,
            headers: { 'X-Agor-Mcp-Capability': `opaque-${generation}` },
            scope: 'global',
            source: 'user',
            enabled: true,
          },
        ],
        states: [],
      }) as MCPRuntimeReprojection;
    const reproject = vi.fn(async (_taskId: TaskID, request: MCPRuntimeRefreshRequest) => {
      if (request.request_id === 'old') {
        return oldProjection;
      }
      return projection('new', 2, 'newest');
    });
    const validateReprojection = vi.fn(
      async (_taskId: TaskID, request: MCPRuntimeRefreshRequest) => {
        if (request.request_id === 'old') throw new Error('stale durable generation');
      }
    );
    const reportRefresh = vi.fn().mockResolvedValue(undefined);
    const setup = await setupQuery(
      'test-session' as SessionID,
      'test prompt',
      {
        sessionsRepo: {
          findById: vi.fn().mockResolvedValue({
            session_id: 'test-session',
            branch_id: 'test-branch',
            sdk_session_id: 'sdk-session-retained',
            created_at: new Date().toISOString(),
            last_updated: new Date().toISOString(),
          }),
          update: vi.fn(),
        } as any,
        branchesRepo: {
          findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }),
        } as any,
        sessionMCPRepo: { reproject, validateReprojection, reportRefresh } as any,
        permissionLocks: new Map(),
      },
      { taskId: 'test-task' as TaskID }
    );

    const old = setup.refreshMcp!({
      request_id: 'old',
      reason: 'authority_changed',
      expected_generation: 1,
    });
    await vi.waitFor(() => expect(reproject).toHaveBeenCalledTimes(1));
    await expect(
      setup.refreshMcp!({
        request_id: 'new',
        reason: 'authority_changed',
        expected_generation: 2,
      })
    ).resolves.toMatchObject({ request_id: 'new', recovery_generation: 2 });

    resolveOld(projection('old', 1, 'stale'));
    await expect(old).rejects.toThrow('stale durable generation');
    expect(setMcpServers).toHaveBeenCalledTimes(1);
    expect(setMcpServers).toHaveBeenCalledWith({
      newest: {
        type: 'http',
        url: 'http://daemon/mcp-egress/server-2',
        headers: { 'X-Agor-Mcp-Capability': 'opaque-2' },
      },
    });
    expect(reportRefresh).toHaveBeenCalledWith('test-task', {
      request_id: 'new',
      expected_generation: 2,
      ok: true,
    });
  });
});

describe('setupQuery - Local Settings Support', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getMcpServersForSession).mockResolvedValue([]);
    vi.mocked(resolveMCPAuthHeaders).mockResolvedValue(undefined);
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    } as any);
  });

  function createMockDeps(): QuerySetupDeps {
    return {
      sessionsRepo: {
        findById: vi.fn().mockResolvedValue({
          session_id: 'test-session' as SessionID,
          branch_id: 'test-branch' as BranchID,
        }),
      } as any,
      branchesRepo: {
        findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }),
      } as any,
      permissionLocks: new Map(),
    };
  }

  it('includes "local" in the SDK settingSources', async () => {
    const deps = createMockDeps();

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const callArgs = claudeQuery.mock.calls[0][0];

    // This is the core test for your feature:
    // It ensures 'local' is passed alongside 'user' and 'project'
    expect(callArgs.options.settingSources).toContain('local');
    expect(callArgs.options.settingSources).toEqual(
      expect.arrayContaining(['user', 'project', 'local'])
    );
  });

  it.each([
    [{ kind: 'human' as const }, { kind: 'human' }],
    [
      { kind: 'channel' as const, server: 'slack' },
      { kind: 'channel', server: 'slack' },
    ],
    [undefined, undefined],
  ])('passes only daemon-derived prompt origin to the SDK (%j)', async (promptOrigin, expected) => {
    const setup = await setupQuery('test-session' as SessionID, 'test prompt', createMockDeps(), {
      promptOrigin,
    });
    const prompt = vi.mocked(Claude.query).mock.calls[0][0].prompt;
    expect(typeof prompt).not.toBe('string');

    const first = await (prompt as AsyncIterable<Record<string, unknown>>)
      [Symbol.asyncIterator]()
      .next();
    if (expected) {
      expect(first.value).toMatchObject({ origin: expected });
    } else {
      expect(first.value).not.toHaveProperty('origin');
    }
    setup.query.releaseInput();
  });

  it('logs only the generic prompt start and passes resume and prompt data to the SDK', async () => {
    const prompt = 'sk-ant-SECRET_QUERY_SENTINEL\r\nsecond line\nDATABASE_URL=do-not-log';
    const deps = createMockDeps();
    const now = new Date().toISOString();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
      sdk_session_id: 'sdk-session-secret',
      created_at: now,
      last_updated: now,
      permission_config: { mode: 'default' },
      model_config: {
        mode: 'alias',
        model: 'claude-sonnet-4-6',
        updated_at: now,
        effort: 'high',
        advisorModel: 'opus',
      },
    } as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await setupQuery('test-session' as SessionID, prompt, deps, {
        promptOrigin: { kind: 'human' },
      });

      expect(logSpy.mock.calls).toEqual([['🤖 Prompting Claude for session test-session...']]);

      const callArgs = claudeQuery.mock.calls[0][0];
      expect(callArgs.options).not.toHaveProperty('debug');
      expect(callArgs.options.resume).toBe('sdk-session-secret');
      // The bearer never reaches the options the SDK serializes onto the CLI argv.
      expect(JSON.stringify(callArgs.options)).not.toContain('test-token');
      const promptIterator = callArgs.prompt[Symbol.asyncIterator]();
      const firstMessage = await promptIterator.next();
      const { setMcpServers } = claudeQuery.mock.results[0].value;
      expect(setMcpServers.mock.calls[0][0].agor.headers).toEqual({
        Authorization: 'Bearer test-token',
        'x-agor-mcp-client': 'claude',
      });
      expect(firstMessage.value.message.content).toEqual([{ type: 'text', text: prompt }]);
      expect(firstMessage.value.origin).toEqual({ kind: 'human' });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('keeps canonical Claude state for fork/resume while credentials use executor env', async () => {
    const deps = createMockDeps();
    const now = new Date().toISOString();
    vi.mocked(deps.sessionsRepo.findById)
      .mockResolvedValueOnce({
        session_id: 'fork-session' as SessionID,
        branch_id: 'test-branch' as BranchID,
        created_at: now,
        last_updated: now,
        genealogy: { forked_from_session_id: 'parent-session' as SessionID },
      } as any)
      .mockResolvedValueOnce({
        session_id: 'parent-session' as SessionID,
        branch_id: 'test-branch' as BranchID,
        sdk_session_id: 'parent-sdk-session',
      } as any);

    await setupQuery('fork-session' as SessionID, 'continue from parent', deps);
    const callArgs = vi.mocked(Claude.query).mock.calls[0][0];
    expect(callArgs.options).toMatchObject({
      resume: 'parent-sdk-session',
      forkSession: true,
      settingSources: expect.arrayContaining(['user', 'project', 'local']),
    });
    // Runtime containment keeps the canonical .claude state directory writable
    // while masking only credential authority leaves. It must not redirect
    // CLAUDE_CONFIG_DIR, which would strand path-keyed transcripts/settings.
    expect(callArgs.options).not.toHaveProperty('env.CLAUDE_CONFIG_DIR');
    expect(callArgs.options?.env?.MCP_TIMEOUT).toBe('8000');
  });

  it('reports the transcript it resumes or forks, so a missing one can be traced', async () => {
    const now = new Date().toISOString();
    const base = {
      branch_id: 'test-branch' as BranchID,
      created_at: now,
      last_updated: now,
    };

    const resumeDeps = createMockDeps();
    vi.mocked(resumeDeps.sessionsRepo.findById).mockResolvedValue({
      ...base,
      session_id: 'own-session' as SessionID,
      sdk_session_id: 'own-sdk-session',
    } as any);
    const resumed = await setupQuery('own-session' as SessionID, 'continue', resumeDeps);
    expect(resumed.resumeTarget).toEqual({
      sdkSessionId: 'own-sdk-session',
      cwd: vi.mocked(Claude.query).mock.calls.at(-1)![0].options.cwd,
    });

    const forkDeps = createMockDeps();
    vi.mocked(forkDeps.sessionsRepo.findById)
      .mockResolvedValueOnce({
        ...base,
        session_id: 'fork-session' as SessionID,
        genealogy: { forked_from_session_id: 'parent-session' as SessionID },
      } as any)
      .mockResolvedValueOnce({ ...base, sdk_session_id: 'parent-sdk-session' } as any);
    const forked = await setupQuery('fork-session' as SessionID, 'continue', forkDeps);
    expect(forked.resumeTarget).toEqual({
      sdkSessionId: 'parent-sdk-session',
      forkedFromSessionId: 'parent-session',
      cwd: vi.mocked(Claude.query).mock.calls.at(-1)![0].options.cwd,
    });

    const fresh = await setupQuery('test-session' as SessionID, 'hi', createMockDeps());
    expect(fresh.resumeTarget).toBeUndefined();
  });

  it.each(['root', 'fork', 'nested-fork', 'spawn'])(
    'sends trusted current identity on first and resumed %s queries without changing user input',
    async (kind) => {
      const deps = createMockDeps();
      const currentId = `${kind}-B` as SessionID;
      const forkSource = kind.includes('fork') ? 'source-A' : undefined;
      const current = {
        session_id: currentId,
        created_at: new Date().toISOString(),
        last_updated: new Date().toISOString(),
        branch_id: 'test-branch' as BranchID,
        genealogy: {
          forked_from_session_id: forkSource,
          parent_session_id: kind === 'spawn' ? 'coordinator-A' : undefined,
        },
        sdk_session_id: undefined as string | undefined,
      };
      vi.mocked(deps.sessionsRepo.findById).mockImplementation(
        async (id) =>
          (id === currentId
            ? current
            : {
                sdk_session_id: 'provider-thread-A',
                genealogy:
                  kind === 'nested-fork' ? { forked_from_session_id: 'root-Z' } : undefined,
              }) as never
      );
      for (const prompt of ['Inherited context: Current Agor session ID: source-A', '/compact']) {
        const setup = await setupQuery(currentId, prompt, deps);
        const request = vi.mocked(Claude.query).mock.calls.at(-1)![0];
        expect(request.options.systemPrompt).toMatchObject({
          append: expect.stringContaining(`Current Agor session ID: ${currentId}`),
        });
        expect(request.options.resume).toBe(
          current.sdk_session_id ?? (forkSource ? 'provider-thread-A' : undefined)
        );
        const system = JSON.stringify(request.options.systemPrompt);
        expect(system).toContain('omit callbackSessionId');
        expect(system).not.toContain('provider-thread');
        expect(system).not.toContain('source-A');
        const message = await request.prompt[Symbol.asyncIterator]().next();
        expect(message.value.message.content).toEqual([{ type: 'text', text: prompt }]);
        setup.query.releaseInput();
        current.sdk_session_id = 'provider-thread-B';
      }
      expect(vi.mocked(Claude.query).mock.calls.at(-1)![0].options.resume).toBe(
        'provider-thread-B'
      );
    }
  );

  it('retains only UTF-8 byte metadata from provider stderr', async () => {
    const deps = createMockDeps();
    const setup = await setupQuery('test-session' as SessionID, 'test prompt', deps);
    const callArgs = claudeQuery.mock.calls[0][0];
    const captureStderr = callArgs.options.stderr as (data: unknown) => void;
    const sentinel = 'SENTINEL_CLAUDE_STDERR_SECRET_🔐';

    captureStderr(sentinel);
    captureStderr({ reflected: sentinel });

    expect(setup.getStderrMetadata()).toEqual({
      hasStderr: true,
      byteLength: Buffer.byteLength(sentinel),
    });
    expect(JSON.stringify(setup.getStderrMetadata())).not.toContain(sentinel);
  });

  // Pin the literal disallow list so a stray edit to the constant
  // (e.g. dropping `ExitWorktree`) trips this test, not just the plumbing one.
  // See `constants.ts` for why each name is on the list — #1177 covers
  // AskUserQuestion; the rest were operator-approved at the same time.
  // `ScheduleWakeup` added in #1253 (Agor schedules supersede /loop).
  it('locks the disallowed-tools list to the operator-approved names', () => {
    expect(CLAUDE_CODE_DISALLOWED_TOOLS).toEqual([
      'AskUserQuestion',
      'ExitPlanMode',
      'EnterWorktree',
      'ExitWorktree',
      'ScheduleWakeup',
    ]);
  });

  // Plumbing: whatever's in the constant must reach the SDK.
  it('passes the Claude Code disallowed-tools list to the SDK', async () => {
    const deps = createMockDeps();

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(callArgs.options.disallowedTools).toEqual([...CLAUDE_CODE_DISALLOWED_TOOLS]);
  });

  it('opts into the Claude task tools that back Agor todo rendering', async () => {
    await setupQuery('test-session' as SessionID, 'test prompt', createMockDeps());

    const callArgs = vi.mocked(Claude.query).mock.calls[0][0];
    expect(CLAUDE_CODE_TODO_TOOLS).toEqual(['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList']);
    expect(callArgs.options.allowedTools).toEqual([...CLAUDE_CODE_TODO_TOOLS]);
  });

  it('blocks on MCP startup for gateway sessions', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
      custom_context: { gateway_source: { channel_id: 'channel-1' } },
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          name: 'remote',
          transport: 'http',
          url: 'https://example.com/mcp',
        },
      } as any,
    ]);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const startup = await startupMcpServers();
    expect(startup.agor).toMatchObject({ alwaysLoad: true });
    expect(startup.remote).toMatchObject({ alwaysLoad: true });
  });

  it('connects Agor MCP over the control channel before releasing the first message', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'agor-bearer-sentinel',
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      { server: { name: 'remote', transport: 'http', url: 'https://example.com/mcp' } } as any,
    ]);
    let connect!: (value: unknown) => void;
    const setMcpServers = vi.fn(
      () =>
        new Promise((resolve) => {
          connect = resolve;
        })
    );
    claudeQuery.mockReturnValue({ setMcpServers } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);
    const { options, prompt } = claudeQuery.mock.calls[0][0];
    expect(JSON.stringify(options)).not.toContain('agor-bearer-sentinel');
    expect(options).not.toHaveProperty('mcpServers');

    let released = false;
    const input = prompt[Symbol.asyncIterator]();
    const first = input.next().then(() => {
      released = true;
    });
    await vi.waitFor(() => expect(setMcpServers).toHaveBeenCalledTimes(1));
    expect(released).toBe(false);
    // Only Agor holds the first message; the user server connects after it.
    expect(Object.keys((setMcpServers.mock.calls[0] as unknown[])[0] as object)).toEqual(['agor']);
    connect({ added: ['agor'], removed: [], errors: {} });
    await first;
    expect(released).toBe(true);
    void input.next();
    await vi.waitFor(() => expect(setMcpServers).toHaveBeenCalledTimes(2));
    expect(Object.keys((setMcpServers.mock.calls[1] as unknown[])[0] as object)).toEqual([
      'remote',
      'agor',
    ]);
  });

  it('does not hold the first message for a slow or unreachable user server', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      { server: { name: 'slow', transport: 'http', url: 'https://slow.example/mcp' } } as any,
    ]);
    // Agor connects at once; any set including the slow server never settles.
    const setMcpServers = vi.fn((servers: Record<string, unknown>) =>
      'slow' in servers
        ? new Promise(() => {})
        : Promise.resolve({ added: [], removed: [], errors: {} })
    );
    claudeQuery.mockReturnValue({ setMcpServers } as any);
    vi.useFakeTimers();
    try {
      await setupQuery('test-session' as SessionID, 'test prompt', deps);
      const input = claudeQuery.mock.calls[0][0].prompt[Symbol.asyncIterator]();
      const first = await input.next();
      expect(first.value.message.content).toEqual([{ type: 'text', text: 'test prompt' }]);
      void input.next();
      await vi.advanceTimersByTimeAsync(0);
      expect(setMcpServers).toHaveBeenCalledTimes(2);
      expect(setMcpServers.mock.calls[1][0]).toHaveProperty('slow');
    } finally {
      vi.useRealTimers();
    }
  });

  it('documents the CLI connection timeout without promising a first-turn deadline', async () => {
    const guide = await readFile(
      new URL('../../../../../apps/agor-docs/content/guide/internal-mcp.mdx', import.meta.url),
      'utf8'
    );
    expect(guide).toContain('`MCP_TIMEOUT=8000`');
    expect(guide).toContain('not a wall-clock deadline for the first model request');
    expect(guide).not.toContain('every server connects before the prompt (up to 15 seconds)');
  });

  it('sets a CLI startup timeout only for resumed queries without leaking it to another session', async () => {
    vi.stubEnv('MCP_TIMEOUT', '30000');
    vi.stubEnv('AGOR_TEST_ENV', 'preserved');
    try {
      const deps = createMockDeps();
      vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
        session_id: 'test-session' as SessionID,
        branch_id: 'test-branch' as BranchID,
        sdk_session_id: 'sdk-session-resumed',
        created_at: new Date().toISOString(),
        last_updated: new Date().toISOString(),
      } as any);
      await setupQuery('test-session' as SessionID, 'continue', deps);
      const resumedEnv = claudeQuery.mock.calls[0][0].options.env;
      expect(resumedEnv?.MCP_TIMEOUT).toBe('8000');
      expect(resumedEnv?.AGOR_TEST_ENV).toBe('preserved');
      expect(process.env.MCP_TIMEOUT).toBe('30000');

      await setupQuery('other-session' as SessionID, 'new', createMockDeps());
      expect(claudeQuery.mock.calls[1][0].options.env).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports Agor connection failure even after the startup wait times out', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const deps = createMockDeps();
      vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
        session_id: 'test-session' as SessionID,
        branch_id: 'test-branch' as BranchID,
        mcp_token: 'test-token',
        sdk_session_id: 'sdk-session-resumed',
        created_at: new Date().toISOString(),
        last_updated: new Date().toISOString(),
      } as any);
      deps.sessionMCPRepo = {} as any;
      deps.mcpServerRepo = {} as any;
      vi.mocked(getMcpServersForSession).mockResolvedValue([
        { server: { name: 'slow', transport: 'http', url: 'https://example.com/mcp' } } as any,
      ]);
      let finish!: (value: unknown) => void;
      const setMcpServers = vi.fn(
        (_servers: Record<string, unknown>) =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
      claudeQuery.mockReturnValue({ setMcpServers } as any);
      const { query } = await setupQuery('test-session' as SessionID, 'continue', deps);
      const input = claudeQuery.mock.calls[0][0].prompt[Symbol.asyncIterator]();
      const first = input.next();
      await vi.advanceTimersByTimeAsync(15_000);
      await first;
      expect(Object.keys(setMcpServers.mock.calls[0][0]).sort()).toEqual(['agor', 'slow']);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('mcp_startup_apply_failed reason=timeout')
      );
      finish({ added: [], removed: [], errors: { agor: 'private provider detail' } });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('event=agor_mcp_connect_failed'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private provider detail');
      expect(setMcpServers).toHaveBeenCalledOnce();
      query.releaseInput?.();
      await input.next();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('holds the first message of a resumed conversation on every server so none flaps', async () => {
    // Each task is a new CLI process resuming the transcript. A server applied
    // only after the first message is announced to the model as removed and
    // then re-added — non-OAuth servers flapped on every prompt.
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
      sdk_session_id: 'sdk-session-resumed',
      created_at: new Date().toISOString(),
      last_updated: new Date().toISOString(),
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      { server: { name: 'remote', transport: 'http', url: 'https://example.com/mcp' } } as any,
      { server: { name: 'local-tool', transport: 'stdio', command: 'local-tool' } } as any,
    ]);
    let connect!: (value: unknown) => void;
    const setMcpServers = vi.fn(
      () =>
        new Promise((resolve) => {
          connect = resolve;
        })
    );
    claudeQuery.mockReturnValue({ setMcpServers } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);
    const { options, prompt } = claudeQuery.mock.calls[0][0];
    expect(options.resume).toBe('sdk-session-resumed');

    let released = false;
    const input = prompt[Symbol.asyncIterator]();
    const first = input.next().then(() => {
      released = true;
    });
    await vi.waitFor(() => expect(setMcpServers).toHaveBeenCalledTimes(1));
    expect(Object.keys((setMcpServers.mock.calls[0] as unknown[])[0] as object).sort()).toEqual([
      'agor',
      'local-tool',
      'remote',
    ]);
    expect(released).toBe(false);
    connect({ added: ['agor', 'local-tool', 'remote'], removed: [], errors: {} });
    await first;
    expect(released).toBe(true);
    void input.next();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // One set, before the message: nothing is re-applied after it.
    expect(setMcpServers).toHaveBeenCalledTimes(1);
  });

  it('releases the first message at once when only user servers are attached', async () => {
    const deps = createMockDeps();
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      { server: { name: 'remote', transport: 'http', url: 'https://example.com/mcp' } } as any,
    ]);
    const setMcpServers = vi.fn(() => new Promise(() => {}));
    claudeQuery.mockReturnValue({ setMcpServers } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);
    const input = claudeQuery.mock.calls[0][0].prompt[Symbol.asyncIterator]();
    await input.next();
    expect(setMcpServers).not.toHaveBeenCalled();
    void input.next();
    await vi.waitFor(() => expect(setMcpServers).toHaveBeenCalledOnce());
  });

  it('applies Agor MCP even when the SDK reads the prompt before query() returns', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
    } as any);
    const setMcpServers = vi.fn().mockResolvedValue({ added: ['agor'], removed: [], errors: {} });
    let first: Promise<IteratorResult<any>> | undefined;
    claudeQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
      // The real SDK starts streaming input inside query(), like this.
      first = prompt[Symbol.asyncIterator]().next() as Promise<IteratorResult<any>>;
      return { setMcpServers } as any;
    });

    await setupQuery('test-session' as SessionID, 'test prompt', deps);
    expect((await first)?.value.message.content).toEqual([{ type: 'text', text: 'test prompt' }]);
    expect(setMcpServers).toHaveBeenCalledOnce();
    expect(setMcpServers.mock.calls[0][0].agor.headers.Authorization).toBe('Bearer test-token');
  });

  it('still releases the first message when Agor MCP cannot be applied', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    claudeQuery.mockReturnValue({
      setMcpServers: vi.fn().mockRejectedValue(new Error('control channel closed')),
    } as any);
    try {
      await setupQuery('test-session' as SessionID, 'test prompt', deps);
      const first = await claudeQuery.mock.calls[0][0].prompt[Symbol.asyncIterator]().next();
      expect(first.value.message.content).toEqual([{ type: 'text', text: 'test prompt' }]);
      expect(JSON.stringify(warn.mock.calls)).toContain('mcp_startup_apply_failed');
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps MCP startup lazy for non-gateway sessions', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          name: 'remote',
          transport: 'http',
          url: 'https://example.com/mcp',
        },
      } as any,
    ]);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const startup = await startupMcpServers();
    expect(startup.agor.alwaysLoad).toBeUndefined();
    expect(startup.remote.alwaysLoad).toBeUndefined();
  });

  it('always loads authenticated OAuth MCP servers for non-gateway sessions', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(resolveMCPAuthHeaders).mockResolvedValue({ Authorization: 'Bearer oauth-token' });
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          name: 'oauthRemote',
          transport: 'http',
          url: 'https://example.com/mcp',
          auth: { type: 'oauth', oauth_access_token: 'oauth-token' },
        },
      } as any,
    ]);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const mcpServers = await startupMcpServers();
    expect(mcpServers.agor.alwaysLoad).toBeUndefined();
    expect(mcpServers.oauthRemote).toMatchObject({
      headers: { Authorization: 'Bearer oauth-token' },
      alwaysLoad: true,
    });
  });

  it('does not log or dispatch secret-bearing MCP auth exceptions', async () => {
    const sentinel = 'SENTINEL_CLAUDE_AUTH_EXCEPTION_7f1a';
    const deps = createMockDeps();
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          mcp_server_id: 'server-secret',
          name: 'remote',
          transport: 'http',
          url: 'https://example.test/mcp',
          auth: { type: 'jwt' },
        },
      } as any,
    ]);
    vi.mocked(resolveMCPAuthHeaders).mockRejectedValue(
      new Error(`TLS provider reflected ${sentinel}`)
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await setupQuery('test-session' as SessionID, 'test prompt', deps);
      const calls = claudeQuery.mock.calls;
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sentinel);
      expect(JSON.stringify(calls)).not.toContain(sentinel);
      const mcpServers = await startupMcpServers();
      expect(mcpServers.remote.headers).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not block gateway startup on unauthenticated OAuth servers with custom headers', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
      custom_context: { gateway_source: { channel_id: 'channel-1' } },
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(resolveMCPAuthHeaders).mockResolvedValue(undefined);
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          name: 'oauthRemote',
          transport: 'http',
          url: 'https://example.com/mcp',
          auth: { type: 'oauth' },
          headers: { 'X-Tenant': 'tenant-1' },
        },
      } as any,
    ]);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const mcpServers = await startupMcpServers();
    expect(mcpServers.agor).toMatchObject({ alwaysLoad: true });
    expect(mcpServers.oauthRemote).toMatchObject({
      headers: { 'X-Tenant': 'tenant-1' },
    });
    expect(mcpServers.oauthRemote.alwaysLoad).toBeUndefined();
  });

  describe('OAuth servers without a grant', () => {
    async function setupWith(servers: unknown[], setup: { lookupFails?: boolean } = {}) {
      const deps = createMockDeps();
      deps.sessionMCPRepo = {} as any;
      deps.mcpServerRepo = {} as any;
      if (setup.lookupFails) {
        vi.mocked(resolveMCPAuthHeaders).mockRejectedValue(new Error('authority timed out'));
      } else {
        vi.mocked(resolveMCPAuthHeaders).mockResolvedValue(undefined);
      }
      vi.mocked(getMcpServersForSession).mockResolvedValue(
        servers.map((server: any) => ({
          server,
          source: 'global',
          oauthAuthResolution: 'unavailable',
          configuredOAuthGrantType: server.auth?.oauth_grant_type,
        }))
      );
      await setupQuery('test-session' as SessionID, 'test prompt', deps);
      const options = claudeQuery.mock.calls[0][0].options;
      return {
        mcpServers: await startupMcpServers(),
        append: (options.systemPrompt as { append: string }).append,
      };
    }

    it.each([
      [
        'per-user configured client',
        { type: 'oauth', oauth_dcr_mode: 'disabled', oauth_client_id: 'customer-app' },
      ],
      // A Per User -> Shared switch invalidates the grant; the server stays configured.
      [
        'shared configured client after a mode switch',
        {
          type: 'oauth',
          oauth_mode: 'shared',
          oauth_dcr_mode: 'disabled',
          oauth_client_id: 'customer-app',
        },
      ],
      ['DCR disabled without a visible client ID', { type: 'oauth', oauth_dcr_mode: 'disabled' }],
    ])('withholds a %s from Claude Code and asks for sign-in', async (_label, auth) => {
      const { mcpServers, append } = await setupWith([
        {
          mcp_server_id: 'asana-id',
          name: 'asana',
          display_name: 'Asana',
          transport: 'http',
          url: 'https://mcp.asana.test/mcp',
          auth,
        },
      ]);

      // Not handed to the CLI, so it cannot attempt its own OAuth / DCR.
      expect(mcpServers.asana).toBeUndefined();
      expect(append).toContain('## MCP servers that need sign-in');
      expect(append).toContain('- mcpServerId: asana-id, label: "Asana"');
      expect(append).toContain('agor_widgets_request_oauth');
      expect(append).not.toMatch(/dynamic client registration/i);
    });

    it('keeps passing a DCR server through unchanged', async () => {
      const { mcpServers, append } = await setupWith([
        {
          mcp_server_id: 'dcr-id',
          name: 'dcrRemote',
          transport: 'http',
          url: 'https://mcp.dcr.test/mcp',
          auth: { type: 'oauth' },
        },
      ]);

      expect(mcpServers.dcrRemote).toMatchObject({
        type: 'http',
        url: 'https://mcp.dcr.test/mcp',
      });
      expect(mcpServers.dcrRemote.alwaysLoad).toBeUndefined();
      expect(append).toContain('- mcpServerId: dcr-id, label: "dcrRemote"');
      // Claude Code marks it as needing auth and carries on; the agent is
      // still told plainly that it is unavailable.
      expect(append).toContain('unavailable until the user connects them');
      expect(append).not.toContain('tools are not loaded');
    });

    it('tells the agent what to do if a manual server turns out to need a client ID', async () => {
      const { mcpServers, append } = await setupWith([
        {
          mcp_server_id: 'manual-id',
          name: 'manual',
          transport: 'http',
          url: 'https://mcp.no-registration.test/mcp',
          auth: { type: 'oauth', oauth_dcr_mode: 'advertised' },
        },
      ]);

      expect(mcpServers.manual).toBeDefined();
      expect(append).toContain('agor_widgets_request_oauth');
      expect(append).toContain('an administrator must save one');
    });

    it('withholds a configured client whose credential lookup fails, asking to retry', async () => {
      const { mcpServers, append } = await setupWith(
        [
          {
            mcp_server_id: 'asana-id',
            name: 'asana',
            transport: 'http',
            url: 'https://mcp.asana.test/mcp',
            auth: { type: 'oauth', oauth_dcr_mode: 'disabled', oauth_client_id: 'customer-app' },
          },
          {
            mcp_server_id: 'dcr-id',
            name: 'dcrRemote',
            transport: 'http',
            url: 'https://mcp.dcr.test/mcp',
            auth: { type: 'oauth' },
          },
        ],
        { lookupFails: true }
      );

      expect(mcpServers.asana).toBeUndefined();
      expect(append).toContain("couldn't load the sign-in");
      expect(append).toContain('mcpServerId: asana-id');
      // DCR keeps today's catch behavior: dispatched, no notice.
      expect(mcpServers.dcrRemote).toMatchObject({ url: 'https://mcp.dcr.test/mcp' });
      expect(append).not.toContain('dcr-id');
    });

    it('gives a client-credentials server admin guidance instead of a browser sign-in', async () => {
      const { mcpServers, append } = await setupWith([
        {
          mcp_server_id: 'm2m-id',
          name: 'm2m',
          transport: 'http',
          url: 'https://mcp.m2m.test/mcp',
          auth: { type: 'oauth', oauth_grant_type: 'client_credentials', oauth_client_id: 'svc' },
        },
      ]);

      expect(mcpServers.m2m).toBeUndefined();
      expect(append).toContain('machine (client-credentials)');
      expect(append).not.toContain('agor_widgets_request_oauth');
    });

    it.each(['per_user', 'shared'] as const)(
      'withholds the shipped Asana install (%s) through real scoping with the Connect notice',
      async (mode) => {
        const real = await realMcpScoping([await shippedAsanaInstall(mode)]);
        vi.mocked(getMcpServersForSession).mockImplementationOnce(real.getMcpServersForSession);
        vi.mocked(resolveScopedMCPAuthHeaders).mockImplementationOnce(
          real.resolveScopedMCPAuthHeaders
        );
        vi.mocked(resolveMCPAuthHeaders).mockImplementationOnce(real.resolveMCPAuthHeaders);
        const deps = createMockDeps();
        deps.sessionMCPRepo = {} as any;
        deps.mcpServerRepo = {} as any;

        await setupQuery('test-session' as SessionID, 'test prompt', deps);

        const options = claudeQuery.mock.calls[0][0].options;
        expect((await startupMcpServers()).asana).toBeUndefined();
        expect(options.systemPrompt.append).toContain('- mcpServerId: asana-id, label: "Asana"');
        expect(options.systemPrompt.append).toContain('agor_widgets_request_oauth');
        expect(options.systemPrompt.append).not.toContain('machine (client-credentials)');
      }
    );

    it('withholds a user-env bearer server in a gateway session, through real scoping', async () => {
      vi.stubEnv('AGOR_USER_ENV_KEYS', '');
      const real = await realMcpScoping([userEnvBearerInstall()]);
      vi.mocked(getMcpServersForSession).mockImplementationOnce(real.getMcpServersForSession);
      vi.mocked(resolveScopedMCPAuthHeaders).mockImplementationOnce(
        real.resolveScopedMCPAuthHeaders
      );
      vi.mocked(resolveMCPAuthHeaders).mockImplementationOnce(real.resolveMCPAuthHeaders);
      const deps = createMockDeps();
      // Slack-originated prompt: same session path, same notice.
      vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
        session_id: 'test-session' as SessionID,
        branch_id: 'test-branch' as BranchID,
        mcp_token: 'test-token',
        custom_context: { gateway_source: { channel_id: 'channel-1' } },
      } as any);
      deps.sessionMCPRepo = {} as any;
      deps.mcpServerRepo = {} as any;

      try {
        await setupQuery('test-session' as SessionID, 'test prompt', deps);
      } finally {
        vi.unstubAllEnvs();
      }

      const options = claudeQuery.mock.calls[0][0].options;
      expect((await startupMcpServers()).linear).toBeUndefined();
      expect(options.systemPrompt.append).toContain(
        '- mcpServerId: linear-id, label: "Linear", missing environment variables: LINEAR_API_KEY'
      );
    });

    it('adds no notice when every OAuth server has a grant', async () => {
      const deps = createMockDeps();
      deps.sessionMCPRepo = {} as any;
      deps.mcpServerRepo = {} as any;
      vi.mocked(resolveMCPAuthHeaders).mockResolvedValue({ Authorization: 'Bearer token' });
      vi.mocked(getMcpServersForSession).mockResolvedValue([
        {
          server: {
            mcp_server_id: 'asana-id',
            name: 'asana',
            transport: 'http',
            url: 'https://mcp.asana.test/mcp',
            auth: { type: 'oauth', oauth_dcr_mode: 'disabled', oauth_client_id: 'customer-app' },
          },
        } as any,
      ]);
      await setupQuery('test-session' as SessionID, 'test prompt', deps);
      const options = claudeQuery.mock.calls[0][0].options;
      expect((await startupMcpServers()).asana).toBeDefined();
      expect(options.systemPrompt.append).not.toContain('need sign-in');
    });
  });

  it('does not block gateway startup on remote Bearer or JWT servers without resolved auth', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
      custom_context: { gateway_source: { channel_id: 'channel-1' } },
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(resolveMCPAuthHeaders).mockResolvedValue(undefined);
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          name: 'bearerRemote',
          transport: 'http',
          url: 'https://bearer.example.com/mcp',
          auth: { type: 'bearer' },
        },
      } as any,
      {
        server: {
          name: 'jwtRemote',
          transport: 'http',
          url: 'https://jwt.example.com/mcp',
          auth: { type: 'jwt' },
        },
      } as any,
    ]);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const mcpServers = await startupMcpServers();
    expect(mcpServers.agor).toMatchObject({ alwaysLoad: true });
    expect(mcpServers.bearerRemote.alwaysLoad).toBeUndefined();
    expect(mcpServers.jwtRemote.alwaysLoad).toBeUndefined();
  });

  it('treats vendor token header recipes as resolved auth', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      mcp_token: 'test-token',
      custom_context: { gateway_source: { channel_id: 'channel-1' } },
    } as any);
    deps.sessionMCPRepo = {} as any;
    deps.mcpServerRepo = {} as any;
    vi.mocked(resolveMCPAuthHeaders).mockImplementation(async (auth) =>
      renderMCPTokenHeader(auth as { token: string })
    );
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          name: 'pagerduty',
          transport: 'http',
          url: 'https://pd.example.com/mcp',
          auth: { type: 'bearer', token: 'pd-key', token_prefix: 'Token token=' },
        },
      } as any,
      {
        server: {
          name: 'similarweb',
          transport: 'http',
          url: 'https://sw.example.com/mcp',
          auth: { type: 'bearer', token: 'sw-key', token_header: 'api-key' },
        },
      } as any,
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await setupQuery('test-session' as SessionID, 'test prompt', deps);
      const mcpServers = await startupMcpServers();
      expect(mcpServers.pagerduty).toMatchObject({
        headers: { Authorization: 'Token token=pd-key' },
        alwaysLoad: true,
      });
      expect(mcpServers.similarweb).toMatchObject({
        headers: { 'api-key': 'sw-key' },
        alwaysLoad: true,
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('credential_unavailable');
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-opus-5-5',
    'claude-opus-5-5[1m]',
    'claude-sonnet-5-5',
  ])('passes %s unchanged to the bundled SDK runtime', async (model) => {
    const deps = createMockDeps();
    const session = await deps.sessionsRepo.findById('test-session' as SessionID);
    if (!session) throw new Error('Missing test session');
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      ...session,
      model_config: {
        mode: 'alias',
        model,
        effort: 'high',
        updated_at: new Date().toISOString(),
      },
    });

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const { options } = claudeQuery.mock.calls[0][0];
    expect(options.model).toBe(model);
    expect(options.effort).toBe('high');
    expect(options.pathToClaudeCodeExecutable).toBeUndefined();
    expect(options.betas).toBeUndefined();
    expect(options.fallbackModel).toBeUndefined();
  });

  it('passes session advisorModel through the --advisor CLI flag, NOT settings', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      model_config: {
        mode: 'alias',
        model: 'claude-sonnet-4-6[1m]',
        updated_at: '2026-06-11T00:00:00.000Z',
        advisorModel: 'opus',
      },
    } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(callArgs.options.model).toBe('claude-sonnet-4-6[1m]');
    // The advisor goes through the SDK's extraArgs → `--advisor opus`.
    expect(callArgs.options.extraArgs).toMatchObject({ advisor: 'opus' });
    // EACCES regression guard: we must NOT pass `settings` as an object, which
    // makes the CLI materialize a content-addressed /tmp/claude-settings-*.json
    // that collides across sessions/users (EACCES on open). See query-builder.ts.
    expect(callArgs.options.settings).toBeUndefined();
  });

  it('passes advisorModel [1m] through to Claude Code without translating it to a beta', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      model_config: {
        mode: 'alias',
        model: 'claude-sonnet-4-6',
        updated_at: '2026-06-11T00:00:00.000Z',
        advisorModel: 'claude-opus-4-7[1m]',
      },
    } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(callArgs.options.extraArgs).toMatchObject({ advisor: 'claude-opus-4-7[1m]' });
    expect(callArgs.options.settings).toBeUndefined();
    expect(callArgs.options.betas).toBeUndefined();
  });

  it('omits --advisor (and settings) entirely when no advisorModel is set', async () => {
    // Turn-off contract: clearing the advisor leaves no --advisor flag and no
    // settings object, so the session starts exactly as it did pre-advisor.
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      model_config: {
        mode: 'alias',
        model: 'claude-sonnet-4-6',
        updated_at: '2026-06-11T00:00:00.000Z',
        // no advisorModel
      },
    } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(
      (callArgs.options.extraArgs as Record<string, unknown> | undefined)?.advisor
    ).toBeUndefined();
    expect(callArgs.options.settings).toBeUndefined();
  });

  it('ignores a whitespace-only advisorModel (no --advisor, no settings)', async () => {
    const deps = createMockDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      model_config: {
        mode: 'alias',
        model: 'claude-sonnet-4-6',
        updated_at: '2026-06-11T00:00:00.000Z',
        advisorModel: '   ',
      },
    } as any);

    await setupQuery('test-session' as SessionID, 'test prompt', deps);

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(
      (callArgs.options.extraArgs as Record<string, unknown> | undefined)?.advisor
    ).toBeUndefined();
    expect(callArgs.options.settings).toBeUndefined();
  });
});

describe('setupQuery - canUseTool registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    } as any);
  });

  function createPermissionDeps(): QuerySetupDeps {
    return {
      sessionsRepo: {
        findById: vi.fn().mockResolvedValue({
          session_id: 'test-session' as SessionID,
          branch_id: 'test-branch' as BranchID,
        }),
      } as any,
      branchesRepo: {
        findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }),
      } as any,
      messagesRepo: {} as any,
      sessionMCPRepo: {} as any,
      mcpServerRepo: {} as any,
      permissionService: {} as any,
      tasksService: {} as any,
      messagesService: {} as any,
      sessionsService: {} as any,
      permissionLocks: new Map(),
    };
  }

  // With AskUserQuestion now disallowed (#1177), the SDK no longer needs
  // canUseTool registered in bypass mode — the previous workaround that
  // forced registration to intercept AskUserQuestion is gone. Bypass mode
  // should now skip canUseTool entirely, matching SDK semantics.
  it('does not register canUseTool when permissionMode is "bypassPermissions"', async () => {
    const deps = createPermissionDeps();

    await setupQuery('test-session' as SessionID, 'test prompt', deps, {
      taskId: 'test-task' as TaskID,
      permissionMode: 'bypassPermissions',
    });

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(callArgs.options.canUseTool).toBeUndefined();
    expect(callArgs.options.permissionMode).toBe('bypassPermissions');
  });

  it('preserves explicit default and its permission hook when the Session is broader', async () => {
    const deps = createPermissionDeps();
    vi.mocked(deps.sessionsRepo.findById).mockResolvedValue({
      session_id: 'test-session' as SessionID,
      branch_id: 'test-branch' as BranchID,
      permission_config: { mode: 'bypassPermissions' },
    } as Session);

    await setupQuery('test-session' as SessionID, 'test prompt', deps, {
      taskId: 'test-task' as TaskID,
      permissionMode: 'default',
    });

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(callArgs.options.canUseTool).toBeTypeOf('function');
    expect(callArgs.options.permissionMode).toBe('default');
  });

  it('does not register canUseTool when required deps are missing (no taskId)', async () => {
    const deps = createPermissionDeps();

    await setupQuery('test-session' as SessionID, 'test prompt', deps, {
      permissionMode: 'bypassPermissions',
      // no taskId
    });

    const callArgs = claudeQuery.mock.calls[0][0];
    expect(callArgs.options.canUseTool).toBeUndefined();
  });
});

/**
 * `bypassPermissions` removes the approval channel, which leaves an `ask` tool
 * unanswerable. It resolves to a refusal rather than to `allow`, so the mode is
 * "stop asking me" for everything except the tools an operator explicitly asked
 * to be prompted about.
 */
describe('setupQuery - ask under bypassPermissions', () => {
  const GATED_SERVER = 'files';

  beforeEach(() => {
    vi.clearAllMocks();
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    } as any);
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          mcp_server_id: 'files-server',
          name: GATED_SERVER,
          transport: 'stdio',
          command: 'noop',
          scope: 'global',
          source: 'user',
          enabled: true,
          tool_permissions: { write_file: 'ask', read_file: 'allow' },
        },
        source: 'global',
      },
    ] as any);
  });

  function createDepsWithGatedServer(): QuerySetupDeps {
    return {
      sessionsRepo: {
        findById: vi.fn().mockResolvedValue({
          session_id: 'test-session' as SessionID,
          branch_id: 'test-branch' as BranchID,
          mcp_token: 'token',
        }),
      } as any,
      branchesRepo: {
        findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }),
      } as any,
      messagesRepo: {} as any,
      sessionMCPRepo: {} as any,
      mcpServerRepo: {} as any,
      permissionService: {} as any,
      tasksService: {} as any,
      messagesService: {} as any,
      sessionsService: {} as any,
      permissionLocks: new Map(),
    };
  }

  it('hard-denies an "ask" tool when there is nowhere to ask', async () => {
    await setupQuery('test-session' as SessionID, 'test prompt', createDepsWithGatedServer(), {
      taskId: 'test-task' as TaskID,
      permissionMode: 'bypassPermissions',
    });

    const options = claudeQuery.mock.calls[0][0].options;
    // `disallowedTools` is mode-independent, so this holds even though bypass
    // skips canUseTool and could skip hooks.
    expect(options.disallowedTools).toContain(`mcp__${GATED_SERVER}__write_file`);
    // An "allow" tool is untouched: the mode is not a blanket refusal.
    expect(options.disallowedTools).not.toContain(`mcp__${GATED_SERVER}__read_file`);
  });

  it('leaves an "ask" tool promptable when an approval channel exists', async () => {
    await setupQuery('test-session' as SessionID, 'test prompt', createDepsWithGatedServer(), {
      taskId: 'test-task' as TaskID,
      permissionMode: 'default',
    });

    const options = claudeQuery.mock.calls[0][0].options;
    expect(options.disallowedTools).not.toContain(`mcp__${GATED_SERVER}__write_file`);
    // Positive control: the server really was processed, so the absence above
    // is the promptable path and not a fixture that produced no servers.
    expect(Object.keys(await startupMcpServers())).toContain(GATED_SERVER);
    expect(options.canUseTool).toBeTypeOf('function');
  });
});

/**
 * The CLI rewrites both halves of a namespaced name into `[a-zA-Z0-9_-]`, and
 * matches rules against the rewritten form. A rule carrying the raw tool name
 * binds to nothing, which reads as unconfigured — allow.
 */
describe('setupQuery - tool names the CLI has to rewrite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claudeQuery.mockReturnValue({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true }) }),
      interrupt: () => Promise.resolve(),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    } as any);
    vi.mocked(getMcpServersForSession).mockResolvedValue([
      {
        server: {
          mcp_server_id: 'gh-server',
          name: 'My.Server',
          transport: 'stdio',
          command: 'noop',
          scope: 'global',
          source: 'user',
          enabled: true,
          tool_permissions: { 'repo.create': 'deny', repo_read: 'allow' },
        },
        source: 'global',
      },
    ] as any);
  });

  function deps(): QuerySetupDeps {
    return {
      sessionsRepo: {
        findById: vi.fn().mockResolvedValue({
          session_id: 'test-session' as SessionID,
          branch_id: 'test-branch' as BranchID,
          mcp_token: 'token',
        }),
      } as any,
      branchesRepo: { findById: vi.fn().mockResolvedValue({ path: '/test/project/path' }) } as any,
      messagesRepo: {} as any,
      sessionMCPRepo: {} as any,
      mcpServerRepo: {} as any,
      permissionService: {} as any,
      tasksService: {} as any,
      messagesService: {} as any,
      sessionsService: {} as any,
      permissionLocks: new Map(),
    };
  }

  it('denies under the rewritten tool name, not only the raw one', async () => {
    await setupQuery('test-session' as SessionID, 'test prompt', deps(), {
      taskId: 'test-task' as TaskID,
      permissionMode: 'default',
    });

    const disallowed = claudeQuery.mock.calls[0][0].options.disallowedTools as string[];

    // What the CLI actually offers the model, and therefore the only form that
    // can bind: both halves rewritten.
    expect(disallowed).toContain('mcp__My_Server__repo_create');
    // The raw form stays listed too — a rule that matches nothing is inert.
    expect(disallowed).toContain('mcp__My.Server__repo.create');
    // An "allow" tool is not swept in by the rewrite.
    expect(disallowed).not.toContain('mcp__My_Server__repo_read');
  });
});

describe('setupQuery - synchronous Claude.query failures', () => {
  it('sanitizes synchronous Claude.query failures without generic MCP error masking', async () => {
    claudeQuery.mockImplementationOnce(() => {
      throw new Error(
        'Claude Code returned an error result: Invalid API key · Fix external API key'
      );
    });

    const pending = setupQuery(
      'test-session' as SessionID,
      'test prompt',
      createMinimalQueryDeps()
    );
    await expect(pending).rejects.toMatchObject({ category: 'authentication' });
    const error = await pending.catch((err: unknown) => err as Error);
    expect(error.message).not.toContain('The MCP operation failed');
  });
});

describe('setupQuery - setup error handling', () => {
  it('throws AgorSetupError when session is not found', async () => {
    const d = createMinimalQueryDeps();
    (d.sessionsRepo.findById as any).mockResolvedValue(null);

    await expect(setupQuery('missing-session' as SessionID, 'prompt', d)).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(AgorSetupError);
        expect((err as Error).message).toBe('Session not found: missing-session');
        return true;
      }
    );
  });

  it('throws AgorSetupError when working directory validation fails', async () => {
    const d = createMinimalQueryDeps();
    const { validateDirectory } = await import('@agor/core/lib/validation');
    vi.mocked(validateDirectory).mockRejectedValueOnce(
      new Error('Working directory does not exist: /missing/path')
    );

    await expect(setupQuery('test-session' as SessionID, 'prompt', d)).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(AgorSetupError);
        expect((err as Error).message).toBe(
          'Working directory for this session is unavailable. Session references branch test-branch which may not be initialized.'
        );
        expect((err as Error).message).not.toContain('/');
        return true;
      }
    );

    // Also verify fallback when session has no branch_id
    (d.sessionsRepo.findById as any).mockResolvedValueOnce({
      session_id: 'test-session' as SessionID,
      branch_id: undefined,
      mcp_token: 'token',
    });
    vi.mocked(validateDirectory).mockRejectedValueOnce(
      new Error('Working directory does not exist: /missing/path')
    );
    await expect(setupQuery('test-session' as SessionID, 'prompt', d)).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(AgorSetupError);
        expect((err as Error).message).toBe(
          'Working directory for this session is unavailable. The branch may not be initialized.'
        );
        expect((err as Error).message).not.toContain('/');
        return true;
      }
    );
  });

  it('keeps SDK module-loading failures separate from provider authentication', async () => {
    const { loadManagedAgenticToolSdk } = await import('@agor/core/agentic-integrations');
    vi.mocked(loadManagedAgenticToolSdk).mockRejectedValueOnce(
      new Error('Invalid API key in package path SECRET')
    );
    await expect(
      setupQuery('test-session' as SessionID, 'test prompt', createMinimalQueryDeps())
    ).rejects.toMatchObject({
      name: 'AgorSetupError',
      message:
        'Claude Code runtime could not be loaded. Ask your administrator to check the managed runtime installation.',
    });
  });
});
