import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionCredentialHome } from './credential-home-identity.js';

const configMocks = vi.hoisted(() => ({
  hasCrossReplicaExecutorCredentialLock: vi.fn(() => false),
  hasExactUserExecutorCredentialHome: vi.fn(() => false),
  loadConfig: vi.fn(async () => ({})),
  resolveApiKey: vi.fn(),
}));

const homeMocks = vi.hoisted(() => ({
  resolveExecutionCredentialHome: vi.fn(
    async ({ userId }: { userId: string }): Promise<ExecutionCredentialHome> => ({
      delegatedHomeKey: null,
      homeStore: `/homes/${userId}`,
      homeStoreSource: 'canonical',
    })
  ),
  sameExecutionCredentialHome: vi.fn(
    (a: ExecutionCredentialHome, b: ExecutionCredentialHome) => a.homeStore === b.homeStore
  ),
}));

const dbMocks = vi.hoisted(() => ({
  runWithTenantDatabaseScope: vi.fn(
    async (db: unknown, _tenantId: unknown, work: (db: unknown) => unknown) => work(db)
  ),
  UsersRepository: vi.fn(),
  assertRuntimeCredentialAuthority: vi.fn(async () => {}),
  TaskRepository: vi.fn(
    class {
      async assertRuntimeCredentialAuthority() {}
    }
  ),
}));

vi.mock('@agor/core/config', () => configMocks);
vi.mock('@agor/core/db', async (original) => ({
  ...(await original<typeof import('@agor/core/db')>()),
  ...dbMocks,
}));
vi.mock('./credential-home-identity.js', () => homeMocks);

import { BadRequest, Forbidden, NotAuthenticated } from '@agor/core/feathers';
import type { TaskID, UserID } from '@agor/core/types';
import { ConfigService } from './config.js';

