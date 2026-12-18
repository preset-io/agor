import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBranchesDir, getBranchPath } from '@agor/core/config';
import {
  BranchWorkspaceOverlapError,
  getCurrentTenantDatabaseScope,
  getCurrentTenantId,
  runWithTenantContext,
} from '@agor/core/db';
import { type Application, Conflict } from '@agor/core/feathers';
import type { AuthenticatedParams, Branch, Repo } from '@agor/core/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleService } from '../adapters/drizzle';
import {
  EXECUTOR_COMMAND_TOKEN_PURPOSE,
  EXECUTOR_SESSION_TOKEN_TYPE,
} from '../auth/executor-session-token';
import { BranchesService, type BranchParams } from './branches';
import { type RepoParams, ReposService } from './repos';

/** Create a managed branch dir that looks like a materialized git checkout (has `.git`). */
function makeValidCheckout(): string {
  const parent = join(getBranchesDir(), 'acme/app');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'agor-branch-'));
  writeFileSync(join(dir, '.git'), 'gitdir: /somewhere/.git/worktrees/x');
  return dir;
}
/** A managed branch path guaranteed not to exist on disk. */
function missingPath(): string {
  return getBranchPath('acme/app', `agor-missing-${Math.floor(performance.now())}-${process.pid}`);
}

vi.mock('@agor/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agor/core/config')>();
  return {
    ...actual,
    ensureBranchStorageModeAllowed: vi.fn(),
    resolveBranchStorageConfig: vi.fn(() => ({
      defaultMode: 'worktree',
      allowedModes: ['worktree', 'clone'],
    })),
    resolveExecutionSecurityMode: vi.fn(() => ({
      unixUserMode: 'simple',
      requiresExecutionHomeKey: false,
    })),
    resolveMultiTenancyConfig: vi.fn(() => ({ mode: 'disabled' })),
  };
});

const repositoryMocks = vi.hoisted(() => ({
  deleteRepo: vi.fn(),
  claimClone: vi.fn(),
  findAllBranchesByRepoId: vi.fn(),
  lockRepoForBranchInventory: vi.fn(),
  resolveBranchUserAccess: vi.fn(),
}));

// Shared BranchRepository mock so tests can drive/assert the atomic CAS methods
// (`claimForProvisioning` / `markProvisioningFailedIfCreating`) that
// the provisioning safety nets and retry go through. Every `new
// BranchRepository()` in the service returns this same object.
const branchRepoMock = vi.hoisted(() => ({
  findActiveByRepoAndName: vi.fn(async () => null),
  findByRepoAndName: vi.fn(async () => null),
  getAllUsedUniqueIds: vi.fn(async () => [] as number[]),
  addOwner: vi.fn(async () => undefined),
  claimForProvisioning: vi.fn(),
  markProvisioningFailedIfCreating: vi.fn(),
  acknowledgeProvisioningAttempt: vi.fn(),
  findCreatingPage: vi.fn(),
  // Used by the real `ensureCanControlBranchEnvironment` gate, which the retry
  // path runs through — left unmocked on purpose so the tests exercise the
  // actual permission resolution rather than a stubbed verdict.
  findById: vi.fn(),
  resolveUserPermission: vi.fn(),
}));

vi.mock('@agor/core/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agor/core/db')>();

  return {
    ...actual,
    BranchMaintenanceRepository: vi.fn().mockImplementation(function BranchMaintenanceRepository() {
      return {
        claim: vi.fn(async () => ({ acquired: true, claim: {} })),
        beginExecution: vi.fn(async () => 'invocation'),
        settleExecution: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
      };
    }),
    BranchRepository: vi.fn().mockImplementation(function BranchRepository() {
      return {
        ...branchRepoMock,
        findAllByRepoId: repositoryMocks.findAllBranchesByRepoId,
        resolveUserAccess: repositoryMocks.resolveBranchUserAccess,
      };
    }),
    RepoRepository: vi.fn().mockImplementation(function RepoRepository() {
      return {
        create: vi.fn(),
        claimClone: repositoryMocks.claimClone,
        findById: vi.fn(),
        findAll: vi.fn(async () => []),
        update: vi.fn(),
        delete: repositoryMocks.deleteRepo,
        findBySlug: vi.fn(),
        lockForBranchInventory: repositoryMocks.lockRepoForBranchInventory,
      };
    }),
  };
});

const executorMocks = vi.hoisted(() => ({
  requestExecutor: vi.fn(),
  spawnExecutorFireAndForget: vi.fn(),
}));
const delegatedHomeMocks = vi.hoisted(() => ({ resolve: vi.fn(async () => undefined) }));
const tenantScopeMocks = vi.hoisted(() => {
  const withFreshTenantWrite = vi.fn(
    async (_db: unknown, _tenantId: string, work: () => Promise<unknown>) => work()
  );
  return { withFreshTenantWrite };
});
const sandboxMountMocks = vi.hoisted(() => ({ resolve: vi.fn(async () => ({})) }));
vi.mock('../utils/branch-executor-sandbox.js', () => ({
  resolveBranchExecutorSandboxMounts: sandboxMountMocks.resolve,
}));
vi.mock('../utils/executor-delegated-home.js', () => ({
  resolveDelegatedExecutionHomeKey: delegatedHomeMocks.resolve,
}));
vi.mock('../utils/tenant-db-scope.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/tenant-db-scope.js')>()),
  withFreshTenantWrite: tenantScopeMocks.withFreshTenantWrite,
}));
vi.mock('../utils/spawn-executor.js', () => {
  return {
    requestExecutor: executorMocks.requestExecutor,
    startContainedExecutorCommand: (...args: unknown[]) => ({
      result: executorMocks.requestExecutor(...args),
      verifyAbsence: async () => true,
    }),
    getDaemonUrl: vi.fn(() => 'http://daemon'),
    spawnExecutorFireAndForget: executorMocks.spawnExecutorFireAndForget,
  };
});

beforeEach(() => {
  tenantScopeMocks.withFreshTenantWrite.mockClear();
  executorMocks.requestExecutor.mockReset();
  executorMocks.spawnExecutorFireAndForget.mockReset();
  delegatedHomeMocks.resolve.mockReset().mockResolvedValue(undefined);
  sandboxMountMocks.resolve.mockReset().mockResolvedValue({});
  repositoryMocks.findAllBranchesByRepoId.mockReset().mockResolvedValue([]);
  repositoryMocks.resolveBranchUserAccess.mockReset().mockResolvedValue({
    can: 'all',
    fs_access: 'write',
    is_owner: false,
    source: 'direct',
  });
});

describe('repository cleanup configuration boundary', () => {
  const policy = { enabled: true, command: './cleanup.sh', allow_branch_protection: true };

  it.each(['viewer', 'member', undefined])(
    'rejects policy writes without configuration authority (%s), including direct service calls',
    async (role) => {
      const instance = new ReposService({} as never, { get: () => ({}) } as unknown as Application);
      const params = { user: role ? { user_id: 'test-caller', role } : undefined };
      const requestParams = params as Parameters<ReposService['patch']>[2];
      await expect(instance.create({ cleanup_policy: policy }, requestParams)).rejects.toThrow(
        'Admin access'
      );
      await expect(
        instance.patch('repo', { cleanup_policy: policy }, requestParams)
      ).rejects.toThrow('Admin access');
      await expect(
        instance.update('repo', { cleanup_policy: policy }, requestParams)
      ).rejects.toThrow('Admin access');
      expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
      expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
    }
  );

  it('rejects malformed policy before persistence even for an admin', async () => {
    const instance = new ReposService({} as never, { get: () => ({}) } as unknown as Application);
    const params = { user: { user_id: 'test-admin', role: 'admin' } } as Parameters<
      ReposService['patch']
    >[2];
    await expect(
      instance.patch('repo', { cleanup_policy: { ...policy, command: ' ' } }, params)
    ).rejects.toThrow('Invalid cleanup policy');
  });
});

