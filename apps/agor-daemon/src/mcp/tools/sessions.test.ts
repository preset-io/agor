/**
 * Tests for session-creating MCP tools (`agor_sessions_create`,
 * `agor_sessions_spawn`, `agor_sessions_prompt` subsession mode).
 *
 * Focus: regression coverage for two param-drop bugs in the session-create
 * path:
 *   1. `mcpServerIds` were silently dropped on attach failure, making it look
 *      like the MCP server "didn't stick".
 *   2. `modelConfig` wasn't in the tool's input schema at all, so callers
 *      asking for `claude-opus-4-6` got the default model instead.
 *
 * We capture each tool's registered handler, stub the Feathers services it
 * calls, and assert on the session payload + attach calls.
 */

import { AGENTIC_TOOL_NAMES } from '@agor/core/types';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

vi.mock('../resolve-ids.js', () => ({
  resolveBoardId: async (_ctx: unknown, id: string) => id,
  resolveSessionId: async (_ctx: unknown, id: string) => id,
  resolveBranchId: async (_ctx: unknown, id: string) => id,
  resolveMcpServerId: async (_ctx: unknown, id: string) => `full-${id}`,
  resolveTaskId: async (_ctx: unknown, id: string) => `full-${id}`,
}));

vi.mock('../../utils/branch-authorization.js', () => ({
  ensureCanPromptTargetSession: vi.fn(async () => undefined),
}));

vi.mock('@agor/core/db', () => ({
  enqueueAfterTenantDatabaseCommit: () => false,
  getCurrentTenantId: () => undefined,
  BranchRepository: class FakeBranchRepository {},
  SessionRelationshipRepository: class FakeSessionRelationshipRepository {
    create = vi.fn(async (data: Record<string, unknown>) => ({
      relationship_id: 'rel-1',
      ...data,
      created_at: new Date(0).toISOString(),
    }));
    get = vi.fn(async (relationshipId: string) => ({
      relationship_id: relationshipId,
      source_session_id: 'sess-source',
      target_session_id: 'sess-target',
      relationship_type: 'remote_create',
      created_by: 'user-1',
      created_at: new Date(0).toISOString(),
      updated_at: new Date(0).toISOString(),
      callback_enabled: false,
      callback_session_id: null,
      data: null,
    }));
    setCallbackEnabled = vi.fn(async (relationshipId: string, callbackEnabled: boolean) => ({
      relationship_id: relationshipId,
      source_session_id: 'sess-source',
      target_session_id: 'sess-target',
      relationship_type: 'remote_create',
      created_by: 'user-1',
      created_at: new Date(0).toISOString(),
      updated_at: new Date(0).toISOString(),
      callback_enabled: callbackEnabled,
      callback_session_id: null,
      data: null,
    }));
  },
  UserApiKeysRepository: class FakeUserApiKeysRepository {},
  shortId: (id: string) => id,
}));

// Helper to build a minimal fake Feathers app. Each test supplies spies for
// the services it exercises; unknown services throw so we don't silently drop
// side-effects the assertion cares about.
// These stubs are passed to the runtime, not invoked through this erased type.
type ServiceStub = Record<string, (...args: never[]) => unknown>;
function makeFakeApp(services: Record<string, ServiceStub>) {
  return {
    service: (name: string) => {
      const svc = services[name];
      if (!svc) {
        throw new Error(`Unexpected service call: ${name}`);
      }
      return svc;
    },
  };
}

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

/** Cfg captured alongside the handler — includes inputSchema for tests that
 * exercise Zod validation/coercion (the fake server below bypasses the SDK's
 * automatic schema parsing). */
type CapturedTool = {
  cfg: {
    description?: string;
    inputSchema?: z.ZodType;
  };
  cb: ToolHandler;
};

async function registerAndCaptureTools(
  ctx: {
    app: unknown;
    userId: string;
    sessionId?: string;
    baseServiceParams?: Record<string, unknown>;
  },
  toolNames: string[]
): Promise<Record<string, CapturedTool>> {
  const { registerSessionTools } = await import('./sessions.js');
  const captured: Record<string, CapturedTool> = {};
  const fakeServer = {
    registerTool: (name: string, cfg: unknown, cb: ToolHandler) => {
      if (toolNames.includes(name)) {
        captured[name] = { cfg: cfg as CapturedTool['cfg'], cb };
      }
    },
  } as unknown as McpServer;

  registerSessionTools(fakeServer, {
    app: ctx.app as any,
    db: {} as any,
    userId: ctx.userId as any,
    sessionId: ctx.sessionId as any,
    authenticatedUser: { user_id: ctx.userId, role: 'member' } as any,
    baseServiceParams: (ctx.baseServiceParams ?? {}) as any,
  });

  for (const name of toolNames) {
    if (!captured[name]) throw new Error(`Tool ${name} was not registered`);
  }
  return captured;
}

async function registerAndCaptureHandlers(
  ctx: {
    app: unknown;
    userId: string;
    sessionId?: string;
    baseServiceParams?: Record<string, unknown>;
  },
  toolNames: string[]
): Promise<Record<string, ToolHandler>> {
  const tools = await registerAndCaptureTools(ctx, toolNames);
  return Object.fromEntries(Object.entries(tools).map(([name, { cb }]) => [name, cb]));
}