describe('ConfigService.resolveApiKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.TaskRepository.mockImplementation(
      class {
        assertRuntimeCredentialAuthority = dbMocks.assertRuntimeCredentialAuthority;
      }
    );
    configMocks.hasCrossReplicaExecutorCredentialLock.mockReturnValue(false);
    configMocks.hasExactUserExecutorCredentialHome.mockReturnValue(false);
    homeMocks.resolveExecutionCredentialHome.mockImplementation(async ({ userId }) => ({
      delegatedHomeKey: null,
      homeStore: `/homes/${userId}`,
      homeStoreSource: 'canonical',
    }));
    homeMocks.sameExecutionCredentialHome.mockImplementation((a, b) => a.homeStore === b.homeStore);
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: 'resolved-test-key',
      source: 'user',
      useNativeAuth: false,
    });
  });

  it('retries only the Task authorization read before resolving an executor credential', async () => {
    const service = new ConfigService({} as never);
    const get = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('Failed query: select tasks', {
          cause: Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' }),
        })
      )
      .mockResolvedValue({ created_by: 'creator-1', session_id: 'session-1' });
    service.app = {
      service: (name: string) =>
        name === 'tasks' ? { get } : { get: async () => ({ agentic_tool: 'codex' }) },
    } as never;
    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).resolves.toMatchObject({ source: 'user' });
    expect(get).toHaveBeenCalledTimes(2);
    expect(configMocks.resolveApiKey).toHaveBeenCalledOnce();
  });

  it('includes the resolution policy in the resolve response', async () => {
    configMocks.resolveApiKey.mockResolvedValueOnce({
      apiKey: 'resolved-test-key',
      source: 'tenant',
      policy: 'tenant_required',
      useNativeAuth: false,
    });
    const service = new ConfigService({} as never);
    service.app = {
      service: () => ({ get: vi.fn(async () => ({ created_by: 'creator-1' as UserID })) }),
    } as never;

    const result = await service.resolveApiKey(
      { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
      {
        provider: 'socketio',
        user: { user_id: 'executor-service', _isServiceAccount: true },
      } as never
    );

    expect(result).toEqual({
      apiKey: 'resolved-test-key',
      source: 'tenant',
      policy: 'tenant_required',
      useNativeAuth: false,
    });
  });

  it('rejects unauthenticated external callers before resolving secrets', async () => {
    const service = new ConfigService({} as never);

    await expect(
      service.resolveApiKey({ taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY' }, {
        provider: 'rest',
      } as never)
    ).rejects.toBeInstanceOf(NotAuthenticated);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('rejects authenticated non-service external callers before resolving secrets', async () => {
    const service = new ConfigService({} as never);

    await expect(
      service.resolveApiKey({ taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY' }, {
        provider: 'rest',
        user: { user_id: 'user-1' },
      } as never)
    ).rejects.toBeInstanceOf(Forbidden);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('rejects unsupported key names before resolving secrets', async () => {
    const service = new ConfigService({} as never);

    await expect(
      service.resolveApiKey({ taskId: 'task-1' as TaskID, keyName: 'UNRELATED_ENV_VAR' }, {
        provider: 'socketio',
        user: { user_id: 'executor-service', _isServiceAccount: true },
      } as never)
    ).rejects.toBeInstanceOf(BadRequest);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['a null body', null],
    ['an undefined body', undefined],
    ['a non-object body', 'not-an-object'],
    ['a body missing taskId', { keyName: 'OPENAI_API_KEY' }],
    ['a body with a non-string taskId', { taskId: 123, keyName: 'OPENAI_API_KEY' }],
    ['a body with a whitespace-only taskId', { taskId: '   ', keyName: 'OPENAI_API_KEY' }],
    ['a body missing keyName', { taskId: 'task-1' }],
    ['a body with a non-string keyName', { taskId: 'task-1', keyName: 42 }],
    ['a body with a non-string tool', { taskId: 'task-1', keyName: 'OPENAI_API_KEY', tool: 123 }],
    [
      'a body with an unknown tool',
      { taskId: 'task-1', keyName: 'OPENAI_API_KEY', tool: 'made-up-tool' },
    ],
  ])('returns a coded 400 (not an uncoded TypeError) for %s', async (_case, body) => {
    const service = new ConfigService({} as never);

    const error = await service
      .resolveApiKey(
        body as never,
        {
          provider: 'socketio',
          user: { user_id: 'executor-service', _isServiceAccount: true },
        } as never
      )
      .then(
        () => {
          throw new Error('expected a rejection');
        },
        (err: unknown) => err
      );

    // Malformed input must surface as a Feathers client error carrying an
    // HTTP code, never a raw TypeError the metrics layer would bucket as 5xx.
    expect(error).toBeInstanceOf(BadRequest);
    expect(error).not.toBeInstanceOf(TypeError);
    expect((error as { code?: unknown }).code).toBe(400);
    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('distinguishes a missing keyName from an unsupported one in the 400 message', async () => {
    const service = new ConfigService({} as never);
    const params = {
      provider: 'socketio',
      user: { user_id: 'executor-service', _isServiceAccount: true },
    } as never;

    const missing = await service.resolveApiKey({ taskId: 'task-1' } as never, params).then(
      () => undefined,
      (err: unknown) => err
    );
    expect(missing).toBeInstanceOf(BadRequest);
    expect((missing as Error).message).toMatch(/keyName is required/);

    const unsupported = await service
      .resolveApiKey({ taskId: 'task-1', keyName: 'NOPE_TOKEN' } as never, params)
      .then(
        () => undefined,
        (err: unknown) => err
      );
    expect(unsupported).toBeInstanceOf(BadRequest);
    expect((unsupported as Error).message).toMatch(/Unsupported API key name/);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('treats a nullish tool as the documented cross-tool sweep rather than a 400', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service: () => ({ get: vi.fn(async () => ({ created_by: 'creator-1' as UserID })) }),
    } as never;

    // A JSON `null` (or absent) tool means "no tool specified" and must fall
    // through to the sweep fallback, not be rejected as an unknown tool.
    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: null } as never,
        {
          provider: 'socketio',
          user: { user_id: 'executor-service', _isServiceAccount: true },
        } as never
      )
    ).resolves.toMatchObject({ apiKey: 'resolved-test-key', source: 'user' });
    expect(configMocks.resolveApiKey).toHaveBeenCalledWith('OPENAI_API_KEY', {
      userId: 'creator-1',
      db: {},
      tool: null,
    });
  });

  it('allows an explicit daemon service account and resolves for the task creator', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service(name: string) {
        expect(name).toBe('tasks');
        return {
          get: vi.fn(async () => ({ created_by: 'creator-1' as UserID })),
        };
      },
    } as never;

    const result = await service.resolveApiKey(
      { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
      {
        provider: 'socketio',
        user: { user_id: 'executor-service', _isServiceAccount: true },
      } as never
    );

    expect(result).toEqual({
      apiKey: 'resolved-test-key',
      source: 'user',
      useNativeAuth: false,
    });
    expect(configMocks.resolveApiKey).toHaveBeenCalledWith('OPENAI_API_KEY', {
      userId: 'creator-1',
      db: {},
      tool: 'codex',
    });
  });

  it.each([
    [
      'pasted subscription token',
      {
        apiKey: null,
        connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-pasted' },
        source: 'user',
        useNativeAuth: false,
      },
    ],
    [
      'API key',
      {
        apiKey: 'sk-ant-api03-key',
        connection: { ANTHROPIC_API_KEY: 'sk-ant-api03-key' },
        source: 'user',
        useNativeAuth: false,
      },
    ],
  ])('leaves the Claude %s path unchanged', async (_case, resolved) => {
    configMocks.resolveApiKey.mockResolvedValue(resolved);
    const managed = { resolve: vi.fn() };
    const service = new ConfigService({} as never, {}, managed as never);
    service.app = {
      service(name: string) {
        expect(name).toBe('tasks');
        return { get: vi.fn(async () => ({ created_by: 'creator-1' as UserID })) };
      },
    } as never;

    await expect(
      service.resolveApiKey(
        {
          taskId: 'task-1' as TaskID,
          keyName: 'ANTHROPIC_API_KEY',
          tool: 'claude-code',
        },
        {
          provider: 'socketio',
          user: { user_id: 'executor-service', _isServiceAccount: true },
        } as never
      )
    ).resolves.toMatchObject(resolved);
    expect(managed.resolve).not.toHaveBeenCalled();
  });

  it('allows task-scoped executor runtime tokens for the matching session tool', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'creator-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return { get: vi.fn(async () => ({ agentic_tool: 'codex' })) };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    const result = await service.resolveApiKey(
      { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
      {
        provider: 'socketio',
        user: { user_id: 'creator-1' },
        authentication: {
          strategy: 'jwt',
          payload: {
            type: 'executor-session',
            purpose: 'executor-task',
            task_id: 'task-1',
            session_id: 'session-1',
          },
        },
      } as never
    );

    expect(result).toMatchObject({ apiKey: 'resolved-test-key', source: 'user' });
    expect(configMocks.resolveApiKey).toHaveBeenCalledWith('OPENAI_API_KEY', {
      userId: 'creator-1',
      db: {},
      tool: 'codex',
    });
  });

  it('rejects a task-scoped executor principal that differs from the Task creator', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'creator-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          user: { user_id: 'collaborator-2' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toThrow('Executor token task scope could not be verified');

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('does not grant plaintext credentials to taskless command delegation', async () => {
    const service = new ConfigService({} as never);

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-command',
              session_id: 'branch-clean',
              branch_id: 'branch-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(Forbidden);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('requires the signed session and branch to match the task session', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return { get: vi.fn(async () => ({ created_by: 'creator-1', session_id: 'session-1' })) };
        }
        if (name === 'sessions') {
          return {
            get: vi.fn(async () => ({ agentic_tool: 'codex', branch_id: 'branch-1' })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    const request = (sessionId: string, branchId: string) =>
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: sessionId,
              branch_id: branchId,
            },
          },
        } as never
      );

    await expect(request('session-2', 'branch-1')).rejects.toBeInstanceOf(Forbidden);
    await expect(request('session-1', 'branch-2')).rejects.toBeInstanceOf(Forbidden);
    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('forwards the resolved tenant into the lookups and scopes key resolution to it', async () => {
    const db = { marker: 'db' };
    const service = new ConfigService(db as never);
    const taskGet = vi.fn(async () => ({
      created_by: 'creator-1' as UserID,
      session_id: 'session-1',
    }));
    const sessionGet = vi.fn(async () => ({ agentic_tool: 'codex' }));
    service.app = {
      service(name: string) {
        if (name === 'tasks') return { get: taskGet };
        if (name === 'sessions') return { get: sessionGet };
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    const tenant = { tenant_id: 'tenant-1', source: 'auth_claim' };
    await service.resolveApiKey(
      { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
      {
        provider: 'socketio',
        tenant,
        user: { user_id: 'creator-1' },
        authentication: {
          strategy: 'jwt',
          payload: {
            type: 'executor-session',
            purpose: 'executor-task',
            task_id: 'task-1',
            session_id: 'session-1',
          },
        },
      } as never
    );

    expect(taskGet).toHaveBeenCalledWith('task-1', { provider: undefined, tenant });
    expect(sessionGet).toHaveBeenCalledWith('session-1', { provider: undefined, tenant });
    expect(dbMocks.runWithTenantDatabaseScope).toHaveBeenCalledWith(
      db,
      'tenant-1',
      expect.any(Function)
    );
    expect(configMocks.resolveApiKey).toHaveBeenCalledWith('OPENAI_API_KEY', {
      userId: 'creator-1',
      db,
      tool: 'codex',
    });
  });

  it('rejects executor scope reconstructed from caller bearer or transport fields', async () => {
    const service = new ConfigService({} as never);
    const data = {
      taskId: 'task-1' as TaskID,
      keyName: 'OPENAI_API_KEY',
      tool: 'codex',
      executorSessionToken: 'caller-bearer',
    } as never;

    await expect(
      service.resolveApiKey(data, {
        provider: 'socketio',
        authentication: { strategy: 'jwt', accessToken: 'caller-bearer' },
        user: { user_id: 'creator-1' },
        task_id: 'task-1',
        session_id: 'session-1',
      } as never)
    ).rejects.toBeInstanceOf(Forbidden);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it('rejects executor runtime tokens for a different API key than the session tool uses', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return { get: vi.fn(async () => ({ created_by: 'creator-1', session_id: 'session-1' })) };
        }
        if (name === 'sessions') {
          return { get: vi.fn(async () => ({ agentic_tool: 'codex' })) };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'ANTHROPIC_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(Forbidden);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  describe('backend Claude task-only delivery', () => {
    const request = {
      taskId: 'task-1' as TaskID,
      keyName: 'ANTHROPIC_API_KEY',
      tool: 'claude-code' as const,
    };
    const params = () => ({
      provider: 'rest',
      tenant: { tenant_id: 'tenant-1' },
      user: { user_id: 'actor' },
      authentication: {
        strategy: 'jwt',
        accessToken: 'synthetic-task-bearer',
        payload: {
          type: 'executor-session',
          purpose: 'executor-task',
          sub: 'actor',
          tenant_id: 'tenant-1',
          task_id: 'task-1',
          session_id: 'session-1',
          branch_id: 'branch-1',
        },
      },
    });
    const setup = (sdkHomeScope = 'branch') => {
      configMocks.resolveApiKey.mockResolvedValue({
        source: 'user',
        useNativeAuth: false,
        connection: {},
        managedOAuth: { provider: 'claude-code' },
      });
      const backend = {
        resolve: vi.fn(async (_tenant, _user, assertTask) => {
          await assertTask();
          return {
            connection: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-access-only' },
            useNativeAuth: false,
          };
        }),
      };
      const service = new ConfigService({} as never, {}, undefined, backend as never);
      service.app = {
        service: (name: string) => ({
          get: async () =>
            name === 'tasks'
              ? { created_by: 'actor', session_id: 'session-1' }
              : {
                  created_by: 'session-owner',
                  agentic_tool: 'claude-code',
                  branch_id: 'branch-1',
                  sdk_home_scope: sdkHomeScope,
                },
        }),
      } as never;
      return { service, backend };
    };
    it('uses the actual shared-session task actor and rechecks durable task authority without native-home borrowing', async () => {
      const { service, backend } = setup();
      expect(await service.resolveApiKey(request, params() as never)).toMatchObject({
        connection: { CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-access-only' },
        useNativeAuth: false,
      });
      expect(backend.resolve).toHaveBeenCalledWith(
        'tenant-1',
        'actor',
        expect.any(Function),
        'task-1'
      );
      expect(dbMocks.assertRuntimeCredentialAuthority).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ principal_user_id: 'actor', branch_id: 'branch-1' })
      );
      expect(homeMocks.resolveExecutionCredentialHome).not.toHaveBeenCalled();
    });
    it.each([
      'browser',
      'service',
      'command',
      'wrong-tenant',
      'missing-bearer',
      'wrong-user',
    ] as const)('rejects %s without delivering a backend credential', async (kind) => {
      const { service, backend } = setup();
      const caller = params();
      if (kind === 'browser') caller.authentication.payload.type = 'ordinary-user';
      if (kind === 'service') {
        caller.authentication.payload.type = 'ordinary-user';
        Object.assign(caller.user, { _isServiceAccount: true });
      }
      if (kind === 'command') caller.authentication.payload.purpose = 'executor-command';
      if (kind === 'wrong-tenant') caller.authentication.payload.tenant_id = 'foreign';
      if (kind === 'missing-bearer') caller.authentication.accessToken = '';
      if (kind === 'wrong-user') caller.authentication.payload.sub = 'session-owner';
      await expect(service.resolveApiKey(request, caller as never)).rejects.toThrow();
      expect(backend.resolve).not.toHaveBeenCalled();
    });
    it('retains historical execution-home mismatch rejection', async () => {
      const { service } = setup('execution_home');
      await expect(service.resolveApiKey(request, params() as never)).rejects.toThrow(
        /different execution home/
      );
    });
    it('refuses stopped/revoked task authority before delivering', async () => {
      const { service } = setup();
      dbMocks.assertRuntimeCredentialAuthority.mockRejectedValueOnce(new Error('revoked'));
      await expect(service.resolveApiKey(request, params() as never)).rejects.toThrow('revoked');
    });
  });

  describe('managed Claude runtime credential-home agreement', () => {
    const DELEGATED = {
      execution: { unix_user_mode: 'delegated' },
    };

    const managedRuntime = () => ({
      resolve: vi.fn(async () => ({
        connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-managed' },
        useNativeAuth: false as const,
      })),
    });

    /** Executor asking for the daemon-contained Claude login of `prompter`. */
    const resolveNative = (
      service: ConfigService,
      opts: { prompter: string; owner: string; sessionHomeKey?: string | null }
    ) => {
      service.app = {
        service(name: string) {
          if (name === 'tasks') {
            return {
              get: vi.fn(async () => ({ created_by: opts.prompter, session_id: 'session-1' })),
            };
          }
          if (name === 'sessions') {
            return {
              get: vi.fn(async () => ({
                agentic_tool: 'claude-code',
                created_by: opts.owner,
                unix_username: opts.sessionHomeKey ?? opts.owner,
              })),
            };
          }
          throw new Error(`unexpected service ${name}`);
        },
      } as never;
      return service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'ANTHROPIC_API_KEY', tool: 'claude-code' },
        {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: opts.prompter },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      );
    };

    beforeEach(() => {
      configMocks.resolveApiKey.mockResolvedValue({
        apiKey: null,
        source: 'user',
        useNativeAuth: true,
      });
      homeMocks.resolveExecutionCredentialHome.mockImplementation(async ({ userId }) => ({
        delegatedHomeKey: userId,
        homeStore: null,
        homeStoreSource: null,
      }));
      homeMocks.sameExecutionCredentialHome.mockImplementation(
        (a, b) => a.delegatedHomeKey === b.delegatedHomeKey && a.homeStore === b.homeStore
      );
    });

    it('refuses native auth when the prompter and session owner have different homes', async () => {
      // Reachable via dangerously_allow_session_sharing: the child session kept
      // the parent creator's identity, so bob's sign-in wrote into bob's home
      // while the session still executes in alice's. Without this the executor
      // is told "read the on-disk login" and silently finds none.
      const service = new ConfigService({} as never, DELEGATED as never, managedRuntime() as never);

      await expect(resolveNative(service, { prompter: 'bob', owner: 'alice' })).rejects.toThrow(
        /different execution home/
      );
    });

    it('allows native auth when the prompter owns the session', async () => {
      const service = new ConfigService({} as never, DELEGATED as never, managedRuntime() as never);

      await expect(
        resolveNative(service, { prompter: 'alice', owner: 'alice' })
      ).resolves.toMatchObject({
        useNativeAuth: false,
        connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-managed' },
      });
      // The current route is compared with the Session's immutable stamp.
      expect(homeMocks.resolveExecutionCredentialHome).toHaveBeenCalled();
    });

    it('refuses native auth when an owner current home drifted from the Session stamp', async () => {
      const service = new ConfigService({} as never, DELEGATED as never, managedRuntime() as never);

      await expect(
        resolveNative(service, {
          prompter: 'alice',
          owner: 'alice',
          sessionHomeKey: 'alice-before-rename',
        })
      ).rejects.toThrow(/different execution home/);
    });

    it('allows cross-user native auth in simple mode, where the home is shared', async () => {
      homeMocks.resolveExecutionCredentialHome.mockResolvedValue({
        delegatedHomeKey: null,
        homeStore: '/daemon-home',
        homeStoreSource: 'canonical',
      });
      const service = new ConfigService(
        {} as never,
        {
          execution: { unix_user_mode: 'simple' },
        } as never,
        managedRuntime() as never
      );

      await expect(
        resolveNative(service, { prompter: 'bob', owner: 'alice' })
      ).resolves.toMatchObject({ useNativeAuth: false });
    });

    it('leaves API-key resolution untouched when the homes differ', async () => {
      configMocks.resolveApiKey.mockResolvedValue({
        apiKey: 'resolved-test-key',
        source: 'user',
        useNativeAuth: false,
      });
      const service = new ConfigService({} as never, DELEGATED as never);

      await expect(
        resolveNative(service, { prompter: 'bob', owner: 'alice' })
      ).resolves.toMatchObject({ apiKey: 'resolved-test-key' });
    });
  });

  it('rejects executor runtime tokens for tools without a canonical API key mapping', async () => {
    const service = new ConfigService({} as never);
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return { get: vi.fn(async () => ({ created_by: 'creator-1', session_id: 'session-1' })) };
        }
        if (name === 'sessions') {
          return { get: vi.fn(async () => ({ agentic_tool: 'opencode' })) };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'opencode' },
        {
          provider: 'socketio',
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(Forbidden);

    expect(configMocks.resolveApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['codex', 'OPENAI_API_KEY'],
    ['claude-code', 'ANTHROPIC_API_KEY'],
  ] as const)(
    'admits hosted %s native auth only on the exact-user sandbox route',
    async (tool, keyName) => {
      configMocks.resolveApiKey.mockResolvedValue({
        apiKey: null,
        source: 'user',
        useNativeAuth: true,
      });
      configMocks.hasExactUserExecutorCredentialHome.mockReturnValue(true);
      const service = new ConfigService(
        {} as never,
        {
          multi_tenancy: { mode: 'required_from_auth' },
          execution: {
            unix_user_mode: 'sandbox',
            executor_storage: { user_home: 'persistent-per-user' },
          },
        } as never,
        tool === 'claude-code'
          ? ({
              resolve: vi.fn(async () => ({
                connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-managed' },
                useNativeAuth: false,
              })),
            } as never)
          : undefined
      );
      service.app = {
        service(name: string) {
          if (name === 'tasks') {
            return {
              get: vi.fn(async () => ({
                created_by: 'creator-1' as UserID,
                session_id: 'session-1',
              })),
            };
          }
          if (name === 'sessions') {
            return {
              get: vi.fn(async () => ({ agentic_tool: tool, created_by: 'creator-1' })),
            };
          }
          throw new Error(`unexpected service ${name}`);
        },
      } as never;

      await expect(
        service.resolveApiKey({ taskId: 'task-1' as TaskID, keyName, tool }, {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never)
      ).resolves.toMatchObject({
        useNativeAuth: tool === 'codex',
        ...(tool === 'claude-code'
          ? { connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-managed' } }
          : {}),
      });
    }
  );

  it('rejects native auth when a delegated same-owner session retains an older home key', async () => {
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: null,
      source: 'user',
      useNativeAuth: true,
    });
    homeMocks.resolveExecutionCredentialHome.mockResolvedValue({
      delegatedHomeKey: 'new-home',
      homeStore: null,
      homeStoreSource: null,
    });
    homeMocks.sameExecutionCredentialHome.mockImplementation(
      (a, b) => a.delegatedHomeKey === b.delegatedHomeKey && a.homeStore === b.homeStore
    );
    const service = new ConfigService(
      {} as never,
      { execution: { unix_user_mode: 'delegated' } } as never
    );
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'creator-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return {
            get: vi.fn(async () => ({
              agentic_tool: 'claude-code',
              created_by: 'creator-1',
              unix_username: 'old-home',
            })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        {
          taskId: 'task-1' as TaskID,
          keyName: 'ANTHROPIC_API_KEY',
          tool: 'claude-code',
        },
        {
          provider: 'socketio',
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(BadRequest);
  });

  it('keeps Claude native subscription auth fail-closed in HA without a cross-replica lock', async () => {
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: null,
      source: 'user',
      useNativeAuth: true,
    });
    configMocks.hasExactUserExecutorCredentialHome.mockReturnValue(true);
    const service = new ConfigService(
      {} as never,
      {
        deployment: { mode: 'ha' },
        multi_tenancy: { mode: 'required_from_auth' },
        execution: {
          unix_user_mode: 'sandbox',
          executor_storage: { user_home: 'persistent-per-user' },
        },
      } as never
    );
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'creator-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return {
            get: vi.fn(async () => ({
              agentic_tool: 'claude-code',
              created_by: 'creator-1',
            })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        {
          taskId: 'task-1' as TaskID,
          keyName: 'ANTHROPIC_API_KEY',
          tool: 'claude-code',
        },
        {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(BadRequest);
  });

  it('injects a contained short-lived Claude token in HA instead of native auth', async () => {
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: null,
      source: 'user',
      useNativeAuth: true,
    });
    configMocks.hasExactUserExecutorCredentialHome.mockReturnValue(true);
    configMocks.hasCrossReplicaExecutorCredentialLock.mockReturnValue(true);
    const service = new ConfigService(
      {} as never,
      {
        deployment: { mode: 'ha' },
        multi_tenancy: { mode: 'required_from_auth' },
        execution: {
          unix_user_mode: 'sandbox',
          executor_storage: {
            user_home: 'persistent-per-user',
            user_home_locking: 'cross-replica-flock',
          },
          sandbox: { enabled: true, home_mode: 'per_user' },
        },
      } as never,
      {
        resolve: vi.fn(async () => ({
          connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ha-managed' },
          useNativeAuth: false as const,
        })),
      }
    );
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'creator-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return {
            get: vi.fn(async () => ({
              agentic_tool: 'claude-code',
              created_by: 'creator-1',
            })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        {
          taskId: 'task-1' as TaskID,
          keyName: 'ANTHROPIC_API_KEY',
          tool: 'claude-code',
        },
        {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).resolves.toMatchObject({
      useNativeAuth: false,
      connection: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-ha-managed' },
    });
  });

  it.each([
    ['the session owner', 'creator-1', 'creator-1', false, 1],
    ['a collaborator sharing the override', 'prompter-1', 'owner-2', false, 1],
    ['only the distinct session owner', 'prompter-1', 'owner-2', true, 2],
  ])(
    'rejects an HA Codex home override for %s',
    async (_case, prompterId, ownerId, ownerOnly, expectedLookups) => {
      configMocks.resolveApiKey.mockResolvedValue({
        apiKey: null,
        source: 'user',
        useNativeAuth: true,
      });
      configMocks.hasExactUserExecutorCredentialHome.mockReturnValue(true);
      homeMocks.resolveExecutionCredentialHome.mockImplementation(async ({ userId }) =>
        ownerOnly && userId === prompterId
          ? {
              delegatedHomeKey: null,
              homeStore: `/homes/${userId}`,
              homeStoreSource: 'canonical',
            }
          : {
              delegatedHomeKey: null,
              homeStore: '/srv/shared-home',
              homeStoreSource: 'override',
            }
      );
      const service = new ConfigService(
        {} as never,
        {
          deployment: { mode: 'ha' },
          multi_tenancy: { mode: 'required_from_auth' },
          execution: {
            unix_user_mode: 'sandbox',
            executor_storage: { user_home: 'persistent-per-user' },
          },
        } as never
      );
      service.app = {
        service(name: string) {
          if (name === 'tasks') {
            return {
              get: vi.fn(async () => ({
                created_by: prompterId as UserID,
                session_id: 'session-1',
              })),
            };
          }
          if (name === 'sessions') {
            return {
              get: vi.fn(async () => ({ agentic_tool: 'codex', created_by: ownerId })),
            };
          }
          throw new Error(`unexpected service ${name}`);
        },
      } as never;

      await expect(
        service.resolveApiKey(
          { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
          {
            provider: 'socketio',
            tenant: { tenant_id: 'tenant-1' },
            user: { user_id: prompterId },
            authentication: {
              strategy: 'jwt',
              payload: {
                type: 'executor-session',
                purpose: 'executor-task',
                task_id: 'task-1',
                session_id: 'session-1',
              },
            },
          } as never
        )
      ).rejects.toThrow(/canonical tenant\/user home/);
      expect(homeMocks.resolveExecutionCredentialHome).toHaveBeenCalledTimes(expectedLookups);
      expect(homeMocks.sameExecutionCredentialHome).not.toHaveBeenCalled();
    }
  );

  it('keeps hosted native auth gated without a concrete exact-user route', async () => {
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: null,
      source: 'user',
      useNativeAuth: true,
    });
    const service = new ConfigService(
      {} as never,
      {
        multi_tenancy: { mode: 'required_from_auth' },
      } as never
    );
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'creator-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return { get: vi.fn(async () => ({ agentic_tool: 'codex' })) };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          tenant: { tenant_id: 'tenant-1' },
          user: { user_id: 'creator-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(BadRequest);
  });

  it('refuses to borrow native auth from a different session-owner home', async () => {
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: null,
      source: 'user',
      useNativeAuth: true,
    });
    const service = new ConfigService(
      {} as never,
      {
        multi_tenancy: { mode: 'static' },
        execution: { unix_user_mode: 'sandbox' },
      } as never
    );
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'prompter-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return {
            get: vi.fn(async () => ({ agentic_tool: 'codex', created_by: 'owner-2' })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          user: { user_id: 'prompter-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).rejects.toBeInstanceOf(Forbidden);
    expect(homeMocks.resolveExecutionCredentialHome).toHaveBeenCalledTimes(2);
  });

  it('uses the foreign Task actor native auth for a branch-scoped Codex Session', async () => {
    configMocks.resolveApiKey.mockResolvedValue({
      apiKey: null,
      source: 'user',
      useNativeAuth: true,
    });
    const service = new ConfigService(
      {} as never,
      {
        multi_tenancy: { mode: 'static' },
        execution: { unix_user_mode: 'sandbox' },
      } as never
    );
    service.app = {
      service(name: string) {
        if (name === 'tasks') {
          return {
            get: vi.fn(async () => ({
              created_by: 'prompter-1' as UserID,
              session_id: 'session-1',
            })),
          };
        }
        if (name === 'sessions') {
          return {
            get: vi.fn(async () => ({
              agentic_tool: 'codex',
              created_by: 'owner-2',
              sdk_home_scope: 'branch',
            })),
          };
        }
        throw new Error(`unexpected service ${name}`);
      },
    } as never;

    await expect(
      service.resolveApiKey(
        { taskId: 'task-1' as TaskID, keyName: 'OPENAI_API_KEY', tool: 'codex' },
        {
          provider: 'socketio',
          user: { user_id: 'prompter-1' },
          authentication: {
            strategy: 'jwt',
            payload: {
              type: 'executor-session',
              purpose: 'executor-task',
              task_id: 'task-1',
              session_id: 'session-1',
            },
          },
        } as never
      )
    ).resolves.toMatchObject({ useNativeAuth: true });
    expect(homeMocks.resolveExecutionCredentialHome).not.toHaveBeenCalled();
  });
});