describe('ReposService .agor.yml normalized branch access', () => {
  const repo = {
    repo_id: '550e8400-e29b-41d4-a716-446655440001',
    slug: 'preset-io/agor',
  };
  const branch = {
    branch_id: '550e8400-e29b-41d4-a716-446655440002',
    repo_id: repo.repo_id,
    name: 'rbac-remodel',
    path: getBranchPath('preset-io/agor', 'rbac-remodel'),
  };
  const user = {
    user_id: '550e8400-e29b-41d4-a716-446655440004',
    role: 'admin' as const,
  };

  function service() {
    // Minimal handle for the real tenant-scope wrapper to open a unit on.
    const db = {
      run: vi.fn(),
      transaction: vi.fn(async (work: (scoped: unknown) => Promise<unknown>) => work(db)),
    };
    return new ReposService(
      db as never,
      {
        get: () => ({}),
        service: vi.fn(),
        sessionTokenService: {
          generateCommandToken: vi.fn(async () => 'delegated-user-token'),
        },
      } as unknown as Application
    );
  }

  it.each([
    {
      command: 'branch.agor-yml.import' as const,
      access: { can: 'view' as const, fs_access: 'read' as const },
    },
    {
      command: 'branch.agor-yml.export' as const,
      access: { can: 'session' as const, fs_access: 'write' as const },
    },
  ])('passes normalized access to $command', async ({ command, access }) => {
    repositoryMocks.resolveBranchUserAccess.mockResolvedValue({
      ...access,
      is_owner: false,
      source: 'direct',
    });
    executorMocks.requestExecutor.mockResolvedValue({ success: true, data: {} });
    const sandboxMounts = {
      sandboxHomeStore: `/data/tenants/default/homes/${user.user_id}`,
      sandboxWorktreesRoot: '/data/worktrees',
      sandboxBaseRepoPath: '/data/repos/preset-io/agor',
    };
    // Export enters on a long route with tenant identity only; launch
    // preparation must open its own short tenant database unit, and the
    // executor must run outside it.
    let resolvedInScope = false;
    let executedInScope = true;
    sandboxMountMocks.resolve.mockImplementation(async () => {
      const scope = getCurrentTenantDatabaseScope();
      resolvedInScope = scope?.kind === 'tenant' && scope.tenantId === 'default';
      return sandboxMounts;
    });
    executorMocks.requestExecutor.mockImplementation(async () => {
      executedInScope = getCurrentTenantDatabaseScope() !== undefined;
      return { success: true, data: {} };
    });
    const instance = service();

    await runWithTenantContext('default', () =>
      (
        instance as unknown as {
          runAgorYmlExecutorCommand(
            repoInput: typeof repo,
            branchInput: typeof branch,
            commandInput: typeof command,
            params: Record<string, unknown>,
            serviceParams: unknown
          ): Promise<unknown>;
        }
      ).runAgorYmlExecutorCommand(repo, branch, command, {}, { user })
    );

    expect(executorMocks.requestExecutor).toHaveBeenCalledWith(
      expect.objectContaining({
        command,
        params: expect.objectContaining({
          cwd: branch.path,
          principalBranchAccess: access.fs_access,
          // A per-user sandbox refuses to launch without the caller's home store.
          ...sandboxMounts,
        }),
      }),
      expect.objectContaining({
        templateVariables: {
          branch_id: branch.branch_id,
          user_id: user.user_id,
          branch_fs_access: access.fs_access,
        },
      })
    );
    expect(sandboxMountMocks.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'default', executionUserId: user.user_id, branch })
    );
    expect(resolvedInScope).toBe(true);
    expect(executedInScope).toBe(false);
  });

  it('fails export closed when write access is missing', async () => {
    repositoryMocks.resolveBranchUserAccess.mockResolvedValue({
      can: 'session',
      fs_access: 'read',
      is_owner: false,
      source: 'direct',
    });
    const instance = service();

    await expect(
      runWithTenantContext('default', () =>
        (
          instance as unknown as {
            runAgorYmlExecutorCommand(
              repoInput: typeof repo,
              branchInput: typeof branch,
              command: 'branch.agor-yml.export',
              params: Record<string, unknown>,
              serviceParams: unknown
            ): Promise<unknown>;
          }
        ).runAgorYmlExecutorCommand(repo, branch, 'branch.agor-yml.export', {}, { user })
      )
    ).rejects.toThrow('branch filesystem write access required');
    expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
  });

  it('rejects repository environment import/export for non-admin callers', async () => {
    const instance = service();
    const params = { user: { ...user, role: 'member' as const } } as never;

    await expect(
      instance.importFromAgorYml(repo.repo_id, { branch_id: branch.branch_id }, params)
    ).rejects.toThrow('Admin access is required');
    await expect(
      instance.exportToAgorYml(repo.repo_id, { branch_id: branch.branch_id }, params)
    ).rejects.toThrow('Admin access is required');
    expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
  });
});