describe('conditional MCP Stop', () => {
  it('preserves the successful already_idle outcome', async () => {
    const create = vi.fn().mockResolvedValue({
      success: true,
      outcome: 'already_idle',
      status: 'idle',
    });
    const { agor_sessions_stop } = await registerAndCaptureHandlers(
      { app: makeFakeApp({ '/sessions/:id/stop': { create } }), userId: 'user-1' },
      ['agor_sessions_stop']
    );

    const response = await agor_sessions_stop({ sessionId: 'session-1' });

    expect(JSON.parse(response.content[0].text)).toEqual({
      success: true,
      sessionId: 'session-1',
      outcome: 'already_idle',
      status: 'idle',
      note: 'Session stopped successfully.',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('preserves ordinary success compatibility when the backend omits outcome', async () => {
    const create = vi.fn().mockResolvedValue({
      success: true,
      status: 'idle',
      reason: 'Executor termination verified.',
    });
    const { agor_sessions_stop } = await registerAndCaptureHandlers(
      { app: makeFakeApp({ '/sessions/:id/stop': { create } }), userId: 'user-1' },
      ['agor_sessions_stop']
    );

    const response = await agor_sessions_stop({
      sessionId: 'session-1',
      reason: 'User requested',
    });

    expect(JSON.parse(response.content[0].text)).toEqual({
      success: true,
      sessionId: 'session-1',
      status: 'idle',
      reason: 'User requested',
      note: 'Executor termination verified.',
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('validates the optional guard, forwards it with delegated params, and never retries a mismatch', async () => {
    const create = vi.fn().mockResolvedValue({
      success: false,
      outcome: 'condition_changed',
      reason: 'Execution changed before Stop could be claimed.',
    });
    const baseServiceParams = {
      provider: 'mcp',
      user: { user_id: 'acting-user', role: 'member' },
      tenant: { source: 'explicit', tenant_id: 'acting-tenant' },
    };
    const tools = await registerAndCaptureTools(
      {
        app: makeFakeApp({ '/sessions/:id/stop': { create } }),
        userId: 'acting-user',
        baseServiceParams,
      },
      ['agor_sessions_stop']
    );
    const { cfg, cb } = tools.agor_sessions_stop;
    for (const expectedTaskId of ['', 42, null]) {
      expect(cfg.inputSchema!.safeParse({ sessionId: 'session-1', expectedTaskId }).success).toBe(
        false
      );
    }
    const args = {
      sessionId: 'session-1',
      expectedTaskId: 'original-task',
      reason: 'Update queued',
    };
    expect(cfg.inputSchema!.safeParse(args).success).toBe(true);
    const response = await cb(args);
    expect(JSON.parse(response.content[0].text)).toMatchObject({
      success: false,
      outcome: 'condition_changed',
    });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      { expected_task_id: 'full-original-task', reason: 'Update queued' },
      { ...baseServiceParams, route: { id: 'session-1' } }
    );
    // Omitting the guard retains the existing emergency-stop contract.
    expect(cfg.inputSchema!.safeParse({ sessionId: 'session-1' }).success).toBe(true);
    await cb({ sessionId: 'session-1' });
    expect(create).toHaveBeenLastCalledWith(
      {},
      { ...baseServiceParams, route: { id: 'session-1' } }
    );
  });
});

describe('sessionless MCP context', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('agor_sessions_get_current returns an actionable session-context error', async () => {
    const sessionsGet = vi.fn();
    const app = makeFakeApp({
      sessions: { get: sessionsGet },
    });
    const { agor_sessions_get_current } = await registerAndCaptureHandlers(
      { app, userId: 'user-1' },
      ['agor_sessions_get_current']
    );

    const result = await agor_sessions_get_current({});
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBe(true);
    expect(parsed.error).toMatch(/requires current Agor session context/i);
    expect(parsed.error).toMatch(/X-Agor-Session-Id/);
    expect(parsed.error).toMatch(/\?sessionId=/);
    expect(sessionsGet).not.toHaveBeenCalled();
  }, 30_000);

  it('agor_sessions_spawn returns an actionable session-context error', async () => {
    const spawn = vi.fn();
    const app = makeFakeApp({
      sessions: { spawn },
      '/sessions/:id/prompt': { create: vi.fn() },
    });
    const { agor_sessions_spawn } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_spawn',
    ]);

    const result = await agor_sessions_spawn({ prompt: 'delegate this' });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBe(true);
    expect(parsed.error).toMatch(/requires current Agor session context/i);
    expect(parsed.error).toMatch(/X-Agor-Session-Id/);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('agor_sessions_get_current_context', () => {
  it.each(['agor_sessions_get_current', 'agor_sessions_get_current_context'])(
    '%s metadata recommends omission-first self callbacks and fresh explicit identity',
    async (toolName) => {
      const tools = await registerAndCaptureTools(
        { app: makeFakeApp({}), userId: 'user-1', sessionId: 'sess-current' },
        [toolName]
      );
      const { description } = tools[toolName].cfg;

      expect(description).toMatch(/enableCallback:\s*true/);
      expect(description).toMatch(/omit\s+`?callbackSessionId`?/i);
      expect(description).toMatch(/actual calling session.*cross-branch/i);
      expect(description).toMatch(/fresh call.*session_id.*inherited/i);
      expect(description).toMatch(/only.*intentional authorized alternate destination/i);
    }
  );

  it('returns coherent latest-task Git boundary snapshots', async () => {
    const app = makeFakeApp({
      sessions: {
        get: async () => ({
          session_id: 'sess-current',
          status: 'idle',
          agentic_tool: 'codex',
          tasks: ['task-1'],
          genealogy: { children: [] },
        }),
      },
      users: {
        get: async () => ({ name: 'Alice', email: 'alice@example.com', role: 'member' }),
      },
      tasks: {
        get: async () => ({
          git_state: {
            ref_at_start: 'main',
            sha_at_start: 'start-sha',
            ref_at_end: 'feature',
            sha_at_end: 'end-sha',
          },
        }),
      },
    });
    const tools = await registerAndCaptureTools(
      { app, userId: 'user-1', sessionId: 'sess-current' },
      ['agor_sessions_get_current_context']
    );

    const response = await tools.agor_sessions_get_current_context.cb({
      includeSiblings: false,
    });
    const result = JSON.parse(response.content[0].text);

    expect(result.latest_task_git_start).toEqual({ ref: 'main', sha: 'start-sha' });
    expect(result.latest_task_git_end).toEqual({ ref: 'feature', sha: 'end-sha' });
  });
});

describe('agor_sessions_list', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it.each([
    {},
    { branchId: 'branch-1' },
    { boardId: 'board-1' },
    { branchId: 'branch-1', boardId: 'board-1' },
  ])('preserves totals, continuation and trusted context for optional scope %j', async (scope) => {
    const baseServiceParams = {
      provider: 'rest',
      authenticated: true,
      user: { user_id: 'user-1' },
      tenant: { tenant_id: 'tenant-1' },
    };
    const find = vi.fn(async () => ({
      total: 53,
      limit: 2,
      skip: 2,
      data: [2, 3].map((id) => ({
        session_id: `session-${id}`,
        branch_id: 'branch-1',
        branch_board_id: 'board-1',
        mcp_token: 'must-not-leak',
        tasks: [],
      })),
    }));
    const app = makeFakeApp({
      branches: { get: async () => ({ branch_id: 'branch-1' }) },
      sessions: { find },
    });
    const { agor_sessions_list } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', baseServiceParams },
      ['agor_sessions_list']
    );
    const result = JSON.parse(
      (await agor_sessions_list({ ...scope, limit: 2, offset: 2 })).content[0].text
    );
    expect(result).toMatchObject({ total: 53, limit: 2, offset: 2, hasMore: true, nextOffset: 4 });
    expect(result.data).toHaveLength(2);
    expect(result.data[0]).not.toHaveProperty('mcp_token');
    expect(find).toHaveBeenCalledWith({
      ...baseServiceParams,
      query: {
        $limit: 2,
        $skip: 2,
        $sort: { created_at: -1 },
        archived: false,
        ...(scope.branchId ? { branch_id: scope.branchId } : {}),
        ...(scope.boardId ? { board_id: scope.boardId } : {}),
      },
    });
  });

  it('paginates a complete derived-type scan with the requested envelope, including the last page', async () => {
    const app = makeFakeApp({
      sessions: {
        find: async () => ({
          total: 4,
          limit: 10000,
          skip: 0,
          data: [0, 1, 2, 3].map((id) => ({
            session_id: `session-${id}`,
            tasks: [],
            scheduled_from_branch: id !== 0,
            mcp_token: 'must-not-leak',
          })),
        }),
      },
    });
    const { agor_sessions_list } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_list',
    ]);
    const page = JSON.parse(
      (await agor_sessions_list({ sessionType: 'scheduled', limit: 2, offset: 1, lean: false }))
        .content[0].text
    );
    expect(page).toMatchObject({ total: 3, limit: 2, offset: 1, hasMore: false, nextOffset: null });
    expect(page.data.map((s: { session_id: string }) => s.session_id)).toEqual([
      'session-2',
      'session-3',
    ]);
    expect(page.data[0]).not.toHaveProperty('mcp_token');
  });

  it('fails closed on a truncated derived-type scan rather than claiming an empty or complete result', async () => {
    const find = vi
      .fn()
      .mockResolvedValueOnce({ total: 10001, limit: 10000, skip: 0, data: [] })
      .mockResolvedValueOnce([]);
    const app = makeFakeApp({
      sessions: { find },
    });
    const { agor_sessions_list } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_list',
    ]);
    await expect(agor_sessions_list({ sessionType: 'scheduled' })).rejects.toThrow(
      /Narrow with branchId, boardId/
    );
    // Legacy bare-array adapters supply no evidence that their scan is complete.
    await expect(agor_sessions_list({ sessionType: 'scheduled' })).rejects.toThrow(/complete scan/);
  });

  it('rejects an adapter response larger than the requested page', async () => {
    const app = makeFakeApp({
      sessions: { find: async () => [{ session_id: 'one' }, { session_id: 'two' }] },
    });
    const { agor_sessions_list } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_list',
    ]);
    await expect(agor_sessions_list({ limit: 1 })).rejects.toThrow(
      'exceeded the requested page limit'
    );
  });

  it('accepts the exact derived scan ceiling and the maximum output page', async () => {
    const app = makeFakeApp({
      sessions: {
        find: async () => ({
          total: 10000,
          limit: 10000,
          skip: 0,
          data: Array.from({ length: 10000 }, (_, index) => ({
            session_id: `session-${index}`,
            tasks: [],
          })),
        }),
      },
    });
    const { agor_sessions_list } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_list',
    ]);
    const page = JSON.parse(
      (await agor_sessions_list({ sessionType: 'agent', limit: 100 })).content[0].text
    );
    expect(page).toMatchObject({
      total: 10000,
      limit: 100,
      offset: 0,
      hasMore: true,
      nextOffset: 100,
    });
    expect(page.data).toHaveLength(100);
  });

  it('does not broaden to a global list when the requested branch cannot be authorized', async () => {
    const resolvers = await import('../resolve-ids.js');
    const actualResolvers =
      await vi.importActual<typeof import('../resolve-ids.js')>('../resolve-ids.js');
    const resolver = vi
      .spyOn(resolvers, 'resolveBranchId')
      .mockImplementationOnce(actualResolvers.resolveBranchId);
    const find = vi.fn();
    const get = vi.fn().mockRejectedValue(new Error('Branch not found'));
    const baseServiceParams = { provider: 'rest', tenant: { tenant_id: 'tenant-b' } };
    const app = makeFakeApp({ branches: { get }, sessions: { find } });
    const { agor_sessions_list } = await registerAndCaptureHandlers(
      { app, userId: 'user-b', baseServiceParams },
      ['agor_sessions_list']
    );
    await expect(agor_sessions_list({ branchId: 'tenant-a-branch' })).rejects.toThrow(
      'Branch not found'
    );
    expect(get).toHaveBeenCalledWith('tenant-a-branch', baseServiceParams);
    expect(find).not.toHaveBeenCalled();
    resolver.mockRestore();
  });

  it('enforces branchId filtering even if the sessions service returns broader data', async () => {
    const findCalls: unknown[] = [];
    const app = makeFakeApp({
      branches: { get: async (id: string) => ({ branch_id: id }) },
      sessions: {
        find: async (params: unknown) => {
          findCalls.push(params);
          return {
            total: 2,
            limit: 50,
            skip: 0,
            data: [
              { session_id: 'sess-target', branch_id: 'wt-1', status: 'idle', mcp_token: 'tok1' },
              { session_id: 'sess-other', branch_id: 'wt-2', status: 'idle', mcp_token: 'tok2' },
            ],
          };
        },
      },
    });

    const { agor_sessions_list } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_list']
    );

    await expect(agor_sessions_list({ branchId: 'wt-1' })).rejects.toThrow(
      'outside the requested branch or board scope'
    );
    expect(findCalls[0]).toMatchObject({ query: { branch_id: 'wt-1', archived: false } });
  });

  it('filters boardId using session.branch_board_id instead of legacy sessions.board_id', async () => {
    const findCalls: unknown[] = [];
    const app = makeFakeApp({
      sessions: {
        find: async (params: unknown) => {
          findCalls.push(params);
          return {
            total: 2,
            limit: 10000,
            skip: 0,
            data: [
              {
                session_id: 'sess-on-board',
                branch_id: 'wt-1',
                branch_board_id: 'board-1',
                status: 'idle',
                mcp_token: 'tok1',
              },
              {
                session_id: 'sess-other-board',
                branch_id: 'wt-2',
                branch_board_id: 'board-2',
                status: 'idle',
                mcp_token: 'tok2',
              },
            ],
          };
        },
      },
    });

    const { agor_sessions_list } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_list']
    );

    await expect(agor_sessions_list({ boardId: 'board-1', limit: 10 })).rejects.toThrow(
      'outside the requested branch or board scope'
    );
    expect(findCalls[0]).toMatchObject({
      query: { board_id: 'board-1', archived: false, $limit: 10, $skip: 0 },
    });
  });
});

