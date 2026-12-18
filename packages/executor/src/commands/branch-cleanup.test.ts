import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BranchMaintenanceRepository,
  BranchWorkspaceOperationRepository,
  RepoRepository,
  runWithTenantDatabaseScope,
} from '@agor/core/db';
import {
  BRANCH_ARCHIVE_COMMAND,
  BRANCH_CLEANUP_COMMAND,
  DEFAULT_BRANCH_CLEANUP_COMMAND,
} from '@agor/core/types';
import { simpleGit } from '@agor/git';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { seedEnvironmentCommandBranch } from '../../../core/src/db/repositories/environment-commands.test-support';
import { dbTest } from '../../../core/src/db/test-helpers';
import { BranchArchivePayloadSchema, type BranchCleanPayload } from '../payload-types';
import { handleBranchArchive, handleBranchClean } from './branch-cleanup';

function payload(cwd: string, command = DEFAULT_BRANCH_CLEANUP_COMMAND): BranchCleanPayload {
  return {
    command: BRANCH_CLEANUP_COMMAND,
    daemonUrl: 'http://127.0.0.1/fixture-only',
    sessionToken: 'fixture-only-token',
    params: {
      branchId: randomUUID(),
      operationId: randomUUID(),
      generation: 1,
      executionId: randomUUID(),
      deadlineAt: Date.now() + 5000,
      filesystemAction: 'cleaned',
      cwd,
      principalBranchAccess: 'write',
      cleanup: { command },
    },
  };
}
beforeEach(() =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"ok":true}', { status: 200 }))
  )
);
afterEach(() => vi.unstubAllGlobals());