describe('ReposService.addLocalRepository executor boundary', () => {
  it('persists sanitized executor metadata with an explicit slug and no remote URL', async () => {
    executorMocks.requestExecutor.mockResolvedValueOnce({
      success: true,
      data: {
        path: '/trusted/repo',
        defaultBranch: 'main',
        credentialFindingCount: 0,
      },
    });
    const app = { get: () => ({}), service: vi.fn() } as unknown as Application;
    const service = new ReposService({} as never, app);
    const create = vi.spyOn(service, 'create').mockResolvedValue({
      repo_id: 'repo-id',
      slug: 'local/repo',
    } as never);

    await service.addLocalRepository({ path: '/submitted/repo', slug: 'local/repo' }, {
      user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
    } as never);

    expect(executorMocks.requestExecutor).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'git.repo.inspect',
        params: { path: '/submitted/repo' },
      }),
      expect.any(Object)
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        local_path: '/trusted/repo',
        remote_url: undefined,
        slug: 'local/repo',
      }),
      expect.any(Object)
    );
  });

  it('does not persist when executor inspection fails', async () => {
    executorMocks.requestExecutor.mockResolvedValueOnce({
      success: false,
      error: { code: 'GIT_REPO_INSPECT_FAILED', message: 'Not a valid git repository' },
    });
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    const create = vi.spyOn(service, 'create');
    await expect(
      service.addLocalRepository({ path: '/bad', slug: 'local/bad' }, {
        user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
      } as never)
    ).rejects.toThrow(/Not a valid git repository/);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a missing path with a coded 400 before touching the executor', async () => {
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    await expect(
      service.addLocalRepository(
        {} as never,
        {
          user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
        } as never
      )
    ).rejects.toMatchObject({ name: 'BadRequest' });
    expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
  });

  it('rejects a non-string path with a coded 400 (no uncoded TypeError on .trim())', async () => {
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    await expect(
      service.addLocalRepository(
        { path: 123 } as never,
        {
          user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
        } as never
      )
    ).rejects.toMatchObject({ name: 'BadRequest' });
    expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
  });

  it('rejects an invalid explicit slug with a coded 400 (was an uncoded 500)', async () => {
    executorMocks.requestExecutor.mockResolvedValueOnce({
      success: true,
      data: { path: '/trusted/repo', defaultBranch: 'main', credentialFindingCount: 0 },
    });
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    const create = vi.spyOn(service, 'create');
    await expect(
      service.addLocalRepository(
        { path: '/submitted/repo', slug: 'Bad Slug!' } as never,
        {
          user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
        } as never
      )
    ).rejects.toMatchObject({ name: 'BadRequest' });
    expect(create).not.toHaveBeenCalled();
  });

  it('maps a duplicate slug to a coded 409 conflict (was an uncoded 500)', async () => {
    executorMocks.requestExecutor.mockResolvedValueOnce({
      success: true,
      data: { path: '/trusted/repo', defaultBranch: 'main', credentialFindingCount: 0 },
    });
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    (
      service as unknown as { repoRepo: { findBySlug: ReturnType<typeof vi.fn> } }
    ).repoRepo.findBySlug.mockResolvedValue({ repo_id: 'existing' });
    const create = vi.spyOn(service, 'create');
    await expect(
      service.addLocalRepository({ path: '/submitted/repo', slug: 'local/repo' }, {
        user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
      } as never)
    ).rejects.toMatchObject({ name: 'Conflict' });
    expect(create).not.toHaveBeenCalled();
  });

  it('maps an undetectable slug (no origin, no --slug) to a coded 400 with a stable message', async () => {
    executorMocks.requestExecutor.mockResolvedValueOnce({
      success: true,
      // No remoteUrl and no explicit slug -> nothing to derive from.
      data: { path: '/trusted/repo', defaultBranch: 'main', credentialFindingCount: 0 },
    });
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    const create = vi.spyOn(service, 'create');
    await expect(
      service.addLocalRepository({ path: '/submitted/repo' }, {
        user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
      } as never)
    ).rejects.toMatchObject({
      name: 'BadRequest',
      // add-repo.ts matches on this message to prompt for --slug.
      message: expect.stringContaining('Use --slug'),
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('maps a remote that yields no valid slug to a coded 400', async () => {
    executorMocks.requestExecutor.mockResolvedValueOnce({
      success: true,
      // A valid git URL whose repo name sanitizes to empty ('---' -> '').
      data: {
        path: '/trusted/repo',
        defaultBranch: 'main',
        remoteUrl: 'https://github.com/org/---',
        credentialFindingCount: 0,
      },
    });
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    const create = vi.spyOn(service, 'create');
    await expect(
      service.addLocalRepository({ path: '/submitted/repo' }, {
        user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
      } as never)
    ).rejects.toMatchObject({ name: 'BadRequest' });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a non-string slug with a coded 400 before touching the executor', async () => {
    const service = new ReposService(
      {} as never,
      { get: () => ({}), service: vi.fn() } as unknown as Application
    );
    await expect(
      service.addLocalRepository(
        { path: '/submitted/repo', slug: ['a/b'] } as never,
        {
          user: { user_id: '550e8400-e29b-41d4-a716-446655440000' },
        } as never
      )
    ).rejects.toMatchObject({ name: 'BadRequest' });
    expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
  });
});

describe('ReposService.createBranch Git lifecycle execution', () => {
  // The repository fences overlapping workspaces tenant-wide (across repos,
  // so a renamed slug cannot reuse another repo's paths) under a lock.
  it('maps a workspace overlap to 409 without provisioning', async () => {
    const branches = {
      create: vi.fn(async () => {
        throw new BranchWorkspaceOverlapError('feature/x', '550e8400-e29b-41d4-a716-446655440009');
      }),
      find: vi.fn(async () => []),
    };
    const app = {
      get: () => ({}),
      sessionTokenService: { generateCommandToken: vi.fn(async () => 'token') },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'boards') return { get: vi.fn(async () => ({ objects: {} })) };
        if (name === 'branches') return branches;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);
    vi.spyOn(service, 'get').mockResolvedValue({
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'org/v',
      local_path: '/managed/repos/v',
      default_branch: 'main',
    } as never);

    const result = service.createBranch(
      '550e8400-e29b-41d4-a716-446655440001',
      {
        name: 'feature/x',
        ref: 'feature/x',
        createBranch: true,
        sourceBranch: 'main',
        boardId: '550e8400-e29b-41d4-a716-446655440003',
        storage_mode: 'worktree',
      },
      { user: { user_id: '550e8400-e29b-41d4-a716-446655440004' } } as never
    );
    await expect(result).rejects.toBeInstanceOf(Conflict);
    await expect(result).rejects.toThrow(/would share a workspace path with another branch/);
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  // repos.createBranch is the only route that derives a branch workspace path.
  it.each(['../../globex/worktrees/victim', '/abs', 'a/../b', 'a//b'])(
    'rejects unsafe branch name %j before creating a row',
    async (name) => {
      const branches = { create: vi.fn(), find: vi.fn(async () => []) };
      const app = {
        get: () => ({}),
        service: vi.fn((service: string) => {
          if (service === 'branches') return branches;
          throw new Error(`Unexpected service: ${service}`);
        }),
      } as unknown as Application;
      const service = new ReposService({} as never, app);
      vi.spyOn(service, 'get').mockResolvedValue({
        repo_id: '550e8400-e29b-41d4-a716-446655440001',
        slug: 'org/v',
        local_path: '/managed/repos/v',
        default_branch: 'main',
      } as never);

      await expect(
        service.createBranch(
          '550e8400-e29b-41d4-a716-446655440001',
          { name, ref: 'main', createBranch: true, sourceBranch: 'main', storage_mode: 'worktree' },
          { user: { user_id: '550e8400-e29b-41d4-a716-446655440004' } } as never
        )
      ).rejects.toMatchObject({ code: 400 });
      expect(branches.create).not.toHaveBeenCalled();
    }
  );

  it('refuses to create a branch whose deterministic path an archived branch still owns', async () => {
    const branches = { create: vi.fn(), find: vi.fn(async () => []) };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'branches') return branches;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);
    vi.spyOn(service, 'get').mockResolvedValue({
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/agor',
      local_path: '/managed/repos/agor',
      default_branch: 'main',
    } as never);
    // The lookup deliberately includes archived rows — an active-only check is
    // what would let the new row silently adopt the preserved checkout.
    branchRepoMock.findByRepoAndName.mockResolvedValueOnce({
      branch_id: '550e8400-e29b-41d4-a716-446655440009',
      name: 'reused-name',
      archived: true,
      filesystem_status: 'preserved',
    } as never);

    await expect(
      service.createBranch(
        '550e8400-e29b-41d4-a716-446655440001',
        {
          name: 'reused-name',
          ref: 'reused-name',
          createBranch: true,
          sourceBranch: 'main',
          boardId: '550e8400-e29b-41d4-a716-446655440003',
          storage_mode: 'worktree',
        },
        { user: { user_id: '550e8400-e29b-41d4-a716-446655440004' } } as never
      )
    ).rejects.toThrow(/archived branch named 'reused-name' still owns this workspace path/);
    // No row, and no executor pointed at a workspace another row still owns.
    expect(branches.create).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('rejects invalid delegated routing before persisting the branch', async () => {
    delegatedHomeMocks.resolve.mockRejectedValueOnce(
      new Error('Delegated execution requires a unix_username home key')
    );
    const branches = { create: vi.fn(), find: vi.fn(async () => []) };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'branches') return branches;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);
    vi.spyOn(service, 'get').mockResolvedValue({
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/agor',
      local_path: '/managed/repos/agor',
      default_branch: 'main',
    } as never);

    await expect(
      service.createBranch(
        '550e8400-e29b-41d4-a716-446655440001',
        {
          name: 'invalid-routing',
          ref: 'invalid-routing',
          createBranch: true,
          sourceBranch: 'main',
          boardId: '550e8400-e29b-41d4-a716-446655440003',
          storage_mode: 'worktree',
        },
        { user: { user_id: '550e8400-e29b-41d4-a716-446655440004' } } as never
      )
    ).rejects.toThrow(/unix_username/);
    expect(branches.create).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('returns the failed representation when executor dispatch throws synchronously', async () => {
    executorMocks.spawnExecutorFireAndForget.mockImplementationOnce(() => {
      throw new Error('launcher unavailable');
    });
    const repo = {
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/agor',
      local_path: '/managed/repos/agor',
      default_branch: 'main',
    };
    const creatingBranch = {
      branch_id: '550e8400-e29b-41d4-a716-446655440002',
      repo_id: repo.repo_id,
      name: 'dispatch-failure',
      path: getBranchPath('preset-io/agor', 'dispatch-failure'),
      filesystem_status: 'creating',
    };
    const failedBranch = {
      ...creatingBranch,
      filesystem_status: 'failed',
      error_message: 'Failed to spawn executor: launcher unavailable',
    };
    const branches = {
      create: vi.fn(async () => creatingBranch),
      patch: vi.fn(async () => failedBranch),
      find: vi.fn(async () => []),
    };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'boards') return { get: vi.fn(async () => ({ objects: {} })) };
        if (name === 'branches') return branches;
        if (name === 'board-objects') {
          return { create: vi.fn(async () => undefined), find: vi.fn(async () => ({ data: [] })) };
        }
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);
    vi.spyOn(service, 'get').mockResolvedValue(repo as never);
    branchRepoMock.acknowledgeProvisioningAttempt.mockResolvedValue({
      applied: true,
      branch: failedBranch,
    });

    const result = await service.createBranch(
      repo.repo_id,
      {
        name: creatingBranch.name,
        ref: creatingBranch.name,
        createBranch: true,
        sourceBranch: 'main',
        boardId: '550e8400-e29b-41d4-a716-446655440003',
        position: { x: 10, y: 20 },
        storage_mode: 'worktree',
      },
      { user: { user_id: '550e8400-e29b-41d4-a716-446655440004' } } as never
    );

    expect(branchRepoMock.acknowledgeProvisioningAttempt).toHaveBeenCalledWith(
      creatingBranch.branch_id,
      {
        filesystem_status: 'failed',
        error_message: 'Failed to spawn executor: launcher unavailable',
      },
      undefined,
      'not_launched'
    );
    expect(result).toEqual(failedBranch);
  });

  it('persists a sanitized cross-repo base without attaching delegated Git work', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();

    const repo = {
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/agor',
      local_path: '/managed/repos/agor',
      default_branch: 'main',
    };
    const branch = {
      branch_id: '550e8400-e29b-41d4-a716-446655440002',
      repo_id: repo.repo_id,
      name: 'fix-lifecycle-identity',
      path: getBranchPath('preset-io/agor', 'fix-lifecycle-identity'),
      others_fs_access: 'read',
    };
    const branches = {
      create: vi.fn(async () => branch),
      find: vi.fn(async () => []),
    };
    const boardObjects = {
      create: vi.fn(async () => undefined),
      find: vi.fn(async () => ({ data: [] })),
    };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'boards') return { get: vi.fn(async () => ({ objects: {} })) };
        if (name === 'branches') return branches;
        if (name === 'board-objects') return boardObjects;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);
    vi.spyOn(service, 'get').mockResolvedValue(repo as never);

    await service.createBranch(
      repo.repo_id,
      {
        name: branch.name,
        ref: branch.name,
        createBranch: true,
        sourceBranch: 'template/deal-desk-revops-analyst',
        sourceRemoteUrl: 'https://token:secret@github.com/preset-io/agor-teammate.git',
        boardId: '550e8400-e29b-41d4-a716-446655440003',
        position: { x: 10, y: 20 },
        storage_mode: 'worktree',
      },
      {
        user: { user_id: '550e8400-e29b-41d4-a716-446655440004' },
      } as never
    );

    expect(branches.create).toHaveBeenCalledWith(
      expect.objectContaining({
        base_ref: 'template/deal-desk-revops-analyst',
        base_remote_url: 'https://github.com/preset-io/agor-teammate.git',
      }),
      expect.anything()
    );
    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'git.branch.add' }),
      expect.not.objectContaining({ delegatedHomeKey: expect.anything() })
    );
  });

  it('rejects a client-selected template remote before persisting a branch', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();
    const branches = { create: vi.fn(), find: vi.fn(async () => []) };
    const app = {
      get: () => ({}),
      service: vi.fn((name: string) => {
        if (name === 'branches') return branches;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);
    vi.spyOn(service, 'get').mockResolvedValue({
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/agor-teammate-private',
      local_path: '/managed/repos/agor-teammate-private',
      default_branch: 'main',
    } as never);

    await expect(
      service.createBranch(
        '550e8400-e29b-41d4-a716-446655440001',
        {
          name: 'forged-template-source',
          ref: 'forged-template-source',
          createBranch: true,
          sourceBranch: 'template/deal-desk-revops-analyst',
          sourceRemoteUrl: 'https://attacker.example/template.git',
          boardId: '550e8400-e29b-41d4-a716-446655440003',
        },
        { user: { user_id: '550e8400-e29b-41d4-a716-446655440004' } } as never
      )
    ).rejects.toThrow(/canonical Agor teammate template repository/);
    expect(branches.create).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });
});