describe('agor_sessions_get', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('redacts mcp_token from the returned session payload', async () => {
    const app = makeFakeApp({
      sessions: {
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          status: 'idle',
          mcp_token: 'secret-token',
        }),
      },
      '/sessions/:id/mcp-servers': { find: async () => ({ entries: [] }) },
    });

    const { agor_sessions_get } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_get']
    );

    const result = await agor_sessions_get({ sessionId: 'sess-target' });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.session_id).toBe('sess-target');
    expect(parsed).not.toHaveProperty('mcp_token');
  });
});

describe('agor_sessions_create', () => {
  const baseBranch = {
    branch_id: 'wt-1',
    path: '/tmp/wt',
    mcp_server_ids: [],
  };
  const baseUser = {
    user_id: 'user-1',
    unix_username: 'alice',
    default_agentic_config: {
      'claude-code': {
        permissionMode: 'acceptEdits',
        modelConfig: {
          mode: 'alias',
          model: 'claude-sonnet-5', // user default
          effort: 'medium',
        },
      },
    },
  };

  beforeEach(() => {
    vi.doMock('@agor/core/types', async () => {
      const actual = await vi.importActual<Record<string, unknown>>('@agor/core/types');
      return {
        ...actual,
        getDefaultPermissionMode: () => 'acceptEdits',
      };
    });
    vi.doMock('@agor/core/utils/permission-mode-mapper', () => ({
      mapPermissionMode: (m: string) => m,
    }));
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('makes the tool optional in discovery while rejecting invalid explicit choices', async () => {
    const { agor_sessions_create: tool } = await registerAndCaptureTools(
      { app: makeFakeApp({}), userId: 'user-1' },
      ['agor_sessions_create']
    );
    expect(tool.cfg.inputSchema?.safeParse({ branchId: 'wt-1' }).success).toBe(true);
    for (const agenticTool of [null, '', 'unknown', 'claude-code-cli']) {
      expect(tool.cfg.inputSchema?.safeParse({ branchId: 'wt-1', agenticTool }).success).toBe(
        false
      );
    }
    expect(tool.cfg.description).toContain('Prefer omitting agenticTool');
    expect(tool.cfg.description).toContain('If no primary coding agent is set, creation fails');
  });

  it.each(['inline', 'preset', 'workspace_default'] as const)(
    'uses the caller primary tool and leaves %s configuration resolution to the service',
    async (source) => {
      const baseServiceParams = {
        provider: 'mcp',
        tenant: { tenant_id: 'tenant-b' },
        user: { user_id: 'user-b', role: 'member' },
      };
      const getUser = vi.fn(async () => ({
        ...baseUser,
        user_id: 'user-b',
        unix_username: 'bob',
        primary_agentic_tool: 'codex',
        default_agentic_selection: {
          codex: source === 'preset' ? { source, preset_id: 'preset-b' } : { source },
        },
      }));
      const create = vi.fn(async (data: Record<string, unknown>) => ({
        ...data,
        session_id: 'new',
      }));
      const app = makeFakeApp({
        users: { get: getUser },
        branches: { get: async () => baseBranch },
        sessions: {
          create,
          get: async () => ({
            session_id: 'parent',
            branch_id: 'wt-1',
            created_by: 'user-a',
            agentic_tool: 'claude-code',
            genealogy: { children: [] },
          }),
          patch: async () => ({}),
        },
      });
      const { agor_sessions_create } = await registerAndCaptureHandlers(
        { app, userId: 'user-b', sessionId: 'parent', baseServiceParams },
        ['agor_sessions_create']
      );

      await agor_sessions_create({ branchId: 'wt-1' });

      expect(getUser).toHaveBeenCalledWith('user-b', baseServiceParams);
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          agentic_tool: 'codex',
          created_by: 'user-b',
          unix_username: 'bob',
        }),
        baseServiceParams
      );
      const data = create.mock.calls[0][0];
      // No parent config or inline snapshot may bypass user/preset resolution.
      expect(data).not.toHaveProperty('model_config');
      expect(data).not.toHaveProperty('permission_config');
      expect(data).not.toHaveProperty('agentic_tool_preset_id');
    }
  );

  it.each([undefined, null, 'claude-code-cli'])(
    'fails before creation when the omitted tool has no usable saved preference (%s)',
    async (primaryAgenticTool) => {
      const getBranch = vi.fn();
      const create = vi.fn();
      const app = makeFakeApp({
        users: { get: async () => ({ ...baseUser, primary_agentic_tool: primaryAgenticTool }) },
        branches: { get: getBranch },
        sessions: { create },
      });
      const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
        'agor_sessions_create',
      ]);

      await expect(agor_sessions_create({ branchId: 'wt-1' })).rejects.toThrow(
        'No primary coding agent is set. Specify agenticTool'
      );
      expect(getBranch).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  );

  it.each([
    { primaryAgenticTool: undefined, agenticTool: 'codex' },
    { primaryAgenticTool: 'gemini', agenticTool: 'codex' },
    { primaryAgenticTool: 'codex', agenticTool: undefined },
  ])(
    'honors model overrides with primary $primaryAgenticTool and explicit tool $agenticTool',
    async ({ primaryAgenticTool, agenticTool }) => {
      const create = vi.fn(async (data: Record<string, unknown>) => ({
        ...data,
        session_id: 'new',
      }));
      const app = makeFakeApp({
        users: { get: async () => ({ ...baseUser, primary_agentic_tool: primaryAgenticTool }) },
        branches: { get: async () => baseBranch },
        sessions: { create },
      });
      const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
        'agor_sessions_create',
      ]);
      await agor_sessions_create({
        branchId: 'wt-1',
        agenticTool,
        modelConfig: 'gpt-5.4',
      });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ agentic_tool: 'codex', model_config: { model: 'gpt-5.4' } }),
        expect.anything()
      );
    }
  );

  it('does not retry a foreign-tenant user lookup without the caller tenant context', async () => {
    const baseServiceParams = { provider: 'mcp', tenant: { tenant_id: 'tenant-b' } };
    const get = vi.fn(async (_id: string, params: unknown) => {
      if (params === baseServiceParams) throw new Error('User not found');
      return { ...baseUser, primary_agentic_tool: 'codex' };
    });
    const create = vi.fn();
    const app = makeFakeApp({ users: { get }, sessions: { create } });
    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', baseServiceParams },
      ['agor_sessions_create']
    );

    await expect(agor_sessions_create({ branchId: 'wt-1' })).rejects.toThrow('User not found');
    expect(get).toHaveBeenCalledExactlyOnceWith('user-1', baseServiceParams);
    expect(create).not.toHaveBeenCalled();
  });

  it('preserves service policy rejection for an implicitly selected disabled tool', async () => {
    const create = vi.fn(async () => {
      throw new Error('codex is disabled for this workspace');
    });
    const app = makeFakeApp({
      users: { get: async () => ({ ...baseUser, primary_agentic_tool: 'codex' }) },
      branches: { get: async () => baseBranch },
      sessions: { create },
    });
    const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_create',
    ]);

    await expect(agor_sessions_create({ branchId: 'wt-1' })).rejects.toThrow(
      'codex is disabled for this workspace'
    );
    expect(create).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'transports explicit Codex plugin preference %s on create',
    async (codexIncludePlugins) => {
      const create = vi.fn(async (data: Record<string, unknown>) => ({
        ...data,
        session_id: 'new',
      }));
      const app = makeFakeApp({
        users: { get: async () => baseUser },
        branches: { get: async () => baseBranch },
        sessions: { create },
      });
      const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
        'agor_sessions_create',
      ]);
      await agor_sessions_create({ branchId: 'wt-1', agenticTool: 'codex', codexIncludePlugins });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          permission_config: { codex: { includePlugins: codexIncludePlugins } },
        }),
        expect.anything()
      );
    }
  );

  it('threads explicit modelConfig through to session.model_config (Bug 2)', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return {
            session_id: 'sess-new',
            mcp_token: 'secret-token',
            ...(data as Record<string, unknown>),
          };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: [] },
        }),
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      modelConfig: { model: 'claude-opus-4-6', mode: 'alias', effort: 'max' },
    });

    expect(sessionCreates).toHaveLength(1);
    const created = sessionCreates[0] as Record<string, any>;
    expect(created.model_config).toEqual({
      model: 'claude-opus-4-6',
      mode: 'alias',
      effort: 'max',
    });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.session).not.toHaveProperty('mcp_token');
  });

  it('accepts effort: xhigh and threads it through to session.model_config', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return {
            session_id: 'sess-xhigh',
            mcp_token: 'secret-token',
            ...(data as Record<string, unknown>),
          };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: [] },
        }),
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      modelConfig: { model: 'claude-sonnet-5', mode: 'alias', effort: 'xhigh' },
    });

    expect(sessionCreates).toHaveLength(1);
    const created = sessionCreates[0] as Record<string, any>;
    expect(created.model_config.effort).toBe('xhigh');
  });

  it('attributes sessions to the acting MCP user and leaves their defaults for the sessions service', async () => {
    const sessionCreates: unknown[] = [];
    const baseServiceParams = {
      authenticated: true,
      provider: 'mcp',
      user: { user_id: 'user-b', role: 'member' },
    };
    const actingUser = {
      user_id: 'user-b',
      unix_username: 'bob',
      default_agentic_config: {
        'claude-code': {
          permissionMode: 'acceptEdits',
          modelConfig: { model: 'claude-sonnet-5', mode: 'alias', effort: 'high' },
        },
      },
    };
    const app = makeFakeApp({
      users: {
        get: vi.fn(async (id: string) => {
          expect(id).toBe('user-b');
          return actingUser;
        }),
      },
      branches: {
        get: vi.fn(async (_id: string, params: unknown) => {
          expect(params).toBe(baseServiceParams);
          return { ...baseBranch, branch_id: 'wt-1', mcp_server_ids: [] };
        }),
      },
      sessions: {
        create: vi.fn(async (data: unknown, params: unknown) => {
          expect(params).toBe(baseServiceParams);
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        }),
        get: vi.fn(async (id: string, params: unknown) => {
          expect(params).toBe(baseServiceParams);
          return {
            session_id: id,
            branch_id: 'wt-1',
            created_by: 'user-a',
            unix_username: 'alice',
            model_config: { model: 'claude-parent' },
            permission_config: { mode: 'ask' },
            genealogy: { children: [] },
          };
        }),
        patch: vi.fn(async () => ({})),
      },
      '/sessions/:id/mcp-servers': { create: vi.fn(async () => ({})) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-b', sessionId: 'sess-owned-by-a', baseServiceParams },
      ['agor_sessions_create']
    );

    await agor_sessions_create({ branchId: 'wt-1', agenticTool: 'claude-code' });

    expect(sessionCreates).toHaveLength(1);
    const created = sessionCreates[0] as Record<string, any>;
    expect(created.created_by).toBe('user-b');
    expect(created.unix_username).toBe('bob');
    expect(created).not.toHaveProperty('permission_config');
    expect(created).not.toHaveProperty('model_config');
  });

  it('does not snapshot user defaults before the sessions service materializes them', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: [] },
        }),
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      // no modelConfig
    });

    const created = sessionCreates[0] as Record<string, any>;
    expect(created).not.toHaveProperty('permission_config');
    expect(created).not.toHaveProperty('model_config');
  });

  it.each([[['short-id-1', 'short-id-2']], [[]], [undefined]])(
    'passes explicit/empty/omitted MCP selection %j to atomic create',
    async (mcpServerIds) => {
      const create = vi.fn(async (data: unknown) => ({
        session_id: 'sess-new',
        ...(data as object),
      }));
      const app = makeFakeApp({
        users: { get: async () => baseUser },
        branches: { get: async () => ({ ...baseBranch, mcp_server_ids: ['stale-default'] }) },
        sessions: { create },
      });
      const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
        'agor_sessions_create',
      ]);
      await agor_sessions_create({ branchId: 'wt-1', agenticTool: 'claude-code', mcpServerIds });
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          mcpServerIds: mcpServerIds?.map((id) => `full-${id}`),
        }),
        expect.anything()
      );
    }
  );

  it('propagates atomic explicit attachment failure without prompting', async () => {
    const prompt = vi.fn();
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async () => {
          throw new Error('MCP selection rejected');
        },
      },
      '/sessions/:id/prompt': { create: prompt },
    });
    const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_create',
    ]);
    await expect(
      agor_sessions_create({
        branchId: 'wt-1',
        agenticTool: 'claude-code',
        mcpServerIds: ['short-id-1'],
        initialPrompt: 'hello',
      })
    ).rejects.toThrow('MCP selection rejected');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('surfaces the service warning for missing inherited defaults without leaking IDs', async () => {
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, mcp_server_ids: ['stale-default'] }) },
      sessions: { create: async () => ({ session_id: 'sess-new', mcp_defaults_skipped: 1 }) },
    });
    const { agor_sessions_create } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_create',
    ]);
    const result = await agor_sessions_create({ branchId: 'wt-1', agenticTool: 'claude-code' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.mcp_defaults_skipped).toBe(1);
    expect(parsed.note).toContain('Warning: 1 unavailable default MCP server');
    expect(result.content[0].text).not.toContain('stale-default');
  });

  it('auto-links to calling session when ctx.sessionId is set', async () => {
    const patchCalls: Array<{ id: unknown; data: unknown }> = [];
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: ['existing-child'] },
        }),
        patch: async (id: unknown, data: unknown) => {
          patchCalls.push({ id, data });
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      enableCallback: true,
    });

    // New session genealogy should reference the calling session as parent
    const created = sessionCreates[0] as Record<string, any>;
    expect(created.genealogy.parent_session_id).toBe('sess-caller');
    expect(created.callback_config).toMatchObject({
      enabled: true,
      callback_session_id: 'sess-caller',
      callback_mode: 'persistent',
    });

    // Parent's children list should be updated to include the new session
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0].id).toBe('sess-caller');
    const patchData = patchCalls[0].data as Record<string, any>;
    expect(patchData.genealogy.children).toContain('sess-new');
    expect(patchData.genealogy.children).toContain('existing-child');

    // Note in response should mention the parent link
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.note).toContain('sess-caller');
  });

  it('rejects a default callback target the caller cannot prompt', async () => {
    const { ensureCanPromptTargetSession } = await import('../../utils/branch-authorization.js');
    vi.mocked(ensureCanPromptTargetSession).mockRejectedValueOnce(
      new Error('Prompt permission required')
    );
    const sessionCreate = vi.fn();
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: { create: sessionCreate },
    });
    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-view-only' },
      ['agor_sessions_create']
    );

    await expect(
      agor_sessions_create({
        branchId: 'wt-1',
        agenticTool: 'claude-code',
        enableCallback: true,
      })
    ).rejects.toThrow('Prompt permission required');
    expect(ensureCanPromptTargetSession).toHaveBeenCalledWith(
      'sess-view-only',
      'user-1',
      app,
      expect.anything()
    );
    expect(sessionCreate).not.toHaveBeenCalled();
  });

  it('does not set parent_session_id when called without session context', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        patch: async (id: unknown, data: unknown) => {
          patchCalls.push({ id, data });
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1' }, // no sessionId
      ['agor_sessions_create']
    );

    await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
    });

    const created = sessionCreates[0] as Record<string, any>;
    expect(created.genealogy.parent_session_id).toBeUndefined();
    expect(created.callback_config).toBeUndefined();
    expect(patchCalls).toHaveLength(0);
  });

  it('respects explicit parentSessionId when provided', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: Array<{ id: unknown; data: unknown }> = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: [] },
        }),
        patch: async (id: unknown, data: unknown) => {
          patchCalls.push({ id, data });
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      parentSessionId: 'sess-explicit-parent',
    });

    const created = sessionCreates[0] as Record<string, any>;
    // Explicit value overrides ctx.sessionId
    expect(created.genealogy.parent_session_id).toBe('sess-explicit-parent');
    expect(patchCalls[0].id).toBe('sess-explicit-parent');
  });

  it('creates root session (no parent) when parentSessionId: null is passed', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        // null inspects the calling session to decide cross-branch provenance;
        // here the caller shares the target branch, so it stays fully unlinked.
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: [] },
        }),
        patch: async (...args: unknown[]) => {
          patchCalls.push(args);
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      parentSessionId: null,
    });

    const created = sessionCreates[0] as Record<string, any>;
    expect(created.genealogy.parent_session_id).toBeUndefined();
    // No patch to update a parent's children list
    expect(patchCalls).toHaveLength(0);
  });

  // Regression: an orchestrator that opts out of same-branch genealogy with
  // `parentSessionId: null` while still requesting a callback to itself created
  // a session that carried `callback_config` but NO durable `remote_create`
  // relationship. The remote branch's link/unlink toggle (which reads
  // callback_config / as_target) rendered, but the parent SessionTree — which
  // projects surrogates from the source session's `remote_relationships` — had
  // no edge to show, so the child was invisible upstream.
  it('records a remote_create relationship for parentSessionId: null cross-branch with a callback', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, branch_id: 'wt-target' }) },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-caller',
          genealogy: { children: [] },
        }),
        patch: async (...args: unknown[]) => {
          patchCalls.push(args);
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-target',
      agenticTool: 'claude-code',
      parentSessionId: null,
      enableCallback: true,
    });

    const created = sessionCreates[0] as Record<string, any>;
    // Genealogy opt-out is preserved: no same-branch parent, no parent patch.
    expect(created.genealogy.parent_session_id).toBeUndefined();
    expect(patchCalls).toHaveLength(0);
    // But the durable cross-branch provenance edge IS recorded so the
    // orchestrator's SessionTree can surface the child.
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remoteRelationship).toMatchObject({
      source_session_id: 'sess-caller',
      target_session_id: 'sess-new',
      relationship_type: 'remote_create',
      callback_enabled: true,
      callback_session_id: 'sess-caller',
    });
  });

  // Provenance (who created the child) is the CALLING session, not the callback
  // target (where completion is routed). Caller A creates the child and routes
  // callbacks to a different session B: the remote_create source must be A,
  // while the callback endpoint records B.
  it('attributes remote_create provenance to the caller, not the callback target', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, branch_id: 'wt-target' }) },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        // The caller (sess-A) lives in a different branch than the target.
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-caller',
          genealogy: { children: [] },
        }),
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-A' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-target',
      agenticTool: 'claude-code',
      parentSessionId: null,
      callbackSessionId: 'sess-B',
    });

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remoteRelationship).toMatchObject({
      source_session_id: 'sess-A', // the creator, NOT sess-B
      target_session_id: 'sess-new',
      relationship_type: 'remote_create',
      callback_session_id: 'sess-B', // routing endpoint
    });
  });

  // With no calling-session context there is no creator to attribute, so no
  // provenance edge is written even when an explicit cross-branch callback
  // target is supplied. Completion routing (callback_config) is still recorded.
  it('records no remote_create relationship when there is no calling session', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, branch_id: 'wt-target' }) },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1' }, // no sessionId
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-target',
      agenticTool: 'claude-code',
      callbackSessionId: 'sess-B',
    });

    const created = sessionCreates[0] as Record<string, any>;
    // Routing is still set up so completion is delivered...
    expect(created.callback_config).toMatchObject({
      enabled: true,
      callback_session_id: 'sess-B',
    });
    // ...but there is no creator, so no provenance edge.
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remoteRelationship).toBeUndefined();
  });

  // parentSessionId: null with a same-branch callback target is an intentional
  // unlinked root: no genealogy parent AND no cross-branch provenance edge.
  it('records no remote_create relationship for a same-branch callback target', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch }, // branch_id 'wt-1'
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1', // caller shares the target branch
          genealogy: { children: [] },
        }),
        patch: async (...args: unknown[]) => {
          patchCalls.push(args);
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      parentSessionId: null,
      enableCallback: true,
    });

    const created = sessionCreates[0] as Record<string, any>;
    expect(created.genealogy.parent_session_id).toBeUndefined();
    expect(patchCalls).toHaveLength(0);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remoteRelationship).toBeUndefined();
  });

  // A same-branch genealogy parent with an explicit cross-branch callback
  // target: the creator is local (genealogy handles it), so no remote_create
  // edge is written — the callback target is routing only.
  it('records no remote_create relationship when the caller shares the branch but routes callbacks cross-branch', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => baseBranch }, // branch_id 'wt-1'
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1', // caller shares the target branch → genealogy parent
          genealogy: { children: [] },
        }),
        patch: async (...args: unknown[]) => {
          patchCalls.push(args);
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      callbackSessionId: 'sess-B', // cross-branch routing target
    });

    const created = sessionCreates[0] as Record<string, any>;
    // Same-branch genealogy parent is established (omitted parentSessionId).
    expect(created.genealogy.parent_session_id).toBe('sess-caller');
    expect(patchCalls).toHaveLength(1);
    // No remote provenance edge — the creator is local.
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remoteRelationship).toBeUndefined();
  });

  // Genealogy and provenance are orthogonal and can coexist: a cross-branch
  // caller assigns a valid same-target-branch genealogy parent. The child gets
  // BOTH the local genealogy parent AND a remote_create edge sourced from the
  // cross-branch caller.
  it('records both genealogy parent and remote_create edge for a cross-branch caller with an explicit parent', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: Array<{ id: unknown; data: unknown }> = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, branch_id: 'wt-target' }) },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        // The explicit parent lives in the target branch; the caller (sess-A)
        // lives in a different branch.
        get: async (id: string) => ({
          session_id: id,
          branch_id: id === 'sess-A' ? 'wt-caller' : 'wt-target',
          genealogy: { children: [] },
        }),
        patch: async (id: unknown, data: unknown) => {
          patchCalls.push({ id, data });
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-A' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-target',
      agenticTool: 'claude-code',
      parentSessionId: 'sess-parent',
    });

    const created = sessionCreates[0] as Record<string, any>;
    // Local genealogy parent is honored...
    expect(created.genealogy.parent_session_id).toBe('sess-parent');
    expect(patchCalls[0].id).toBe('sess-parent');
    // ...AND the cross-branch caller is recorded as the remote creator.
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.remoteRelationship).toMatchObject({
      source_session_id: 'sess-A',
      target_session_id: 'sess-new',
      relationship_type: 'remote_create',
    });
  });

  it('does not auto-link to the calling session when creating in a different branch', async () => {
    const sessionCreates: unknown[] = [];
    const patchCalls: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, branch_id: 'wt-target' }) },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-caller',
          genealogy: { children: ['existing-child'] },
        }),
        patch: async (...args: unknown[]) => {
          patchCalls.push(args);
          return {};
        },
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    const result = await agor_sessions_create({
      branchId: 'wt-target',
      agenticTool: 'claude-code',
    });

    const created = sessionCreates[0] as Record<string, any>;
    expect(created.genealogy.parent_session_id).toBeUndefined();
    expect(created.callback_config).toMatchObject({
      enabled: false,
      callback_session_id: 'sess-caller',
      callback_created_by: 'user-1',
    });
    expect(patchCalls).toHaveLength(0);

    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.note).toContain('target branch differs');
    expect(parsed.remoteRelationship).toMatchObject({
      source_session_id: 'sess-caller',
      target_session_id: 'sess-new',
      relationship_type: 'remote_create',
      callback_enabled: false,
      callback_session_id: 'sess-caller',
    });
  });

  it('enables remote relationship callbacks using the source session as fallback target', async () => {
    const patchCalls: unknown[] = [];
    const getCalls: string[] = [];
    const app = makeFakeApp({
      sessions: {
        get: async (id: string) => {
          getCalls.push(id);
          return {
            session_id: id,
            branch_id: id === 'sess-source' ? 'wt-source' : 'wt-target',
            callback_config: {},
          };
        },
        patch: async (...args: unknown[]) => {
          patchCalls.push(args);
          return {};
        },
      },
    });

    const { agor_session_relationships_set_callback } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_session_relationships_set_callback']
    );

    await agor_session_relationships_set_callback({
      relationshipId: 'rel-1',
      callbackEnabled: true,
    });

    expect(getCalls).toEqual(['sess-source', 'sess-target']);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toMatchObject([
      'sess-target',
      {
        callback_config: {
          enabled: true,
          callback_session_id: 'sess-source',
        },
      },
      {
        _skipRelationshipCallbackSync: true,
      },
    ]);
  });

  it('rejects explicit parentSessionId from a different branch', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: { get: async () => baseUser },
      branches: { get: async () => ({ ...baseBranch, branch_id: 'wt-target' }) },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-other',
          genealogy: { children: [] },
        }),
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });

    const { agor_sessions_create } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );

    await expect(
      agor_sessions_create({
        branchId: 'wt-target',
        agenticTool: 'claude-code',
        parentSessionId: 'sess-explicit-parent',
      })
    ).rejects.toThrow(/target branch/i);
    expect(sessionCreates).toHaveLength(0);
  });
});