it('shares ignored-only cleanup inline with archive, without returning file listings', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agor-cleanup-executor-test-'));
  try {
    await simpleGit(directory).init();
    await writeFile(join(directory, '.gitignore'), '*.disposable\n');
    await writeFile(join(directory, 'secret.disposable'), 'private');
    await writeFile(join(directory, 'keep'), 'retained');
    const request = payload(directory);
    expect(await handleBranchArchive({ ...request, command: BRANCH_ARCHIVE_COMMAND }, {})).toEqual({
      success: true,
    });
    await expect(readFile(join(directory, 'secret.disposable'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(join(directory, 'keep'), 'utf8')).toBe('retained');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('never starts custom cleanup, including commands that create detached children', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agor-detached-cleanup-test-'));
  try {
    const command = `printf started > started; node -e 'const c=require("node:child_process").spawn(process.execPath,["-e", "setTimeout(()=>require(\\"node:fs\\").writeFileSync(\\"late\\",\\"unsafe\\"),100)"],{detached:true,stdio:"ignore"});c.unref()'`;
    expect(await handleBranchClean(payload(directory, command), {})).toMatchObject({
      success: false,
      error: { code: 'CLEANUP_COMMAND_FAILED' },
    });
    await expect(readFile(join(directory, 'started'))).rejects.toMatchObject({ code: 'ENOENT' });
    await new Promise((resolve) => setTimeout(resolve, 250));
    await expect(readFile(join(directory, 'late'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(init!.body as string).action)
    ).toEqual(['claim', 'failed']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects preview, unclaimed execution and missing workspaces without creating them', async () => {
  const directory = join(tmpdir(), `agor-cleanup-absent-${randomUUID()}`);
  const request = payload(directory);
  expect(await handleBranchClean(request, { dryRun: true })).toMatchObject({
    error: { code: 'CLEANUP_PREVIEW_UNSUPPORTED' },
  });
  vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 403 }));
  expect(await handleBranchClean(request, {})).toMatchObject({
    error: { code: 'CLEANUP_NOT_CLAIMED' },
  });
  expect(await handleBranchClean(request, {})).toMatchObject({
    error: { code: 'CLEANUP_COMMAND_FAILED' },
  });
  await expect(readFile(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not clean on rejected claim, or claim success for lost completion', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agor-cleanup-report-test-'));
  try {
    await simpleGit(directory).init();
    await writeFile(join(directory, '.gitignore'), 'cache\n');
    await writeFile(join(directory, 'cache'), 'ignored');
    const request = payload(directory);
    vi.mocked(fetch).mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await handleBranchClean(request, {});
    expect(await readFile(join(directory, 'cache'), 'utf8')).toBe('ignored');
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }))
      .mockRejectedValue(new Error('lost completion'));
    expect(await handleBranchClean(request, {})).toMatchObject({
      error: { code: 'CLEANUP_REPORT_UNKNOWN' },
    });
    await expect(readFile(join(directory, 'cache'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('removal payload cannot contain a branch-shell mount or arbitrary cleanup command', () => {
  const clean = payload('/fixture');
  const {
    cwd: _cwd,
    principalBranchAccess: _access,
    cleanup: _cleanup,
    ...identity
  } = clean.params;
  const request = {
    ...clean,
    command: BRANCH_ARCHIVE_COMMAND,
    params: {
      ...identity,
      filesystemAction: 'deleted',
      removal: {
        branchPath: '/fixture',
        branchesRoot: '/root',
        repoPath: '/repo',
        storageMode: 'clone',
      },
    },
  };
  expect(BranchArchivePayloadSchema.safeParse(request).success).toBe(true);
  expect(
    BranchArchivePayloadSchema.safeParse({
      ...request,
      params: { ...request.params, cwd: '/fixture' },
    }).success
  ).toBe(false);
  expect(
    BranchArchivePayloadSchema.safeParse({
      ...request,
      params: { ...request.params, cleanup: { command: 'arbitrary' } },
    }).success
  ).toBe(false);
});

it.each(['clone', 'worktree'] as const)(
  'archive removes a real %s workspace while retaining neighbors and SDK data',
  async (storageMode) => {
    const root = await mkdtemp(join(tmpdir(), 'agor-archive-remove-test-'));
    try {
      const repoPath = join(root, 'repo');
      const branchesRoot = join(root, 'branches');
      const branchPath = join(branchesRoot, 'org', 'repo', 'victim');
      const neighbor = join(branchesRoot, 'neighbor');
      const home = join(root, 'sdk-home');
      await Promise.all([mkdir(repoPath), mkdir(branchesRoot), mkdir(home)]);
      await mkdir(neighbor);
      await mkdir(dirname(branchPath), { recursive: true });
      await writeFile(join(home, 'retained'), 'sdk');
      const git = simpleGit(repoPath);
      await git.init();
      await git.addConfig('user.name', 'Archive fixture');
      await git.addConfig('user.email', 'archive@example.test');
      await git.commit('fixture', { '--allow-empty': null });
      if (storageMode === 'worktree')
        await git.raw(['worktree', 'add', '-b', 'victim', branchPath]);
      else await mkdir(branchPath, { recursive: true });
      await writeFile(join(branchPath, 'discard'), 'workspace');
      const request = payload(branchPath);
      const {
        cwd: _cwd,
        principalBranchAccess: _access,
        cleanup: _cleanup,
        ...identity
      } = request.params;
      expect(
        await handleBranchArchive(
          {
            ...request,
            command: BRANCH_ARCHIVE_COMMAND,
            params: {
              ...identity,
              filesystemAction: 'deleted',
              removal: { branchPath, branchesRoot, repoPath, storageMode },
            },
          },
          {}
        )
      ).toEqual({ success: true });
      await expect(readFile(join(branchPath, 'discard'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(join(home, 'retained'), 'utf8')).toBe('sdk');
      await writeFile(join(neighbor, 'still-here'), 'retained');
      if (storageMode === 'worktree') expect((await git.branchLocal()).all).toContain('victim');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

dbTest(
  'a checkout survives competing maintenance and the real checked executor records exact deletion',
  async ({ db }) => {
    const root = await mkdtemp(join(tmpdir(), 'agor-checked-archive-receipt-'));
    try {
      const repoPath = join(root, 'repo');
      const branchesRoot = join(root, 'branches');
      const branchPath = join(branchesRoot, 'test', 'repo', 'checked');
      await mkdir(repoPath);
      await mkdir(dirname(branchPath), { recursive: true });
      const git = simpleGit(repoPath);
      await git.init();
      await git.addConfig('user.name', 'Checked archive fixture');
      await git.addConfig('user.email', 'archive@example.test');
      await git.commit('fixture', { '--allow-empty': null });
      await git.raw(['worktree', 'add', '-b', 'checked', branchPath]);
      await writeFile(join(branchPath, 'protected-until-claim'), 'workspace');

      await runWithTenantDatabaseScope(db, 'default', async (scoped) => {
        const { branch, user } = await seedEnvironmentCommandBranch(scoped, { path: branchPath });
        await new RepoRepository(scoped).update(branch.repo_id, { local_path: repoPath });
        const maintenance = new BranchMaintenanceRepository(scoped);
        const operations = new BranchWorkspaceOperationRepository(scoped);
        const authorize = async () => {};
        const prepare = async () => {
          const preflight = await maintenance.getArchivePrecondition(
            branch.branch_id,
            user.user_id,
            authorize
          );
          return {
            precondition: {
              preconditionSha256: preflight.precondition_sha256,
              requestId: randomUUID().replaceAll('-', ''),
            },
            operation: {
              action: 'archive' as const,
              filesystem_action: 'deleted' as const,
              status: 'accepted' as const,
              requested_by: user.user_id,
              requested_at: new Date().toISOString(),
              deadline_at: new Date(Date.now() + 60_000).toISOString(),
            },
            snapshot: {
              repo_id: branch.repo_id,
              path: branchPath,
              repo_path: repoPath,
              storage_mode: 'worktree' as const,
            },
          };
        };
        const first = await prepare();
        const { claim: competing } = await maintenance.claim(
          branch.branch_id,
          'workspace_write',
          user.user_id
        );
        await expect(
          maintenance.claim(branch.branch_id, 'cleanup', user.user_id, authorize, first)
        ).rejects.toThrow(/already in progress/);
        expect(await readFile(join(branchPath, 'protected-until-claim'), 'utf8')).toBe('workspace');
        expect(
          await maintenance.getArchiveReceipt(
            branch.branch_id,
            user.user_id,
            first.precondition,
            authorize
          )
        ).toMatchObject({
          outcome: 'rejected',
          rejection_reason: 'competing_maintenance',
          conflicting_operation_id: competing.operation_id,
        });
        await maintenance.release(competing);

        const retry = await prepare();
        const { claim } = await maintenance.claim(
          branch.branch_id,
          'cleanup',
          user.user_id,
          authorize,
          retry
        );
        await operations.archiveMetadata(claim);
        const execution = await maintenance.beginExecution(claim);
        await expect(
          maintenance.claim(branch.branch_id, 'workspace_write', user.user_id)
        ).rejects.toThrow(/already in progress/);
        vi.stubGlobal(
          'fetch',
          vi.fn(async (_url, options) => {
            const report = JSON.parse(String(options?.body));
            expect(report).toMatchObject({
              branch_id: branch.branch_id,
              operation_id: claim.operation_id,
              generation: claim.generation,
              execution_id: execution,
            });
            if (report.action === 'claim')
              await maintenance.claimExecution(claim, execution, (tx) =>
                operations.validateLaunch(tx, claim)
              );
            else if (report.action === 'started') await operations.started(claim, execution);
            else {
              expect(report.action).toBe('succeeded');
              await operations.finish(claim, execution, 'succeeded');
            }
            return new Response('{"ok":true}', { status: 200 });
          })
        );
        expect(
          await handleBranchArchive(
            {
              command: BRANCH_ARCHIVE_COMMAND,
              daemonUrl: 'http://127.0.0.1/fixture-only',
              sessionToken: 'fixture-only-token',
              params: {
                branchId: branch.branch_id,
                operationId: claim.operation_id,
                generation: claim.generation,
                executionId: execution,
                deadlineAt: Date.parse(retry.operation.deadline_at),
                filesystemAction: 'deleted',
                removal: { branchPath, branchesRoot, repoPath, storageMode: 'worktree' },
              },
            },
            {}
          )
        ).toEqual({ success: true });
        await expect(readFile(join(branchPath, 'protected-until-claim'))).rejects.toMatchObject({
          code: 'ENOENT',
        });
        await operations.dismissNotification(branch.branch_id, claim.operation_id, async () => {});
        const receipt = await maintenance.getArchiveReceipt(
          branch.branch_id,
          user.user_id,
          retry.precondition,
          authorize
        );
        expect(receipt).toMatchObject({
          outcome: 'succeeded',
          operation_id: claim.operation_id,
          filesystem_status: 'deleted',
          current_filesystem_status: 'deleted',
          current_archived: true,
          finished_at: expect.any(String),
        });
        expect(receipt.current_checkout_incarnation).toBe(receipt.checkout_incarnation);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