describe('ReposService.cloneRepository Git lifecycle execution', () => {
  beforeEach(() => {
    repositoryMocks.claimClone.mockReset().mockImplementation(async (data) => ({
      repo: {
        ...data,
        repo_id: '550e8400-e29b-41d4-a716-446655440001',
        clone_status: 'cloning',
        clone_generation: 1,
      },
      acquired: true,
      created: true,
    }));
  });

  it('creates managed storage without delegated user routing', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();

    const repos = { patch: vi.fn() };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'repos') return repos;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);

    await service.cloneRepository({ url: 'https://github.com/preset-io/agor-teammate.git' }, {
      user: { user_id: '550e8400-e29b-41d4-a716-446655440004', role: 'member' },
    } as never);

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'git.clone',
        params: expect.objectContaining({ importEnvironmentConfig: false }),
      }),
      expect.not.objectContaining({ delegatedHomeKey: expect.anything() })
    );
  });

  it('permits .agor.yml environment import only for an authenticated admin', async () => {
    const repos = { patch: vi.fn() };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'repos') return repos;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService({} as never, app);

    await service.cloneRepository({ url: 'https://github.com/preset-io/agor-admin-clone.git' }, {
      provider: 'rest',
      user: {
        user_id: '550e8400-e29b-41d4-a716-446655440004',
        role: 'admin',
      },
    } as never);

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'git.clone',
        params: expect.objectContaining({ importEnvironmentConfig: true }),
      }),
      expect.anything()
    );
  });

  it.each([
    ['member', true],
    ['admin', false],
  ])('lets a %s retry change the default branch only as an admin', async (role, keep) => {
    const app = {
      get: () => ({}),
      sessionTokenService: { generateCommandToken: vi.fn(async () => 'delegated-user-token') },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn(() => ({ patch: vi.fn() })),
    } as unknown as Application;
    const service = new ReposService({} as never, app);

    await service.cloneRepository(
      { url: 'https://github.com/preset-io/agor-retry.git', default_branch: 'other' },
      { user: { user_id: '550e8400-e29b-41d4-a716-446655440004', role } } as never
    );

    expect(repositoryMocks.claimClone).toHaveBeenCalledWith(
      expect.objectContaining({ default_branch: 'other' }),
      { keepDefaultBranchOnRetry: keep }
    );
  });

  it('signs the claimed repository and attempt into the clone command token', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();
    repositoryMocks.claimClone.mockResolvedValueOnce({
      repo: {
        repo_id: '550e8400-e29b-41d4-a716-446655440001',
        slug: 'preset-io/agor-bound',
        local_path: '/managed/repos/preset-io/agor-bound',
        clone_status: 'cloning',
        clone_generation: 7,
      },
      acquired: true,
      created: false,
    });
    const generateCommandToken = vi.fn(async () => 'delegated-user-token');
    const app = {
      get: () => ({}),
      sessionTokenService: { generateCommandToken },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn(() => ({ patch: vi.fn() })),
    } as unknown as Application;
    const service = new ReposService({} as never, app);

    await service.cloneRepository({ url: 'https://github.com/preset-io/agor-bound.git' }, {
      user: { user_id: '550e8400-e29b-41d4-a716-446655440004', role: 'member' },
    } as never);

    expect(generateCommandToken).toHaveBeenCalledWith(
      'git.clone',
      '550e8400-e29b-41d4-a716-446655440004',
      undefined,
      undefined,
      undefined,
      { repoId: '550e8400-e29b-41d4-a716-446655440001', generation: 7 }
    );
    expect(generateCommandToken.mock.invocationCallOrder[0]).toBeGreaterThan(
      repositoryMocks.claimClone.mock.invocationCallOrder[0]
    );
    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'git.clone',
        sessionToken: 'delegated-user-token',
        params: expect.objectContaining({ cloneGeneration: 7 }),
      }),
      expect.anything()
    );
  });

  it('records a failed setup when the bound clone token cannot be issued', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();
    const repoId = '550e8400-e29b-41d4-a716-446655440001';
    const repos = {
      get: vi.fn(async () => ({ repo_id: repoId, clone_status: 'cloning', clone_generation: 1 })),
      patch: vi.fn(),
    };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => {
          throw new Error('authority unavailable');
        }),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn(() => repos),
    } as unknown as Application;
    const service = new ReposService({} as never, app);

    await service.cloneRepository({ url: 'https://github.com/preset-io/agor-no-token.git' }, {
      user: { user_id: '550e8400-e29b-41d4-a716-446655440004', role: 'member' },
    } as never);

    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
    expect(repos.patch).toHaveBeenCalledWith(
      repoId,
      expect.objectContaining({ clone_status: 'failed', clone_generation: 1 })
    );
  });

  it('rejects a member retry that asks for a different default branch', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();
    repositoryMocks.claimClone.mockResolvedValueOnce({
      repo: { repo_id: '550e8400-e29b-41d4-a716-446655440001', default_branch: 'main' },
      acquired: false,
      created: false,
      defaultBranchChangeDenied: true,
    });
    const generateCommandToken = vi.fn(async () => 'delegated-user-token');
    const service = new ReposService(
      {} as never,
      {
        get: () => ({}),
        sessionTokenService: { generateCommandToken },
        settings: { authentication: { secret: 'test-secret' } },
        service: vi.fn(() => ({ patch: vi.fn() })),
      } as unknown as Application
    );

    await expect(
      service.cloneRepository(
        { url: 'https://github.com/preset-io/agor-retry.git', default_branch: 'other' },
        { user: { user_id: '550e8400-e29b-41d4-a716-446655440004', role: 'member' } } as never
      )
    ).rejects.toMatchObject({
      code: 403,
      message: 'Admin access is required to change repository settings',
    });
    expect(generateCommandToken).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('persists clone-exit failure in a fresh write-gated tenant unit', async () => {
    executorMocks.spawnExecutorFireAndForget.mockClear();
    const db = { marker: 'base-db', run: vi.fn() };
    const current = {
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/agor-failed-clone',
      clone_status: 'cloning',
      clone_generation: 1,
    };
    const repos = {
      get: vi.fn(async () => current),
      patch: vi.fn(async (_id: string, data: object) => ({ ...current, ...data })),
    };
    const app = {
      get: () => ({}),
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'repos') return repos;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService(db as never, app);

    await service.cloneRepository({ url: 'https://github.com/preset-io/agor-failed-clone.git' }, {
      tenant: { tenant_id: 'tenant-a', source: 'explicit' },
      user: { user_id: '550e8400-e29b-41d4-a716-446655440004', role: 'member' },
    } as never);
    const spawnOptions = executorMocks.spawnExecutorFireAndForget.mock.calls.at(-1)?.[1] as
      | { onExit?: (code: number | null) => Promise<void> | void }
      | undefined;

    await spawnOptions?.onExit?.(17);

    expect(tenantScopeMocks.withFreshTenantWrite).toHaveBeenCalledWith(
      db,
      'tenant-a',
      expect.any(Function)
    );
    expect(repos.get).toHaveBeenCalledWith(current.repo_id);
    expect(repos.patch).toHaveBeenCalledWith(current.repo_id, {
      clone_status: 'failed',
      clone_generation: 1,
      clone_error: {
        exit_code: 17,
        category: 'unknown',
        message: 'Repository setup worker exited (17) before reporting an outcome.',
      },
    });
  });
});