describe('agor_sessions_spawn', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('threads modelConfig into SpawnConfig (Bug 2)', async () => {
    const spawnCalls: Array<{ id: string; data: any }> = [];
    const app = makeFakeApp({
      sessions: {
        spawn: async (id: string, data: any) => {
          spawnCalls.push({ id, data });
          return {
            session_id: 'sess-child',
            permission_config: { mode: 'acceptEdits' },
          };
        },
      },
      '/sessions/:id/prompt': {
        // Returns a Task-shaped object — the route returns the entity directly.
        create: async () => ({ task_id: 't1', status: 'running' }),
      },
    });

    const { agor_sessions_spawn } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-parent' },
      ['agor_sessions_spawn']
    );

    await agor_sessions_spawn({
      prompt: 'do the thing',
      modelConfig: { model: 'claude-opus-4-6', effort: 'high' },
    });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].data.modelConfig).toEqual({
      model: 'claude-opus-4-6',
      effort: 'high',
    });
  });

  it('threads provider through SpawnConfig.modelConfig (OpenCode)', async () => {
    const spawnCalls: Array<{ id: string; data: any }> = [];
    const app = makeFakeApp({
      sessions: {
        spawn: async (id: string, data: any) => {
          spawnCalls.push({ id, data });
          return {
            session_id: 'sess-child',
            permission_config: { mode: 'acceptEdits' },
          };
        },
      },
      '/sessions/:id/prompt': {
        // Returns a Task-shaped object — the route returns the entity directly.
        create: async () => ({ task_id: 't1', status: 'running' }),
      },
    });

    const { agor_sessions_spawn } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-parent' },
      ['agor_sessions_spawn']
    );

    await agor_sessions_spawn({
      prompt: 'do the thing',
      modelConfig: { model: 'claude-sonnet-5', provider: 'anthropic' },
    });

    // Regression guard: without `provider` on SpawnConfig, Zod-validated input
    // would reach the spawn service with provider set, but the service's merge
    // would drop it (or TS would reject the field). This asserts the full
    // shape survives the MCP → service boundary.
    expect(spawnCalls[0].data.modelConfig).toEqual({
      model: 'claude-sonnet-5',
      provider: 'anthropic',
    });
  });
});

describe('agor_sessions_prompt (subsession mode)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('threads modelConfig into SpawnConfig when mode="subsession"', async () => {
    const spawnCalls: Array<{ id: string; data: any }> = [];
    const app = makeFakeApp({
      sessions: {
        spawn: async (id: string, data: any) => {
          spawnCalls.push({ id, data });
          return {
            session_id: 'sess-sub',
            permission_config: { mode: 'acceptEdits' },
          };
        },
      },
      '/sessions/:id/prompt': {
        // Returns a Task-shaped object — the route returns the entity directly.
        create: async () => ({ task_id: 't1', status: 'running' }),
      },
    });

    const { agor_sessions_prompt } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_prompt']
    );

    await agor_sessions_prompt({
      sessionId: 'sess-target',
      prompt: 'delegated work',
      mode: 'subsession',
      modelConfig: { model: 'claude-opus-4-6', effort: 'max', provider: 'anthropic' },
    });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].id).toBe('sess-target');
    expect(spawnCalls[0].data.modelConfig).toEqual({
      model: 'claude-opus-4-6',
      effort: 'max',
      provider: 'anthropic',
    });
  });
});

describe('agor_sessions_prompt task callback', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('binds callback:true to trusted calling session context', async () => {
    const promptCalls: any[] = [];
    const app = makeFakeApp({
      '/sessions/:id/prompt': {
        create: async (...args: unknown[]) => {
          promptCalls.push(args);
          return { task_id: 'task-1', status: 'queued', queue_position: 1 };
        },
      },
    });
    const { agor_sessions_prompt } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_prompt']
    );

    await agor_sessions_prompt({
      sessionId: 'sess-target',
      prompt: 'continue exactly this task',
      mode: 'continue',
      callback: true,
    });

    expect(promptCalls[0][0]).toMatchObject({ metadata: { system_authored: true } });
    expect(promptCalls[0][1]).toMatchObject({
      provider: undefined,
      route: { id: 'sess-target' },
      _taskCompletionCallback: {
        target_session_id: 'sess-caller',
        requested_from_session_id: 'sess-caller',
        requested_by_user_id: 'user-1',
      },
    });
    const { ensureCanPromptTargetSession } = await import('../../utils/branch-authorization.js');
    expect(ensureCanPromptTargetSession).toHaveBeenCalledWith(
      'sess-caller',
      'user-1',
      app,
      expect.anything()
    );
  });

  it('carries the trusted provenance stamp through to the admitted metadata', async () => {
    const stamp = {
      authenticated_by: 'session_token',
      origin_user_id: 'user-1',
      origin_user_label: 'user@example.test',
      origin_session_id: 'sess-caller',
      origin_branch_id: 'branch-caller',
      origin_agentic_tool: 'claude-code',
    } as const;
    const promptCalls: any[] = [];
    const app = makeFakeApp({
      '/sessions/:id/prompt': {
        create: async (...args: unknown[]) => {
          promptCalls.push(args);
          return { task_id: 'task-1', status: 'running' };
        },
      },
    });
    const { agor_sessions_prompt } = await registerAndCaptureHandlers(
      {
        app,
        userId: 'user-1',
        sessionId: 'sess-caller',
        baseServiceParams: { provider: 'mcp', _promptProvenance: stamp },
      },
      ['agor_sessions_prompt']
    );

    await agor_sessions_prompt({
      sessionId: 'sess-target',
      prompt: 'continue exactly this task',
      mode: 'continue',
    });

    const [data, params] = promptCalls[0];
    expect(params.provider).toBeUndefined();
    expect(params._promptProvenance).toEqual({
      ...stamp,
      tool: 'agor_sessions_prompt',
      mode: 'continue',
    });

    // What the prompt route admits from exactly these params.
    const { resolvePromptProvenance } = await import('../../utils/prompt-provenance.js');
    const admitted = resolvePromptProvenance({
      stamp: params._promptProvenance,
      body: data.prompt,
      escapedSentinels: 0,
    });
    expect(admitted.metadata).toMatchObject({
      authenticated_by: 'session_token',
      origin_session_id: 'sess-caller',
      origin_user_id: 'user-1',
      tool: 'agor_sessions_prompt',
      mode: 'continue',
    });
    expect(admitted.prompt.endsWith('continue exactly this task')).toBe(true);
  });

  it('rejects callback:true when the caller cannot prompt its callback session', async () => {
    const { ensureCanPromptTargetSession } = await import('../../utils/branch-authorization.js');
    vi.mocked(ensureCanPromptTargetSession).mockRejectedValueOnce(
      new Error('Prompt permission required')
    );
    const promptCreate = vi.fn();
    const app = makeFakeApp({ '/sessions/:id/prompt': { create: promptCreate } });
    const { agor_sessions_prompt } = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-view-only' },
      ['agor_sessions_prompt']
    );

    await expect(
      agor_sessions_prompt({
        sessionId: 'sess-target',
        prompt: 'continue',
        mode: 'continue',
        callback: true,
      })
    ).rejects.toThrow('Prompt permission required');
    expect(promptCreate).not.toHaveBeenCalled();
  });

  it('rejects callback:true without current session context', async () => {
    const promptCreate = vi.fn();
    const app = makeFakeApp({ '/sessions/:id/prompt': { create: promptCreate } });
    const { agor_sessions_prompt } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_prompt',
    ]);

    const result = await agor_sessions_prompt({
      sessionId: 'sess-target',
      prompt: 'continue',
      mode: 'continue',
      callback: true,
    });

    expect(result.isError).toBe(true);
    expect(promptCreate).not.toHaveBeenCalled();
  });
});