describe('ReposService.remove branch inventory', () => {
  it('rejects filesystem cleanup while any branch still needs permanent deletion', async () => {
    const repo = {
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/repo',
      repo_type: 'remote',
      local_path: '/managed/repos/preset-io/repo',
    };
    const branches = [
      {
        branch_id: '550e8400-e29b-41d4-a716-446655440002',
        repo_id: repo.repo_id,
        name: 'feature',
        path: getBranchPath('preset-io/repo', 'feature'),
      },
    ];
    repositoryMocks.findAllBranchesByRepoId.mockReset().mockResolvedValue(branches);
    repositoryMocks.lockRepoForBranchInventory.mockReset().mockResolvedValue(repo);
    repositoryMocks.deleteRepo.mockReset().mockResolvedValue(undefined);
    executorMocks.requestExecutor.mockResolvedValueOnce({ success: true, data: {} });
    const branchService = { removeMetadataWithRealtime: vi.fn(async () => undefined) };
    const app = {
      get: () => ({}),
      service: vi.fn((name: string) => {
        if (name === 'branches') return branchService;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const tx = { run: vi.fn() };
    const db = {
      run: vi.fn(),
      transaction: vi.fn(async (work: (transaction: unknown) => Promise<unknown>) => work(tx)),
    };
    const service = new ReposService(db as never, app);
    vi.spyOn(service, 'get').mockResolvedValue(repo as never);

    await expect(
      service.remove(repo.repo_id, {
        query: { cleanup: true },
        tenant: { tenant_id: 'tenant-a', source: 'explicit' },
      } as never)
    ).rejects.toThrow('branches first');

    expect(executorMocks.requestExecutor).not.toHaveBeenCalled();
    expect(repositoryMocks.deleteRepo).not.toHaveBeenCalled();
  });

  it('rejects a large unbounded branch inventory without transport pagination or cascades', async () => {
    const repo = {
      repo_id: '550e8400-e29b-41d4-a716-446655440001',
      slug: 'preset-io/large-repo',
      repo_type: 'remote',
    };
    const branches = Array.from({ length: 10_001 }, (_, index) => ({
      branch_id: `branch-${index}`,
      repo_id: repo.repo_id,
      name: `branch-${index}`,
    }));
    repositoryMocks.findAllBranchesByRepoId.mockReset().mockResolvedValue(branches);
    repositoryMocks.lockRepoForBranchInventory.mockReset().mockResolvedValue(repo);
    repositoryMocks.deleteRepo.mockReset().mockResolvedValue(undefined);

    const branchService = {
      find: vi.fn(async () => {
        throw new Error('transport-paginated find must not be used');
      }),
      removeMetadataWithRealtime: vi.fn(async () => undefined),
    };
    const app = {
      get: () => ({}),
      service: vi.fn((name: string) => {
        if (name === 'branches') return branchService;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const tx = { run: vi.fn() };
    const db = {
      run: vi.fn(),
      transaction: vi.fn(async (work: (transaction: unknown) => Promise<unknown>) => work(tx)),
    };
    const service = new ReposService(db as never, app);
    vi.spyOn(service, 'get').mockResolvedValue(repo as never);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(
        service.remove(repo.repo_id, {
          tenant: { tenant_id: 'tenant-a', source: 'explicit' },
        } as never)
      ).rejects.toThrow('branches first');
    } finally {
      log.mockRestore();
    }

    expect(branchService.find).not.toHaveBeenCalled();
    expect(repositoryMocks.findAllBranchesByRepoId).toHaveBeenNthCalledWith(1, repo.repo_id);
    expect(branchService.removeMetadataWithRealtime).not.toHaveBeenCalled();
    expect(repositoryMocks.deleteRepo).not.toHaveBeenCalled();
  });
});

describe('ReposService branch provisioning lifecycle', () => {
  type BranchesMock = {
    get: ReturnType<typeof vi.fn>;
    patch: ReturnType<typeof vi.fn>;
    find?: ReturnType<typeof vi.fn>;
    emit?: ReturnType<typeof vi.fn>;
  };

  function makeService(branches: BranchesMock, db: unknown = {}) {
    branches.emit ??= vi.fn();
    const app = {
      // Provisioning reads deployment config off the app (impersonation
      // resolution, clone-reference hints, daemon unix user).
      get: () => ({}),
      // Dispatch mints a scoped executor command token before spawning; without
      // this daemon-private singleton the spawn fails closed and never reaches
      // the executor mock.
      sessionTokenService: {
        generateCommandToken: vi.fn(async () => 'delegated-user-token'),
      },
      settings: { authentication: { secret: 'test-secret' } },
      service: vi.fn((name: string) => {
        if (name === 'branches') return branches;
        throw new Error(`Unexpected service: ${name}`);
      }),
    } as unknown as Application;
    const service = new ReposService(db as never, app);
    return { service, app };
  }

  /**
   * Minimal database stand-in that can back a real tenant scope: with a tenant
   * id present, `runWithTenantDatabaseScope` opens a transaction to set the
   * `agor.tenant_id` GUC, so the handle must expose `transaction`.
   */
  function fakeTenantCapableDb() {
    return {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ execute: async () => undefined }),
    };
  }

  function grabOnExit(): (code: number | null) => void {
    const opts = executorMocks.spawnExecutorFireAndForget.mock.calls.at(-1)?.[1] as {
      onExit?: (code: number | null) => void;
    };
    if (!opts?.onExit) throw new Error('expected an onExit safety net to be wired');
    return opts.onExit;
  }

  const branch = (over: Record<string, unknown> = {}) => ({
    branch_id: 'b1',
    repo_id: 'r1',
    name: 'feature',
    path: missingPath(),
    storage_mode: 'worktree' as const,
    created_by: 'user-1',
    filesystem_status: 'creating' as const,
    // Generation owning the in-flight attempt; dispatch must carry it through
    // to the executor and to its own onExit safety net.
    provisioning_attempt_id: 'attempt-1',
    ...over,
  });
  const repo = { repo_id: 'r1', local_path: '/managed/repo', slug: 'acme/app' };

  beforeEach(() => {
    executorMocks.spawnExecutorFireAndForget.mockReset();
    branchRepoMock.claimForProvisioning.mockReset();
    branchRepoMock.markProvisioningFailedIfCreating.mockReset();
    branchRepoMock.findById.mockReset();
    branchRepoMock.resolveUserPermission.mockReset();
    branchRepoMock.acknowledgeProvisioningAttempt.mockReset();
    branchRepoMock.findCreatingPage.mockReset();
    branchRepoMock.acknowledgeProvisioningAttempt.mockImplementation(
      async (_id, acknowledgement) => ({ applied: true, branch: branch(acknowledgement) })
    );
    branchRepoMock.findCreatingPage.mockResolvedValue([]);
    // Sensible defaults: CAS is a no-op unless a test opts in.
    branchRepoMock.markProvisioningFailedIfCreating.mockResolvedValue({
      changed: false,
      branch: branch({ filesystem_status: 'failed' }),
    });
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: false,
      branch: branch({ filesystem_status: 'creating' }),
    });
    branchRepoMock.findById.mockResolvedValue(branch({ filesystem_status: 'failed' }));
    branchRepoMock.resolveUserPermission.mockResolvedValue('all');
  });

  // ---- crash / onExit safety net ------------------------------------------

  it('onExit(non-zero) atomically marks a still-creating branch failed (no .git promotion)', async () => {
    branchRepoMock.markProvisioningFailedIfCreating.mockResolvedValue({
      changed: true,
      branch: branch({ filesystem_status: 'failed' }),
    });
    const { service } = makeService({ get: vi.fn(), patch: vi.fn() });

    await (
      service as unknown as { dispatchBranchProvisioning: (...a: unknown[]) => Promise<void> }
    ).dispatchBranchProvisioning(branch(), repo, 'user-1', undefined, 'create');

    grabOnExit()(1);

    await vi.waitFor(() => {
      expect(branchRepoMock.markProvisioningFailedIfCreating).toHaveBeenCalledWith(
        'b1',
        expect.stringMatching(/provisioning/i),
        // Fenced on the generation this dispatch owned, so a superseded
        // attempt's exit can never fail a newer one.
        'attempt-1'
      );
    });
  });

  it('onExit does NOT promote to ready even when a valid checkout is on disk', async () => {
    // The whole point of the new design: the daemon never infers success from a
    // daemon-local .git path. A crash → failed, and the user retries.
    const dir = makeValidCheckout();
    branchRepoMock.markProvisioningFailedIfCreating.mockResolvedValue({
      changed: true,
      branch: branch({ path: dir, filesystem_status: 'failed' }),
    });
    const patch = vi.fn(async () => ({}));
    const { service } = makeService({ get: vi.fn(), patch });

    await (
      service as unknown as { dispatchBranchProvisioning: (...a: unknown[]) => Promise<void> }
    ).dispatchBranchProvisioning(branch({ path: dir }), repo, 'user-1', undefined, 'create');

    grabOnExit()(1);

    await vi.waitFor(() => {
      expect(branchRepoMock.markProvisioningFailedIfCreating).toHaveBeenCalled();
    });
    // Never a status patch to 'ready'.
    expect(patch).not.toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({ filesystem_status: 'ready' })
    );
  });

  it('onExit code 0 does not touch the row (executor already acked)', async () => {
    const { service } = makeService({ get: vi.fn(), patch: vi.fn() });

    await (
      service as unknown as { dispatchBranchProvisioning: (...a: unknown[]) => Promise<void> }
    ).dispatchBranchProvisioning(branch(), repo, 'user-1', undefined, 'create');

    grabOnExit()(0);
    await new Promise((r) => setImmediate(r));
    expect(branchRepoMock.markProvisioningFailedIfCreating).not.toHaveBeenCalled();
  });

  it('synchronous spawn failure marks the branch failed and returns that row', async () => {
    // Fire-and-forget means no process exists to emit onExit, so the failure
    // has to be recorded inline or the branch stays 'creating' with no signal.
    // The patched row is returned so `createBranch` hands its caller the failed
    // representation rather than a stale 'creating' one.
    executorMocks.spawnExecutorFireAndForget.mockImplementationOnce(() => {
      throw new Error('executor binary not found');
    });
    const patch = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    const { service } = makeService({ get: vi.fn(), patch });

    const result = await (
      service as unknown as { dispatchBranchProvisioning: (...a: unknown[]) => Promise<unknown> }
    ).dispatchBranchProvisioning(branch(), repo, 'user-1', undefined, 'create');

    expect(branchRepoMock.acknowledgeProvisioningAttempt).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({
        filesystem_status: 'failed',
        error_message: expect.stringMatching(/failed to spawn executor/i),
      }),
      'attempt-1',
      'not_launched'
    );
    expect((result as { filesystem_status?: string }).filesystem_status).toBe('failed');
  });

  // ---- retry authorization (branch control, not just view) ----------------
  //
  // The retry writes through the repository CAS, so it never passes the
  // branches-service `patch` hook that normally demands `all`. Reading the
  // branch only proves VIEW access. These pin the explicit in-service gate:
  // without it, any member who can see a failed branch could run provisioning
  // under `branch.created_by`'s execution identity.

  /** A retry request as it arrives over REST/MCP (i.e. with a provider set). */
  const externalParams = (over: Record<string, unknown> = {}) =>
    ({
      provider: 'rest',
      user: { user_id: 'user-2', email: 'fixture@example.test', role: 'member' },
      ...over,
    }) as AuthenticatedParams;

  it('refuses a viewer/member without branch control (no CAS, no dispatch)', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.resolveUserPermission.mockResolvedValue('session');
    const { service } = makeService({ get, patch: vi.fn() });

    await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
      /'all' branch permission or admin access/i
    );
    expect(branchRepoMock.claimForProvisioning).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it.each(['none', 'view', 'session', 'prompt'])(
    'refuses branch permission tier %s',
    async (tier) => {
      const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
      branchRepoMock.resolveUserPermission.mockResolvedValue(tier);
      const { service } = makeService({ get, patch: vi.fn() });

      await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
        /'all' branch permission or admin access/i
      );
      expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
    }
  );

  it('allows a caller with `all` branch permission', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.resolveUserPermission.mockResolvedValue('all');
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning('b1', externalParams());

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledTimes(1);
  });

  it('allows a global admin without consulting branch permission', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning(
      'b1',
      externalParams({ user: { user_id: 'admin-1', role: 'admin' } })
    );

    expect(branchRepoMock.resolveUserPermission).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledTimes(1);
  });

  it('rejects an unauthenticated external caller', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    const { service } = makeService({ get, patch: vi.fn() });

    await expect(
      service.retryBranchProvisioning('b1', externalParams({ user: undefined }))
    ).rejects.toThrow(/authentication required/i);
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('lets the executor service account through (internal plumbing)', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning(
      'b1',
      externalParams({ user: { user_id: 'svc', _isServiceAccount: true } })
    );

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledTimes(1);
  });

  // ---- explicit retry (failed → creating only) ----------------------------

  it('retry on a ready branch is a no-op (no claim, no dispatch)', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'ready' }));
    const { service } = makeService({ get, patch: vi.fn() });

    const result = await service.retryBranchProvisioning('b1', externalParams());

    expect(result.filesystem_status).toBe('ready');
    expect(branchRepoMock.claimForProvisioning).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('retry on a live creating branch is refused (409 in-progress)', async () => {
    // Written by the current daemon lifetime → a materializer may still be
    // running, so retry must not spawn a second one.
    const get = vi.fn(async () =>
      branch({ filesystem_status: 'creating', updated_at: new Date().toISOString() })
    );
    const { service } = makeService({ get, patch: vi.fn() });

    await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
      /in progress/i
    );
    expect(branchRepoMock.markProvisioningFailedIfCreating).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('retry on a creating branch with an unparseable updated_at is refused (fails safe)', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'creating', updated_at: 'garbage' }));
    const { service } = makeService({ get, patch: vi.fn() });

    await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
      /in progress/i
    );
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('does not infer that an old creating branch is orphaned', async () => {
    // Row last written before this process started ⇒ its materializer died with
    // the previous daemon. This is the path that keeps a stranded branch
    // repairable in tenants the startup watchdog never scans.
    const get = vi.fn(async () =>
      branch({ filesystem_status: 'creating', updated_at: '2020-01-01T00:00:00.000Z' })
    );
    const { service } = makeService({ get, patch: vi.fn() });
    await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
      /in progress/i
    );
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('two callers cannot take over a creating branch based on process age', async () => {
    const get = vi.fn(async () =>
      branch({ filesystem_status: 'creating', updated_at: '2020-01-01T00:00:00.000Z' })
    );
    const { service } = makeService({ get, patch: vi.fn() });
    const results = await Promise.allSettled([
      service.retryBranchProvisioning('b1', externalParams()),
      service.retryBranchProvisioning('b1', externalParams()),
    ]);
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('refuses an archived branch even when its status still reads failed', async () => {
    // Archiving normally overwrites filesystem_status, but a branch archived
    // while already `failed` keeps it — so a status-only check would let an
    // archived branch through into provisioning instead of unarchive.
    const get = vi.fn(async () => branch({ filesystem_status: 'failed', archived: true }));
    const { service } = makeService({ get, patch: vi.fn() });

    await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
      /archived/i
    );
    expect(branchRepoMock.claimForProvisioning).not.toHaveBeenCalled();
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('retry on a failed branch atomically claims failed→creating and re-dispatches', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    const result = await service.retryBranchProvisioning('b1', externalParams());

    expect(branchRepoMock.claimForProvisioning).toHaveBeenCalledWith(
      'b1',
      expect.any(String),
      expect.objectContaining({ validate: expect.any(Function) })
    );
    expect(result.filesystem_status).toBe('creating');
    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'git.branch.add',
        params: expect.objectContaining({ provisioningAttemptId: expect.any(String) }),
      }),
      expect.any(Object)
    );
  });

  it('retry of a failed unarchive replays the restore, not a fresh create from base_ref', async () => {
    // A failed unarchive and a failed create both sit in `failed`, so retry
    // cannot infer the operation from lifecycle state alone. The claim carries
    // `provisioning_operation` forward, and the dispatch reads it back — drop
    // either half and retrying a failed restore silently rebuilds the branch
    // from base_ref, discarding the pushed work the restore existed to recover.
    const get = vi.fn(async () =>
      branch({ filesystem_status: 'failed', provisioning_operation: 'restore' })
    );
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating', provisioning_operation: 'restore' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning('b1', externalParams());

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'git.branch.add',
        params: expect.objectContaining({ restoreMode: true }),
      }),
      expect.any(Object)
    );
  });

  it('retry of a failed create does not dispatch in restore mode', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating', provisioning_operation: 'retry' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning('b1', externalParams());

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({ restoreMode: false }),
      }),
      expect.any(Object)
    );
  });

  it('retry publishes a fenced failure if post-commit launch throws', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.claimForProvisioning.mockResolvedValue({ claimed: true, branch: branch() });
    branchRepoMock.markProvisioningFailedIfCreating.mockResolvedValue({
      changed: true,
      branch: branch({
        filesystem_status: 'failed',
        error_message: 'Failed to spawn executor: boom',
      }),
    });
    executorMocks.spawnExecutorFireAndForget.mockImplementation(() => {
      throw new Error('boom');
    });
    const branches = { get, patch: vi.fn(), emit: vi.fn() };
    const { service } = makeService(branches);
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);
    const result = await service.retryBranchProvisioning('b1', externalParams());
    expect(result.filesystem_status).toBe('creating');
    expect(branchRepoMock.markProvisioningFailedIfCreating).toHaveBeenCalledWith(
      'b1',
      'Failed to spawn executor: boom',
      'attempt-1'
    );
    expect(branches.emit).toHaveBeenCalledWith(
      'patched',
      expect.objectContaining({ filesystem_status: 'failed' }),
      expect.anything()
    );
  });

  it.each([true, false])(
    'publishes synchronous failure only for an applied CAS (%s)',
    async (applied) => {
      const emit = vi.fn();
      const failed = branch({ filesystem_status: 'failed', error_message: 'spawn failed' });
      const params = { tenant: { tenant_id: 'tenant-a', source: 'auth_claim' } };
      const { service } = makeService({ get: vi.fn(), patch: vi.fn(), emit });
      branchRepoMock.acknowledgeProvisioningAttempt.mockResolvedValue({ applied, branch: failed });
      executorMocks.spawnExecutorFireAndForget.mockImplementation(() => {
        throw new Error('boom');
      });
      for (const reason of ['create', 'retry', 'restore']) {
        emit.mockClear();
        await (
          service as unknown as {
            dispatchBranchProvisioning: (...args: unknown[]) => Promise<unknown>;
          }
        ).dispatchBranchProvisioning(branch(), repo, 'user-1', params, reason);
        expect(emit).toHaveBeenCalledTimes(applied ? 1 : 0);
        if (applied) {
          expect(emit.mock.calls[0][0]).toBe('patched');
          expect(emit.mock.calls[0][1]).toMatchObject({ filesystem_status: 'failed' });
          expect(emit.mock.calls[0][2].params.tenant).toEqual(params.tenant);
        }
      }
    }
  );

  it("retry runs its CAS inside the caller's tenant database scope", async () => {
    // retryBranchProvisioning is a custom method: no Feathers hook opens a
    // tenant scope for it. In `required_from_auth` the daemon handle is a
    // scope-requiring proxy, so an unscoped repository write throws
    // MissingTenantDatabaseScopeError and retry would be dead in cloud. Assert
    // the ambient tenant at the moment of the CAS — this fails if the wrapping
    // unit of work is removed.
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    let tenantDuringClaim: string | undefined;
    branchRepoMock.claimForProvisioning.mockImplementation(async () => {
      tenantDuringClaim = getCurrentTenantId() as string | undefined;
      return { claimed: true, branch: branch({ filesystem_status: 'creating' }) };
    });
    const { service } = makeService({ get, patch: vi.fn() }, fakeTenantCapableDb());
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning('b1', {
      ...externalParams(),
      tenant: { tenant_id: 'tenant-a', source: 'auth_claim' },
    } as never);

    expect(tenantDuringClaim).toBe('tenant-a');
  });

  it("retry's dispatch — and its late onExit safety net — stay in the caller's tenant", async () => {
    // The CAS scope asserted above is NOT sufficient on its own.
    // `dispatchBranchProvisioning` reads `getCurrentTenantId()` at dispatch time
    // and hands that id to the executor's `onExit`, which re-enters it through
    // `runWithTenantDatabaseScope` long after the request scope has unwound.
    // Remove the tenant wrapper from around the *dispatch* and the CAS test
    // still passes, typecheck still passes — but the safety net's write lands
    // under the wrong tenant (or none). Pin the whole chain: in-scope while
    // dispatching, and the same tenant on the asynchronous failure write.
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    let tenantDuringDispatch: string | undefined;
    executorMocks.spawnExecutorFireAndForget.mockImplementation(() => {
      tenantDuringDispatch = getCurrentTenantId() as string | undefined;
      return undefined as never;
    });
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: true,
      branch: branch({ filesystem_status: 'creating', provisioning_attempt_id: 'attempt-2' }),
    });
    let tenantDuringSafetyNet: string | undefined;
    branchRepoMock.markProvisioningFailedIfCreating.mockImplementation(async () => {
      tenantDuringSafetyNet = getCurrentTenantId() as string | undefined;
      return { changed: true, branch: branch({ filesystem_status: 'failed' }) };
    });
    const { service } = makeService({ get, patch: vi.fn() }, fakeTenantCapableDb());
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await service.retryBranchProvisioning('b1', {
      ...externalParams(),
      tenant: { tenant_id: 'tenant-a', source: 'auth_claim' },
    } as never);

    expect(tenantDuringDispatch).toBe('tenant-a');

    // Executor dies without acknowledging: the late write must re-enter
    // tenant-a, and must be fenced on the generation this retry claimed.
    grabOnExit()(9);

    await vi.waitFor(() => {
      expect(branchRepoMock.markProvisioningFailedIfCreating).toHaveBeenCalledWith(
        'b1',
        expect.stringMatching(/provisioning/i),
        'attempt-2'
      );
    });
    expect(tenantDuringSafetyNet).toBe('tenant-a');
  });

  it('retry that loses the atomic claim (concurrent/double-click) does NOT dispatch a 2nd executor', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    // Another caller already flipped it to creating and won the claim.
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: false,
      branch: branch({ filesystem_status: 'creating' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await expect(service.retryBranchProvisioning('b1', externalParams())).rejects.toThrow(
      'already in progress'
    );

    expect(branchRepoMock.claimForProvisioning).toHaveBeenCalledTimes(1);
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('a racing retry that observes durable ready is a no-op', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    branchRepoMock.claimForProvisioning.mockResolvedValue({
      claimed: false,
      branch: branch({ filesystem_status: 'ready' }),
    });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);
    expect(await service.retryBranchProvisioning('b1', externalParams())).toMatchObject({
      filesystem_status: 'ready',
    });
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });

  it('two concurrent retries against the same failed branch dispatch exactly once', async () => {
    const get = vi.fn(async () => branch({ filesystem_status: 'failed' }));
    // The repo-level CAS is the fence: first call wins the claim, second loses.
    branchRepoMock.claimForProvisioning
      .mockResolvedValueOnce({ claimed: true, branch: branch({ filesystem_status: 'creating' }) })
      .mockResolvedValueOnce({ claimed: false, branch: branch({ filesystem_status: 'creating' }) });
    const { service } = makeService({ get, patch: vi.fn() });
    (service as unknown as { repoRepo: { findById: ReturnType<typeof vi.fn> } }).repoRepo.findById =
      vi.fn(async () => repo);

    await Promise.allSettled([
      service.retryBranchProvisioning('b1', externalParams()),
      service.retryBranchProvisioning('b1', externalParams()),
    ]);

    expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledTimes(1);
  });

  // ---- startup watchdog (interrupted creating → failed) -------------------

  it('watchdog marks every stuck creating branch failed — never recovers or re-dispatches', async () => {
    const stuckA = branch({ branch_id: 'a', filesystem_status: 'creating' });
    const stuckB = branch({ branch_id: 'b', filesystem_status: 'creating' });
    const find = vi.fn(async () => []);
    branchRepoMock.findCreatingPage.mockResolvedValue([stuckA, stuckB]);
    branchRepoMock.markProvisioningFailedIfCreating.mockResolvedValue({
      changed: true,
      branch: branch({ filesystem_status: 'failed' }),
    });
    const { service } = makeService({ get: vi.fn(), patch: vi.fn(), find });

    const summary = await service.reconcileStuckCreatingBranches();

    expect(summary).toEqual({ scanned: 2, failed: 2 });
    expect(branchRepoMock.markProvisioningFailedIfCreating).toHaveBeenCalledTimes(2);
    expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
  });
});

it('routes a server-marked home to the tenant/caller executor without a base-cache dependency', async () => {
  const repoId = '550e8400-e29b-41d4-a716-446655440001';
  const branchId = '550e8400-e29b-41d4-a716-446655440002';
  const userId = '550e8400-e29b-41d4-a716-446655440004';
  const context = { teammate: { kind: 'teammate', displayName: 'Builder' } };
  // Exercise the real branch defaults rather than fabricating the server marker.
  const create = vi.fn(async (data: Partial<Branch>, params?: BranchParams) => ({
    ...(await branchDefaults.applyBranchCreateDefaults(data, params)),
    branch_id: branchId,
  }));
  const boardGet = vi.fn(async () => ({ objects: {} }));
  const app = {
    get: () => ({
      execution: {
        unix_user_mode: 'delegated',
        executor_storage: {
          branch_workspace: 'persistent-per-branch',
          base_repository: 'unavailable',
        },
      },
    }),
    settings: { authentication: { secret: 'test-secret' } },
    sessionTokenService: { generateCommandToken: vi.fn(async () => 'tenant-caller-token') },
    service: (name: string) => {
      if (name === 'branches') return { create, find: vi.fn(async () => []) };
      if (name === 'repos') return service;
      if (name === 'boards') return { get: boardGet };
      if (name === 'board-objects') return { create: vi.fn() };
      throw new Error(`Unexpected service: ${name}`);
    },
  } as unknown as Application;
  const service = new ReposService({} as never, app);
  const branchDefaults = new BranchesService({} as never, app) as unknown as {
    applyBranchCreateDefaults: (
      data: Partial<Branch>,
      params?: BranchParams
    ) => Promise<Partial<Branch>>;
  };
  const repoGet = vi.spyOn(service, 'get').mockResolvedValue({
    repo_id: repoId,
    slug: 'preset-io/agor-teammate',
    remote_url: 'https://github.com/preset-io/agor-teammate.git',
    local_path: '/unmounted/cache',
  } as never);
  delegatedHomeMocks.resolve.mockResolvedValueOnce('caller-home' as never);
  const params = {
    tenant: { tenant_id: 'tenant-a', source: 'jwt' },
    user: { user_id: userId },
  } as never;
  const data = {
    name: 'local-builder',
    ref: 'local-builder',
    createBranch: true,
    sourceBranch: 'template/builder',
    custom_context: context,
    boardId: '550e8400-e29b-41d4-a716-446655440003',
    position: { x: 0, y: 0 },
    storage_mode: 'worktree' as const,
    clone_depth: 1,
  };
  const result = await service.createBranch(repoId, data, params);
  expect(result).toMatchObject({
    filesystem_status: 'creating',
    custom_context: { teammate: { localHome: true } },
  });
  expect(result.path).not.toBe('/unmounted/cache');
  expect(repoGet).toHaveBeenCalledWith(repoId, params);
  expect(boardGet).toHaveBeenCalledWith(data.boardId, params);
  expect(create).toHaveBeenCalledWith(
    expect.objectContaining({ storage_mode: 'clone', base_ref: 'template/builder' }),
    expect.objectContaining(params)
  );
  expect(create.mock.calls[0][0].clone_depth).toBeUndefined();
  expect(executorMocks.spawnExecutorFireAndForget).toHaveBeenCalledWith(
    expect.objectContaining({
      params: expect.objectContaining({ branchId, repoId, userId, useReference: false }),
    }),
    expect.objectContaining({
      delegatedHomeKey: 'caller-home',
      templateVariables: expect.objectContaining({ branch_id: branchId, user_id: userId }),
    })
  );
  // An authorized repo does not authorize a foreign board. No filesystem dispatch.
  create.mockClear();
  executorMocks.spawnExecutorFireAndForget.mockClear();
  boardGet.mockRejectedValueOnce(new Error('Foreign board not found'));
  await expect(service.createBranch(repoId, data, params)).rejects.toThrow('not found');
  expect(create).not.toHaveBeenCalled();
  expect(executorMocks.spawnExecutorFireAndForget).not.toHaveBeenCalled();
});