describe('MCP session input validation clarity', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('rejects missing required ids with field-specific messages', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_get']
    );

    const result = tools.agor_sessions_get.cfg.inputSchema!.safeParse({});

    expect(result.success).toBe(false);
    expect(String(result.error?.message)).toMatch(/sessionId is required and must be a string/);
  });

  it('rejects empty required prompts and optional titles when provided', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_prompt']
    );

    const emptyPrompt = tools.agor_sessions_prompt.cfg.inputSchema!.safeParse({
      sessionId: 'sess-target',
      mode: 'continue',
      prompt: '',
    });
    expect(emptyPrompt.success).toBe(false);
    expect(String(emptyPrompt.error?.message)).toMatch(/prompt cannot be empty/);

    const emptyTitle = tools.agor_sessions_prompt.cfg.inputSchema!.safeParse({
      sessionId: 'sess-target',
      mode: 'fork',
      prompt: 'do work',
      title: '',
    });
    expect(emptyTitle.success).toBe(false);
    expect(String(emptyTitle.error?.message)).toMatch(/title cannot be empty/);
  });

  it('rejects invalid pagination limits before handlers run', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_list']
    );

    const result = tools.agor_sessions_list.cfg.inputSchema!.safeParse({ limit: 0 });

    expect(result.success).toBe(false);
    expect(String(result.error?.message)).toMatch(/limit must be greater than 0/);
    const schema = tools.agor_sessions_list.cfg.inputSchema!;
    expect(schema.parse({})).toMatchObject({ limit: 25, offset: 0 });
    expect(schema.safeParse({ limit: 100 }).success).toBe(true);
    for (const invalid of [
      { limit: 101 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: 0.5 },
      { branchId: '' },
      { boardId: null },
    ]) {
      expect(schema.safeParse(invalid).success).toBe(false);
    }
  });
});

describe('modelConfig schema (string shorthand coercion)', () => {
  // The MCP-tool boundary historically required `modelConfig` as a structured
  // `{ mode, model, effort, advisorModel, provider }` object. Several MCP
  // clients silently mangle nested objects in tool args, and asking an agent to
  // construct that shape just to pin a model is hostile UX. We now accept either
  // form. The schema validates the union without transforming (so `toJSONSchema`
  // works); handlers normalize the string form to `{ model: <id> }` internally.
  it('accepts a plain string for modelConfig', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );
    const schema = tools.agor_sessions_create.cfg.inputSchema!;

    const parsed = schema.parse({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      modelConfig: 'claude-opus-4-6',
    }) as Record<string, unknown>;

    // Schema validates but does NOT transform — coercion happens in handlers
    // so the JSON Schema export (used by `agor_get_tool_details`)
    // doesn't blow up on a Zod transform.
    expect(parsed.modelConfig).toBe('claude-opus-4-6');
  });

  it('passes through the full object form unchanged', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );
    const schema = tools.agor_sessions_create.cfg.inputSchema!;

    const parsed = schema.parse({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      modelConfig: { mode: 'alias', model: 'claude-sonnet-5', effort: 'high' },
    }) as Record<string, unknown>;

    expect(parsed.modelConfig).toEqual({
      mode: 'alias',
      model: 'claude-sonnet-5',
      effort: 'high',
    });
  });

  it('rejects an empty string (would otherwise silently fall through to user default)', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );
    const schema = tools.agor_sessions_create.cfg.inputSchema!;

    expect(() =>
      schema.parse({
        branchId: 'wt-1',
        agenticTool: 'claude-code',
        modelConfig: '',
      })
    ).toThrow();
  });

  it('end-to-end: string modelConfig reaches session.model_config.model', async () => {
    const sessionCreates: unknown[] = [];
    const app = makeFakeApp({
      users: {
        get: async () => ({
          user_id: 'user-1',
          unix_username: 'alice',
          default_agentic_config: {},
        }),
      },
      branches: {
        get: async () => ({ branch_id: 'wt-1', path: '/tmp/wt', mcp_server_ids: [] }),
      },
      sessions: {
        create: async (data: unknown) => {
          sessionCreates.push(data);
          return { session_id: 'sess-new', ...(data as Record<string, unknown>) };
        },
        get: async (id: string) => ({
          session_id: id,
          branch_id: 'wt-1',
          genealogy: { children: [] },
        }),
        patch: async () => ({}),
      },
      '/sessions/:id/mcp-servers': { create: async () => ({}) },
    });
    vi.doMock('@agor/core/git/exec', () => ({
      getGitState: async () => 'sha',
      getCurrentBranch: async () => 'main',
    }));
    vi.doMock('@agor/core/types', async () => {
      const actual = await vi.importActual<Record<string, unknown>>('@agor/core/types');
      return { ...actual, getDefaultPermissionMode: () => 'acceptEdits' };
    });
    vi.doMock('@agor/core/utils/permission-mode-mapper', () => ({
      mapPermissionMode: (m: string) => m,
    }));

    const tools = await registerAndCaptureTools(
      { app, userId: 'user-1', sessionId: 'sess-caller' },
      ['agor_sessions_create']
    );
    const schema = tools.agor_sessions_create.cfg.inputSchema!;

    // Parse with Zod (string → object), then dispatch to handler
    const parsed = schema.parse({
      branchId: 'wt-1',
      agenticTool: 'claude-code',
      modelConfig: 'claude-opus-4-6',
    }) as Record<string, unknown>;
    await tools.agor_sessions_create.cb(parsed);

    expect(sessionCreates).toHaveLength(1);
    const created = sessionCreates[0] as Record<string, any>;
    expect(created.model_config.model).toBe('claude-opus-4-6');
    expect(created.model_config).toEqual({ model: 'claude-opus-4-6' });
  });
});

describe('agor_models_list', () => {
  it('returns model registries grouped by agenticTool', async () => {
    const { agor_models_list } = await registerAndCaptureHandlers(
      { app: {}, userId: 'user-1', sessionId: 'sess-1' },
      ['agor_models_list']
    );

    const result = await agor_models_list({});
    const parsed = JSON.parse(result.content[0].text);

    expect(Object.keys(parsed)).toEqual(AGENTIC_TOOL_NAMES);

    expect(parsed['claude-code'].default).toBe('claude-sonnet-5-6');
    expect(Array.isArray(parsed['claude-code'].models)).toBe(true);
    expect(parsed['claude-code'].models[0]).toMatchObject({
      id: expect.any(String),
      displayName: expect.any(String),
    });

    // Sanity: the canonical aliases an agent would want to pin should be discoverable
    const claudeIds = parsed['claude-code'].models.map((m: { id: string }) => m.id);
    expect(claudeIds).toContain('claude-opus-4-6');
    expect(claudeIds).toContain('claude-opus-5-6');
    expect(claudeIds).toContain('claude-sonnet-5-6');
    expect(claudeIds).toContain('claude-sonnet-5-5');
    expect(claudeIds).toContain('claude-sonnet-5');
    expect(parsed.opencode).toMatchObject({
      default: null,
      models: [],
      note: expect.stringContaining('provider-specific'),
    });
  });

  it('filters to a single agenticTool when requested', async () => {
    const { agor_models_list } = await registerAndCaptureHandlers(
      { app: {}, userId: 'user-1', sessionId: 'sess-1' },
      ['agor_models_list']
    );

    const result = await agor_models_list({ agenticTool: 'codex' });
    const parsed = JSON.parse(result.content[0].text);

    expect(Object.keys(parsed)).toEqual(['codex']);
    expect(parsed.codex.models.length).toBeGreaterThan(0);
    expect(parsed.codex.models[0]).toMatchObject({
      id: expect.any(String),
      displayName: expect.any(String),
      description: expect.any(String),
    });
    expect(parsed.codex.note).toContain('omit modelConfig');

    const codexIds = parsed.codex.models.map((m: { id: string }) => m.id);
    expect(parsed.codex.default).toBe('gpt-6.3-astra');
    expect(codexIds.slice(0, 9)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-6.1-terra',
      'gpt-5.6-terra',
    ]);
    expect(codexIds).toContain('gpt-5.5');
    expect(codexIds).toContain('gpt-5.4-mini');
    expect(codexIds).toContain('gpt-5.4');
    expect(codexIds).not.toContain('gpt-5-codex');
    expect(
      parsed.codex.models.find((model: { id: string }) => model.id === 'gpt-5.5')
    ).toMatchObject({
      status: 'known',
      availability: 'provider-dependent',
    });
  });
});

describe('inputSchema → JSON Schema conversion (MCP discovery)', () => {
  it('accepts every active tool and rejects historical tools on session creation boundaries', async () => {
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-1' },
      ['agor_sessions_create', 'agor_sessions_spawn', 'agor_sessions_prompt', 'agor_models_list']
    );

    for (const agenticTool of AGENTIC_TOOL_NAMES) {
      expect(
        tools.agor_sessions_create.cfg.inputSchema!.safeParse({
          branchId: 'branch-1',
          agenticTool,
        }).success
      ).toBe(true);
      expect(
        tools.agor_sessions_spawn.cfg.inputSchema!.safeParse({
          prompt: 'delegate',
          agenticTool,
        }).success
      ).toBe(true);
      expect(
        tools.agor_sessions_prompt.cfg.inputSchema!.safeParse({
          sessionId: 'session-1',
          prompt: 'delegate',
          mode: 'subsession',
          agenticTool,
        }).success
      ).toBe(true);
      expect(
        tools.agor_models_list.cfg.inputSchema!.safeParse({
          agenticTool,
        }).success
      ).toBe(true);
    }

    for (const tool of Object.values(tools)) {
      expect(
        tool.cfg.inputSchema!.safeParse({
          branchId: 'branch-1',
          sessionId: 'session-1',
          prompt: 'delegate',
          mode: 'subsession',
          agenticTool: 'claude-code-cli',
        }).success
      ).toBe(false);
    }
    expect(
      tools.agor_models_list.cfg.inputSchema!.safeParse({
        agenticTool: 'claude-code-cli',
      }).success
    ).toBe(false);
  });

  // Regression: a Zod `.transform()` on `modelConfig` made `toJSONSchema` throw
  // ("Transforms cannot be represented in JSON Schema"). The catch in
  // `mcp/server.ts` then degraded the *entire* containing tool's schema to
  // `{ type: 'object' }`, hiding every parameter from MCP clients calling
  // `agor_get_tool_details`. Keep this test green to ensure the
  // string-or-object union stays JSON-Schema-representable.
  it('produces a non-empty JSON Schema for tools that accept modelConfig', async () => {
    const { toJSONSchema } = await import('zod/v4-mini');
    const tools = await registerAndCaptureTools(
      { app: {}, userId: 'user-1', sessionId: 'sess-1' },
      ['agor_sessions_create', 'agor_sessions_spawn', 'agor_sessions_prompt']
    );

    for (const name of ['agor_sessions_create', 'agor_sessions_spawn', 'agor_sessions_prompt']) {
      const schema = tools[name].cfg.inputSchema!;
      const jsonSchema = toJSONSchema(schema) as Record<string, any>;

      // Sanity: real param surface, not the `{ type: 'object' }` fallback
      expect(jsonSchema.type).toBe('object');
      expect(jsonSchema.properties).toBeDefined();
      expect(Object.keys(jsonSchema.properties).length).toBeGreaterThan(1);

      // The modelConfig union should be expressed as anyOf (string | object)
      const mc = jsonSchema.properties.modelConfig;
      expect(mc).toBeDefined();
      expect(Array.isArray(mc.anyOf)).toBe(true);
    }
  });
});