describe('repository settings admin boundary', () => {
  const repoId = '550e8400-e29b-41d4-a716-446655440001';
  const stored = {
    repo_id: repoId,
    slug: 'acme/app',
    name: 'App',
    repo_type: 'remote',
    remote_url: 'https://github.com/acme/app.git',
    local_path: '/managed/repos/acme/app',
    default_branch: 'main',
  } as Repo;
  const denied = 'Admin access is required to change repository settings';
  const caller = (role: string, over: Partial<RepoParams> = {}) =>
    ({
      provider: 'mcp',
      user: { user_id: 'caller-1', email: 'caller@example.test', role },
      tenant: { tenant_id: 'tenant-a', source: 'explicit' },
      ...over,
    }) as RepoParams;
  const cloneWorker = (role: string, claims: Record<string, unknown> = {}) =>
    caller(role, {
      provider: 'socketio',
      authentication: {
        strategy: 'jwt',
        payload: {
          type: EXECUTOR_SESSION_TOKEN_TYPE,
          purpose: EXECUTOR_COMMAND_TOKEN_PURPOSE,
          session_id: 'git.clone',
          repo_id: repoId,
          clone_generation: 1,
          ...claims,
        },
      },
    });

  const spies: Array<{ mockRestore: () => void }> = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function makeService() {
    const service = new ReposService({} as never, { get: () => ({}) } as unknown as Application);
    const get = vi.spyOn(service, 'get').mockResolvedValue(stored);
    const adapterPatch = vi
      .spyOn(DrizzleService.prototype, 'patch')
      .mockImplementation(async (_id, data) => ({ ...stored, ...data }) as Repo);
    const adapterUpdate = vi
      .spyOn(DrizzleService.prototype, 'update')
      .mockImplementation(async (_id, data) => ({ ...stored, ...data }) as Repo);
    spies.push(get, adapterPatch, adapterUpdate);
    return { service, get, adapterPatch, adapterUpdate };
  }

  it.each([
    { slug: 'acme/existing' },
    { slug: 'not a slug' },
    { remote_url: 'https://attacker.example/app.git' },
    { remote_url: 'not-a-url' },
    { default_branch: 'attacker' },
    { repo_type: 'local' as const },
    { name: 'Renamed' },
    {},
  ])('denies a member updateMetadata %o before validation or lookup', async (patch) => {
    const { service, get, adapterPatch } = makeService();

    await expect(service.updateMetadata(repoId, patch, caller('member'))).rejects.toThrow(denied);
    expect(get).not.toHaveBeenCalled();
    expect(adapterPatch).not.toHaveBeenCalled();
  });

  it.each([
    { slug: 'acme/renamed' as Repo['slug'] },
    { remote_url: 'https://attacker.example/app.git' },
    { default_branch: 'attacker' },
    { repo_type: 'local' as const },
    { name: 'Renamed' },
    { local_path: stored.local_path },
    { clone_status: 'ready' as const },
  ])('denies member and viewer patch/update %o over any transport', async (data) => {
    const { service, get, adapterPatch, adapterUpdate } = makeService();
    for (const params of [
      caller('member'),
      caller('viewer', { provider: 'rest' }),
      caller('member', { provider: 'socketio' }),
    ]) {
      await expect(service.patch(repoId, data, params)).rejects.toThrow(denied);
      await expect(service.update(repoId, data, params)).rejects.toThrow(denied);
    }
    expect(get).not.toHaveBeenCalled();
    expect(adapterPatch).not.toHaveBeenCalled();
    expect(adapterUpdate).not.toHaveBeenCalled();
  });

  it('rejects an external call with no authenticated user', async () => {
    const { service, adapterPatch } = makeService();
    await expect(
      service.patch(repoId, { default_branch: 'x' }, { provider: 'rest' } as RepoParams)
    ).rejects.toThrow('Authentication required');
    expect(adapterPatch).not.toHaveBeenCalled();
  });

  it.each(['admin', 'superadmin'])('lets %s change repository settings', async (role) => {
    const { service, adapterPatch } = makeService();
    const patch = {
      remote_url: 'https://github.com/acme/app-moved.git',
      default_branch: 'develop',
    };

    await expect(service.updateMetadata(repoId, patch, caller(role))).resolves.toMatchObject(patch);
    await service.patch(repoId, { slug: 'acme/renamed' as Repo['slug'] }, caller(role));
    expect(adapterPatch).toHaveBeenCalledTimes(2);
  });

  it('keeps internal daemon and service-account writes working', async () => {
    const { service, adapterPatch } = makeService();
    await service.patch(repoId, { default_branch: 'develop' });
    await service.patch(
      repoId,
      { default_branch: 'develop' },
      caller('member', { user: { user_id: 'svc', role: 'member', _isServiceAccount: true } })
    );
    expect(adapterPatch).toHaveBeenCalledTimes(2);
  });

  it('lets a member-initiated clone worker finalize its own setup fields only', async () => {
    const { service, adapterPatch } = makeService();
    const finalization = {
      local_path: stored.local_path,
      default_branch: 'trunk',
      clone_status: 'ready' as const,
      clone_generation: 1,
      clone_error: null as unknown as undefined,
    };
    const failure = {
      clone_status: 'failed' as const,
      clone_generation: 1,
      clone_error: { exit_code: 1, category: 'unknown' as const, message: 'synthetic failure' },
    };

    await expect(service.patch(repoId, finalization, cloneWorker('member'))).resolves.toMatchObject(
      { default_branch: 'trunk', clone_status: 'ready' }
    );
    await expect(service.patch(repoId, failure, cloneWorker('member'))).resolves.toMatchObject(
      failure
    );
    for (const data of [
      { remote_url: 'https://attacker.example/app.git' },
      { slug: 'acme/renamed' as Repo['slug'] },
      { name: 'Renamed' },
      { repo_type: 'local' as const },
    ]) {
      await expect(
        service.patch(repoId, { ...data, clone_status: 'ready' }, cloneWorker('member'))
      ).rejects.toThrow(denied);
    }
    await expect(
      service.updateMetadata(repoId, { default_branch: 'trunk' }, cloneWorker('member'))
    ).rejects.toThrow(denied);
    expect(adapterPatch).toHaveBeenCalledTimes(2);
  });

  it('binds a clone worker to the repository and attempt signed into its token', async () => {
    const { service, get, adapterPatch } = makeService();
    const otherRepoId = '550e8400-e29b-41d4-a716-446655440099';
    const fenced = { clone_status: 'ready' as const, clone_generation: 1 };

    for (const [id, data, params] of [
      // Another repository, with and without the fence fields.
      [otherRepoId, { default_branch: 'attacker' }, cloneWorker('member')],
      [otherRepoId, { ...fenced, default_branch: 'attacker' }, cloneWorker('member')],
      // Same repository, wrong attempt.
      [repoId, { ...fenced, clone_generation: 2, default_branch: 'x' }, cloneWorker('member')],
      // A write that would skip the generation fence.
      [repoId, { default_branch: 'attacker' }, cloneWorker('member')],
      [repoId, { clone_status: 'ready' as const }, cloneWorker('member')],
      [repoId, { clone_generation: 1, default_branch: 'x' }, cloneWorker('member')],
      // A token with no signed repository or attempt.
      [repoId, fenced, cloneWorker('member', { repo_id: undefined })],
      [repoId, fenced, cloneWorker('member', { clone_generation: undefined })],
    ] as const) {
      await expect(service.patch(id, { ...data }, params)).rejects.toMatchObject({
        code: 403,
        message: denied,
      });
    }
    expect(get).not.toHaveBeenCalled();
    expect(adapterPatch).not.toHaveBeenCalled();
  });
});