describe('attached_mcp_servers in session-info tools', () => {
  // The catalog (`agor_mcp_servers_list`) and the per-session attachment view
  // are now distinct: catalog = "what could I attach", attached = "what IS
  // attached to this session". This test pins the attachment view onto
  // `agor_sessions_get_current` and `agor_sessions_get`, since previously the
  // only way to read it was a session-biased version of `agor_mcp_servers_list`.
  it('agor_sessions_get_current returns attached_mcp_servers from the junction', async () => {
    const app = makeFakeApp({
      sessions: {
        get: async (id: string) => ({
          session_id: id,
          branch_id: null, // skip branch denormalization for brevity
        }),
      },
      '/sessions/:id/mcp-servers': {
        find: async () => ({
          entries: ['srv-1', 'srv-2'].map((id) => ({
            source: id === 'srv-2' ? 'global' : 'session',
            state: 'active',
            server: {
              mcp_server_id: id,
              name: `name-${id}`,
              display_name: `Display ${id}`,
              transport: 'http',
              enabled: true,
              auth: { type: 'none' },
            },
          })),
        }),
      },
    });

    const tools = await registerAndCaptureTools(
      { app, userId: 'user-1', sessionId: 'sess-current' },
      ['agor_sessions_get_current']
    );
    const result = await tools.agor_sessions_get_current.cb({});
    const payload = JSON.parse(result.content[0].text);

    expect(Array.isArray(payload.attached_mcp_servers)).toBe(true);
    expect(payload.attached_mcp_servers).toHaveLength(2);
    expect(payload.attached_mcp_servers[0]).toMatchObject({
      mcp_server_id: 'srv-1',
      name: 'name-srv-1',
      transport: 'http',
      auth_type: 'none',
      oauth_authenticated: true,
      enabled: true,
      source: 'session',
    });
    expect(payload.attached_mcp_servers[1]).toMatchObject({ source: 'global' });
  });

  it('agor_sessions_get returns attached_mcp_servers for the requested session', async () => {
    const app = makeFakeApp({
      sessions: {
        get: async (id: string) => ({ session_id: id }),
      },
      '/sessions/:id/mcp-servers': {
        find: async (params: { route?: { id?: string } }) => ({
          entries:
            params?.route?.id === 'sess-other'
              ? [
                  {
                    source: 'session',
                    state: 'active',
                    server: {
                      mcp_server_id: 'srv-x',
                      name: 'name-srv-x',
                      transport: 'stdio',
                      enabled: true,
                      auth: { type: 'none' },
                    },
                  },
                ]
              : [],
        }),
      },
    });

    const tools = await registerAndCaptureTools(
      { app, userId: 'user-1', sessionId: 'sess-current' },
      ['agor_sessions_get']
    );
    const result = await tools.agor_sessions_get.cb({ sessionId: 'sess-other' });
    const payload = JSON.parse(result.content[0].text);

    expect(payload.attached_mcp_servers).toEqual([
      expect.objectContaining({ mcp_server_id: 'srv-x', auth_type: 'none' }),
    ]);
  });
});

describe('agor_sessions_archive tools', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('delegates archive and unarchive to the shared sessions service operations', async () => {
    const archive = vi.fn(async () => ({ count: 3 }));
    const unarchive = vi.fn(async () => ({ count: 2 }));
    const app = makeFakeApp({
      sessions: { archive, unarchive },
    });

    const tools = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-current', baseServiceParams: { provider: 'mcp' } },
      ['agor_sessions_archive', 'agor_sessions_unarchive']
    );

    const archiveResult = await tools.agor_sessions_archive({
      sessionId: 'sess-parent',
      includeChildren: true,
    });
    const unarchiveResult = await tools.agor_sessions_unarchive({
      sessionId: 'sess-parent',
      includeChildren: false,
    });

    expect(archive).toHaveBeenCalledWith(
      'sess-parent',
      { includeChildren: true },
      { provider: 'mcp' }
    );
    expect(unarchive).toHaveBeenCalledWith(
      'sess-parent',
      { includeChildren: false },
      { provider: 'mcp' }
    );
    expect(JSON.parse(archiveResult.content[0].text)).toMatchObject({ archivedCount: 3 });
    expect(JSON.parse(unarchiveResult.content[0].text)).toMatchObject({ unarchivedCount: 2 });
  });

  it('rejects archive state through the generic update tool', async () => {
    const patch = vi.fn();
    const app = makeFakeApp({ sessions: { patch } });
    const { agor_sessions_update } = await registerAndCaptureHandlers({ app, userId: 'user-1' }, [
      'agor_sessions_update',
    ]);

    await expect(
      agor_sessions_update({ sessionId: 'sess-parent', archived: true })
    ).rejects.toThrow(/agor_sessions_archive or agor_sessions_unarchive/);
    expect(patch).not.toHaveBeenCalled();
  });

  it('requires an explicit bulk descendant choice before mutation', async () => {
    const archiveRootsInBranch = vi.fn(async () => ({
      affectedSessions: [],
      count: 0,
      authorizedSessionCount: 2,
      matchedRootCount: 1,
      additionalDescendantCount: 1,
      executingDescendantCount: 1,
      rootOnlyTotal: 1,
      withChildrenTotal: 2,
      additionalDescendants: [
        {
          session_id: 'sess-child',
          branch_id: 'branch-1',
          title: 'Running child',
          status: 'running',
        },
      ],
      skipped: [],
    }));
    const app = makeFakeApp({
      sessions: {
        find: vi.fn(async () => ({
          data: [
            {
              session_id: 'sess-root',
              branch_id: 'branch-1',
              status: 'idle',
              archived: false,
              created_at: '2026-01-01T00:00:00.000Z',
              last_updated: '2026-01-01T00:00:00.000Z',
              genealogy: { children: [] },
            },
          ],
        })),
        archiveRootsInBranch,
      },
    });
    const { agor_sessions_bulk_archive } = await registerAndCaptureHandlers(
      { app, userId: 'user-1' },
      ['agor_sessions_bulk_archive']
    );

    await expect(agor_sessions_bulk_archive({ dryRun: false })).rejects.toThrow(
      /includeChildren=true.*includeChildren=false/
    );
    expect(archiveRootsInBranch).toHaveBeenCalledTimes(1);
    expect(archiveRootsInBranch).toHaveBeenCalledWith(
      'branch-1',
      ['sess-root'],
      { includeChildren: undefined, dryRun: true },
      {}
    );
  });

  it('previews and applies complete local bulk trees when explicitly requested', async () => {
    const preview = {
      affectedSessions: [],
      count: 0,
      authorizedSessionCount: 2,
      matchedRootCount: 1,
      additionalDescendantCount: 1,
      executingDescendantCount: 0,
      rootOnlyTotal: 1,
      withChildrenTotal: 2,
      additionalDescendants: [],
      skipped: [],
    };
    const archiveRootsInBranch = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, count: 2 });
    const app = makeFakeApp({
      sessions: {
        find: vi.fn(async () => ({
          data: [
            {
              session_id: 'sess-root',
              branch_id: 'branch-1',
              status: 'idle',
              archived: false,
              created_at: '2026-01-01T00:00:00.000Z',
              last_updated: '2026-01-01T00:00:00.000Z',
              genealogy: { children: [] },
            },
          ],
        })),
        archiveRootsInBranch,
      },
    });
    const { agor_sessions_bulk_archive } = await registerAndCaptureHandlers(
      { app, userId: 'user-1' },
      ['agor_sessions_bulk_archive']
    );

    const result = await agor_sessions_bulk_archive({
      dryRun: false,
      includeChildren: true,
    });

    expect(archiveRootsInBranch).toHaveBeenLastCalledWith(
      'branch-1',
      ['sess-root'],
      { includeChildren: true },
      {}
    );
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      archivedCount: 2,
      includeChildren: true,
      additionalDescendantCount: 1,
    });
  });
});

describe('prompt delivery tool-result notice', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it.each([
    ['agor_sessions_prompt', { mode: 'continue' }, 'running'],
    ['agor_sessions_prompt', { mode: 'continue' }, 'queued'],
    ['agor_sessions_prompt', { mode: 'fork' }, 'running'],
    ['agor_sessions_prompt', { mode: 'btw' }, 'running'],
    ['agor_sessions_prompt', { mode: 'subsession' }, 'running'],
    ['agor_sessions_spawn', {}, 'running'],
    ['agor_sessions_create', { initialPrompt: 'hello', parentSessionId: null }, 'running'],
  ] as const)('%s %j (%s) explains the server stamp to the sender', async (tool, args, status) => {
    const session = {
      session_id: 'sess-recipient',
      branch_id: 'branch-1',
      agentic_tool: 'claude-code',
      genealogy: { children: [] },
    };
    const app = makeFakeApp({
      users: { get: async () => ({ user_id: 'user-1' }) },
      branches: { get: async () => ({ branch_id: 'branch-1' }) },
      sessions: {
        get: async () => session,
        create: async () => session,
        patch: async () => session,
        spawn: async () => session,
        fork: async () => session,
      },
      '/sessions/:id/prompt': { create: async () => ({ task_id: 'task-1', status }) },
    });
    const handlers = await registerAndCaptureHandlers(
      { app, userId: 'user-1', sessionId: 'sess-sender' },
      [tool]
    );
    const response = await handlers[tool]({
      sessionId: 'sess-target',
      branchId: 'branch-1',
      agenticTool: 'claude-code',
      prompt: 'hello',
      ...args,
    });
    expect(JSON.parse(response.content[0].text).promptProvenance).toBe(
      'The recipient receives a server-stamped provenance block naming the sender session.'
    );
  });
});
