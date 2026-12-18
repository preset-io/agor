import { getBranchPath } from '@agor/core/config';
import {
  BoardRepository,
  BranchMaintenanceRepository,
  BranchRepository,
  BranchWorkspaceOperationRepository,
  branches as branchRows,
  CapabilityPolicyRepository,
  createTenantScopedDatabaseProxy,
  EnvironmentCommandRepository,
  eq,
  generateId,
  RepoRepository,
  runWithTenantDatabaseScope,
  SessionRepository,
  select,
  TaskRepository,
  UserApiKeysRepository,
  UsersRepository,
  update,
} from '@agor/core/db';
import type {
  AuthenticatedParams,
  BranchArchivePreconditionEvidence,
  BranchFilesystemAction,
  TenantID,
} from '@agor/core/types';
import { afterEach, expect, vi } from 'vitest';
import { seedEnvironmentCommandBranch } from '../../../../packages/core/src/db/repositories/environment-commands.test-support';
import { dbTest, setTestBranchUserRole } from '../../../../packages/core/src/db/test-helpers';
import { archiveMcpFixture } from '../../test/branch-archive-fixture';
import {
  EXECUTOR_COMMAND_TOKEN_PURPOSE,
  EXECUTOR_SESSION_TOKEN_PURPOSE,
  EXECUTOR_SESSION_TOKEN_TYPE,
} from '../auth/executor-session-token';
import { requestExecutor, spawnExecutor } from '../utils/spawn-executor';

vi.mock('../utils/spawn-executor', () => ({
  requestExecutor: vi.fn(),
  spawnExecutor: vi.fn(),
  getDaemonUrl: () => 'http://fixture.invalid',
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
});

const checkedArchiveRequestId = '01d238acfbc94620a759a98dc75d53a5';

for (const blocker of [
  'new empty session',
  'new terminal task',
  'new active task',
  'changed task status',
  'changed pull request',
  'changed primary owner',
  'cleanup protection',
  'unverified termination',
  'active environment',
  'unknown environment outcome',
] as const) {
  dbTest(`checked archive rejects ${blocker} before dispatch`, async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const branches = new BranchRepository(db);
    const sessions = new SessionRepository(db);
    const sessionInput = {
      branch_id: branch.branch_id,
      agentic_tool: 'codex' as const,
      created_by: user.user_id,
    };
    const session = await sessions.create(sessionInput);
    const tasks = new TaskRepository(db);
    const taskInput = { session_id: session.session_id, created_by: user.user_id };
    const existingTask =
      blocker === 'changed task status'
        ? await tasks.create({ ...taskInput, status: 'queued' })
        : blocker === 'unverified termination'
          ? await tasks.create({
              ...taskInput,
              status: 'failed',
              sdk_failure: {
                reason: 'termination_unverified',
                detected_at: new Date().toISOString(),
                tool: 'codex',
                termination: 'unverified',
              },
            })
          : undefined;
    if (blocker === 'active environment' || blocker === 'unknown environment outcome') {
      const commands = new EnvironmentCommandRepository(db);
      const attemptId = generateId();
      const command = await commands.admit({
        branch,
        userId: user.user_id,
        action: 'start',
        attemptId,
      });
      if (blocker === 'unknown environment outcome') {
        await commands.report({
          branch_id: branch.branch_id,
          action: 'start',
          attempt_id: attemptId,
          kind: 'claim',
        });
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.parse(command.command_attempt!.result_deadline) + 1);
        expect(await commands.expire(branch.branch_id)).toBe(true);
        vi.useRealTimers();
        expect((await branches.findById(branch.branch_id))?.environment_instance).toMatchObject({
          status: 'error',
          last_command: { status: 'unknown' },
        });
      }
    }
    const actor =
      blocker === 'changed primary owner'
        ? await new UsersRepository(db).create({ email: 'manager@example.test', role: 'member' })
        : user;
    if (actor !== user) {
      await setTestBranchUserRole(
        db,
        branch.branch_id,
        actor.user_id,
        'manager',
        'write',
        user.user_id
      );
    }
    const { rawKey } = await new UserApiKeysRepository(db).create(actor.user_id, 'archive fixture');
    const fixture = await archiveMcpFixture(db);
    try {
      const read = await fixture.call(rawKey, 'agor_branches_get_archive_precondition', {
        branchId: branch.branch_id,
      });
      expect(read.result?.isError, JSON.stringify(read)).not.toBe(true);
      const evidence = JSON.parse(
        read.result!.content[0]!.text
      ) as BranchArchivePreconditionEvidence;
      expect(evidence).toMatchObject({
        contract_version: 2,
        branch_id: branch.branch_id,
        repo_id: branch.repo_id,
        name: branch.name,
        pull_request_url: null,
        primary_owner_user_id: user.user_id,
        path: branch.path,
        storage_mode: branch.storage_mode,
        provisioning_attempt_id: null,
        checkout_incarnation: expect.stringMatching(/^[a-f0-9]{64}$/),
        sessions: [session.session_id],
        tasks: existingTask
          ? [
              {
                task_id: existingTask.task_id,
                session_id: session.session_id,
                status: existingTask.status,
              },
            ]
          : [],
        cleanup_protected: false,
      });
      if (blocker === 'new empty session') await sessions.create(sessionInput);
      if (blocker === 'new terminal task' || blocker === 'new active task') {
        await tasks.create({
          ...taskInput,
          status: blocker === 'new terminal task' ? 'completed' : 'queued',
        });
      }
      if (blocker === 'changed task status')
        await tasks.update(existingTask!.task_id, { status: 'completed' });
      if (blocker === 'changed pull request') {
        const pullRequestUrl = 'https://example.test/org/project/pull/42';
        await branches.update(branch.branch_id, { pull_request_url: pullRequestUrl });
        const updated = await fixture.call(rawKey, 'agor_branches_get_archive_precondition', {
          branchId: branch.branch_id,
        });
        expect(updated.result?.isError, JSON.stringify(updated)).not.toBe(true);
        expect(JSON.parse(updated.result!.content[0]!.text)).toMatchObject({
          pull_request_url: pullRequestUrl,
        });
      }
      if (blocker === 'changed primary owner') {
        const successor = await new UsersRepository(db).create({
          email: 'successor@example.test',
          role: 'member',
        });
        await new CapabilityPolicyRepository(db).transferPrimaryOwner('branch', branch.branch_id, {
          expected_owner_user_id: user.user_id,
          target_user_id: successor.user_id,
        });
        const updated = await fixture.call(rawKey, 'agor_branches_get_archive_precondition', {
          branchId: branch.branch_id,
        });
        expect(updated.result?.isError, JSON.stringify(updated)).not.toBe(true);
        expect(JSON.parse(updated.result!.content[0]!.text)).toMatchObject({
          primary_owner_user_id: successor.user_id,
        });
      }
      if (blocker === 'cleanup protection')
        await branches.update(branch.branch_id, { cleanup_protected: true });
      const readRow = () =>
        select(db).from(branchRows).where(eq(branchRows.branch_id, branch.branch_id)).one();
      const beforeRejection = await readRow();
      const archive = await fixture.call(rawKey, 'agor_branches_archive', {
        branchId: branch.branch_id,
        filesystemAction: 'deleted',
        archivePrecondition: {
          preconditionSha256: evidence.precondition_sha256,
          requestId: checkedArchiveRequestId,
        },
      });
      expect(archive.result?.isError, JSON.stringify(archive)).not.toBe(true);
      const rejection = {
        'new empty session': 'precondition_changed',
        'new terminal task': 'precondition_changed',
        'new active task': 'precondition_changed',
        'changed task status': 'precondition_changed',
        'changed pull request': 'precondition_changed',
        'changed primary owner': 'precondition_changed',
        'cleanup protection': 'cleanup_protected',
        'unverified termination': 'task_termination_unverified',
        'active environment': 'managed_environment_active',
        'unknown environment outcome': 'managed_environment_unknown',
      }[blocker];
      expect(JSON.parse(archive.result!.content[0]!.text)).toEqual({
        success: false,
        archive_rejection: {
          request_id: checkedArchiveRequestId,
          precondition_sha256: evidence.precondition_sha256,
          reason: rejection,
        },
      });
      const receipt = await fixture.call(
        rawKey,
        'agor_branches_get_archive_receipt',
        {
          branchId: branch.branch_id,
          requestId: checkedArchiveRequestId,
          preconditionSha256: evidence.precondition_sha256,
        },
        true
      );
      expect(receipt.result?.isError, JSON.stringify(receipt)).not.toBe(true);
      expect(JSON.parse(receipt.result!.content[0]!.text)).toMatchObject({
        contract_version: 2,
        branch_id: branch.branch_id,
        request_id: checkedArchiveRequestId,
        precondition_sha256: evidence.precondition_sha256,
        requested_by: actor.user_id,
        checkout_incarnation: evidence.checkout_incarnation,
        outcome: 'rejected',
        rejection_reason: rejection,
      });
      expect(await readRow()).toEqual(beforeRejection);
      const current = await branches.findById(branch.branch_id);
      expect(current).toMatchObject({ archived: false, filesystem_status: 'ready' });
      expect(current?.workspace_operation).toBeUndefined();
      expect(spawnExecutor).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  });
}

dbTest(
  'direct MCP and archive route reject misspelled preconditions before archive',
  async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const { rawKey } = await new UserApiKeysRepository(db).create(user.user_id, 'archive fixture');
    const fixture = await archiveMcpFixture(db);
    const malformed = {
      filesystemAction: 'deleted' as const,
      archive_precondition: {
        preconditionSha256: 'a'.repeat(64),
        requestId: checkedArchiveRequestId,
      },
    };
    try {
      const archive = vi.spyOn(fixture.service, 'archiveOrDelete');
      const response = await fixture.call(rawKey, 'agor_branches_archive', {
        branchId: branch.branch_id,
        ...malformed,
      });
      expect(response.result?.isError || !!response.error, JSON.stringify(response)).toBe(true);
      expect(JSON.stringify(response)).toContain('archive_precondition');
      await expect(
        fixture.app
          .service('/branches/:id/archive-or-delete')
          .create(
            { metadataAction: 'archive', ...malformed },
            { provider: 'rest', authenticated: true, user, route: { id: branch.branch_id } }
          )
      ).rejects.toThrow('Invalid branch archive/delete options');
      expect(archive).not.toHaveBeenCalled();
      expect(spawnExecutor).not.toHaveBeenCalled();
      expect(await new BranchRepository(db).findById(branch.branch_id)).toMatchObject({
        archived: false,
        filesystem_status: 'ready',
      });
    } finally {
      await fixture.close();
    }
  }
);

dbTest(
  'checked archive can reprepare after protection clears and persists correlated results',
  async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db, {
      path: getBranchPath('test/archive', 'checked'),
    });
    const branches = new BranchRepository(db);
    const sessions = new SessionRepository(db);
    const sessionInput = {
      branch_id: branch.branch_id,
      agentic_tool: 'codex' as const,
      created_by: user.user_id,
    };
    const session = await sessions.create(sessionInput);
    const tasks = new TaskRepository(db);
    const taskInput = { session_id: session.session_id, created_by: user.user_id };
    const completedTask = await tasks.create({ ...taskInput, status: 'completed' });
    const { rawKey } = await new UserApiKeysRepository(db).create(user.user_id, 'archive fixture');
    const fixture = await archiveMcpFixture(db);
    try {
      Object.assign(fixture.app, {
        sessionTokenService: {
          generateCommandToken: vi.fn().mockResolvedValue('disposable-unused-token'),
        },
      });
      vi.spyOn(
        fixture.service as unknown as {
          resolveEnvironmentExecutorContext: (typeof fixture.service)['resolveEnvironmentExecutorContext'];
        },
        'resolveEnvironmentExecutorContext'
      ).mockResolvedValue({
        env: {},
        sandboxMounts: {},
        executionUserId: user.user_id,
        branchFsAccess: 'write',
      });
      const begin = vi.spyOn(BranchMaintenanceRepository.prototype, 'beginExecution');
      const details = await fixture.call(rawKey, 'agor_get_tool_details', {
        tool_name: 'agor_branches_get_archive_precondition',
      });
      expect(JSON.parse(details.result!.content[0]!.text)).toMatchObject({
        usage: { execute_with: { tool_name: 'agor_branches_get_archive_precondition' } },
      });
      const read = await fixture.call(
        rawKey,
        'agor_branches_get_archive_precondition',
        {
          branchId: branch.branch_id,
        },
        true
      );
      expect(read.result?.isError, JSON.stringify(read)).not.toBe(true);
      const evidence = JSON.parse(
        read.result!.content[0]!.text
      ) as BranchArchivePreconditionEvidence;
      expect(evidence.tasks).toEqual([
        { task_id: completedTask.task_id, session_id: session.session_id, status: 'completed' },
      ]);
      await branches.update(branch.branch_id, { cleanup_protected: true });
      const rejected = await fixture.call(
        rawKey,
        'agor_branches_archive',
        {
          branchId: branch.branch_id,
          filesystemAction: 'deleted',
          archivePrecondition: {
            preconditionSha256: evidence.precondition_sha256,
            requestId: checkedArchiveRequestId,
          },
        },
        true
      );
      expect(rejected.result?.isError, JSON.stringify(rejected)).not.toBe(true);
      expect(JSON.parse(rejected.result!.content[0]!.text)).toEqual({
        success: false,
        archive_rejection: {
          request_id: checkedArchiveRequestId,
          precondition_sha256: evidence.precondition_sha256,
          reason: 'cleanup_protected',
        },
      });
      expect((await branches.findById(branch.branch_id))?.workspace_operation).toBeUndefined();
      expect(spawnExecutor).not.toHaveBeenCalled();
      await branches.update(branch.branch_id, { cleanup_protected: false });
      const pending = await fixture.call(
        rawKey,
        'agor_branches_get_archive_precondition',
        { branchId: branch.branch_id },
        true
      );
      expect(pending.result?.isError, JSON.stringify(pending)).not.toBe(true);
      const pendingEvidence = JSON.parse(
        pending.result!.content[0]!.text
      ) as BranchArchivePreconditionEvidence;
      const { claim: competing } = await new BranchMaintenanceRepository(db).claim(
        branch.branch_id,
        'workspace_write',
        user.user_id
      );
      const competingRequestId = '1d90aabd23a549058d43c63de1020bba';
      const concurrencyArgs = {
        branchId: branch.branch_id,
        filesystemAction: 'deleted',
        archivePrecondition: {
          requestId: competingRequestId,
          preconditionSha256: pendingEvidence.precondition_sha256,
        },
      };
      const conflict = await fixture.call(rawKey, 'agor_branches_archive', concurrencyArgs, true);
      expect(conflict.result?.isError, JSON.stringify(conflict)).not.toBe(true);
      expect(JSON.parse(conflict.result!.content[0]!.text)).toEqual({
        success: false,
        archive_rejection: {
          request_id: competingRequestId,
          precondition_sha256: pendingEvidence.precondition_sha256,
          reason: 'competing_maintenance',
          conflicting_operation_id: competing.operation_id,
          conflicting_generation: competing.generation,
        },
      });
      expect(spawnExecutor).not.toHaveBeenCalled();
      await new BranchMaintenanceRepository(db).release(competing);
      const exactConflictReplay = await fixture.call(
        rawKey,
        'agor_branches_archive',
        concurrencyArgs,
        true
      );
      expect(exactConflictReplay.result?.content).toEqual(conflict.result?.content);
      const refreshed = await fixture.call(
        rawKey,
        'agor_branches_get_archive_precondition',
        { branchId: branch.branch_id },
        true
      );
      expect(refreshed.result?.isError, JSON.stringify(refreshed)).not.toBe(true);
      const current = JSON.parse(
        refreshed.result!.content[0]!.text
      ) as BranchArchivePreconditionEvidence;
      const retryRequestId = '2d90aabd23a549058d43c63de1020bba';
      const archiveArgs = {
        branchId: branch.branch_id,
        filesystemAction: 'deleted',
        archivePrecondition: {
          preconditionSha256: current.precondition_sha256,
          requestId: retryRequestId,
        },
      };
      const archive = await fixture.call(rawKey, 'agor_branches_archive', archiveArgs, true);
      expect(archive.result?.isError, JSON.stringify(archive)).not.toBe(true);
      expect(spawnExecutor).toHaveBeenCalledTimes(1);
      const correlation = {
        archive_request_id: retryRequestId,
        archive_precondition_sha256: current.precondition_sha256,
      };
      expect(JSON.parse(archive.result!.content[0]!.text)).toMatchObject({
        branch: { workspace_operation: { ...correlation, status: 'accepted' } },
      });
      expect(await branches.findById(branch.branch_id)).toMatchObject({
        archived: true,
        filesystem_status: 'ready',
        workspace_operation: { ...correlation, status: 'accepted' },
      });
      await expect(sessions.create(sessionInput)).rejects.toThrow(/archived|maintenance/i);
      await expect(tasks.create({ ...taskInput, status: 'queued' })).rejects.toThrow(
        /archived|maintenance/i
      );
      await expect(branches.update(branch.branch_id, { cleanup_protected: true })).rejects.toThrow(
        'maintenance'
      );
      await expect(
        new EnvironmentCommandRepository(db).admit({
          branch,
          userId: user.user_id,
          action: 'start',
          attemptId: generateId(),
        })
      ).rejects.toThrow(/archived|maintenance/i);
      const claim = begin.mock.calls[0]![0];
      const execution = await begin.mock.results[0]!.value;
      const operations = new BranchWorkspaceOperationRepository(db);
      await new BranchMaintenanceRepository(db).claimExecution(claim, execution, (tx) =>
        operations.validateLaunch(tx, claim)
      );
      await operations.finish(claim, execution, 'succeeded');
      const readback = await fixture.call(
        rawKey,
        'agor_branches_get',
        { branchId: branch.branch_id },
        true
      );
      expect(readback.result?.isError, JSON.stringify(readback)).not.toBe(true);
      expect(JSON.parse(readback.result!.content[0]!.text)).toMatchObject({
        archived: true,
        filesystem_status: 'deleted',
        workspace_operation: { ...correlation, status: 'succeeded' },
      });
      await operations.dismissNotification(branch.branch_id, claim.operation_id, async () => {});
      expect((await branches.findById(branch.branch_id))?.workspace_operation).toBeUndefined();
      const lookupArgs = {
        branchId: branch.branch_id,
        requestId: retryRequestId,
        preconditionSha256: current.precondition_sha256,
      };
      const finished = await fixture.call(
        rawKey,
        'agor_branches_get_archive_receipt',
        lookupArgs,
        true
      );
      expect(finished.result?.isError, JSON.stringify(finished)).not.toBe(true);
      const expectedTerminal = {
        contract_version: 2,
        branch_id: branch.branch_id,
        requested_by: user.user_id,
        request_id: retryRequestId,
        precondition_sha256: current.precondition_sha256,
        checkout_incarnation: current.checkout_incarnation,
        operation_id: claim.operation_id,
        outcome: 'succeeded',
        filesystem_status: 'deleted',
        finished_at: expect.any(String),
      };
      expect(JSON.parse(finished.result!.content[0]!.text)).toMatchObject({
        ...expectedTerminal,
        current_checkout_incarnation: current.checkout_incarnation,
        current_archived: true,
        current_filesystem_status: 'deleted',
      });
      const replay = await fixture.call(rawKey, 'agor_branches_archive', archiveArgs);
      expect(replay.result?.isError, JSON.stringify(replay)).toBe(true);
      expect(JSON.stringify(replay)).toContain('already has a workspace operation');
      expect(JSON.stringify(replay)).not.toContain('archive_rejection');
      const wrongDigest = 'b'.repeat(64);
      const mismatched = await fixture.call(
        rawKey,
        'agor_branches_archive',
        {
          ...archiveArgs,
          archivePrecondition: {
            ...archiveArgs.archivePrecondition,
            preconditionSha256: wrongDigest,
          },
        },
        true
      );
      expect(mismatched.result?.isError, JSON.stringify(mismatched)).toBe(true);
      expect(JSON.stringify(mismatched)).not.toContain('archive_rejection');
      const wrongReceipt = await fixture.call(
        rawKey,
        'agor_branches_get_archive_receipt',
        {
          ...lookupArgs,
          preconditionSha256: wrongDigest,
        },
        true
      );
      expect(wrongReceipt.result?.isError, JSON.stringify(wrongReceipt)).toBe(true);
      // Model a newer provisioning generation at the same physical path without invoking a real restore.
      const previous = (await select(db)
        .from(branchRows)
        .where(eq(branchRows.branch_id, branch.branch_id))
        .one())!;
      await update(db, branchRows)
        .set({
          archived: false,
          filesystem_status: 'ready',
          data: { ...previous.data, provisioning_attempt_id: generateId() },
        })
        .where(eq(branchRows.branch_id, branch.branch_id))
        .run();
      const replaced = await fixture.call(
        rawKey,
        'agor_branches_get_archive_receipt',
        lookupArgs,
        true
      );
      expect(replaced.result?.isError, JSON.stringify(replaced)).not.toBe(true);
      const receiptAfterRestore = JSON.parse(replaced.result!.content[0]!.text);
      expect(receiptAfterRestore).toMatchObject({
        ...expectedTerminal,
        current_archived: false,
        current_filesystem_status: 'ready',
      });
      expect(receiptAfterRestore.current_checkout_incarnation).not.toBe(
        current.checkout_incarnation
      );
      expect(spawnExecutor).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  }
);

dbTest('checked archive failures after admission do not certify non-admission', async ({ db }) => {
  const { branch, user } = await seedEnvironmentCommandBranch(db, {
    path: getBranchPath('test/archive', 'checked-post-admission'),
  });
  const { rawKey } = await new UserApiKeysRepository(db).create(user.user_id, 'archive fixture');
  const fixture = await archiveMcpFixture(db);
  try {
    vi.spyOn(
      fixture.service as unknown as {
        resolveEnvironmentExecutorContext: (typeof fixture.service)['resolveEnvironmentExecutorContext'];
      },
      'resolveEnvironmentExecutorContext'
    ).mockRejectedValue(new Error('Fixture failure after checked admission'));
    const precondition = await fixture.call(rawKey, 'agor_branches_get_archive_precondition', {
      branchId: branch.branch_id,
    });
    expect(precondition.result?.isError, JSON.stringify(precondition)).not.toBe(true);
    const evidence = JSON.parse(
      precondition.result!.content[0]!.text
    ) as BranchArchivePreconditionEvidence;
    const archive = await fixture.call(rawKey, 'agor_branches_archive', {
      branchId: branch.branch_id,
      filesystemAction: 'deleted',
      archivePrecondition: {
        preconditionSha256: evidence.precondition_sha256,
        requestId: checkedArchiveRequestId,
      },
    });
    expect(archive.result?.isError, JSON.stringify(archive)).toBe(true);
    expect(JSON.stringify(archive)).not.toContain('archive_rejection');
    expect(await new BranchRepository(db).findById(branch.branch_id)).toMatchObject({
      archived: false,
      filesystem_status: 'ready',
      workspace_operation: {
        status: 'failed',
        archive_request_id: checkedArchiveRequestId,
        archive_precondition_sha256: evidence.precondition_sha256,
      },
    });
    expect(spawnExecutor).not.toHaveBeenCalled();
  } finally {
    await fixture.close();
  }
});

for (const facade of [false, true]) {
  for (const [filesystemAction, policyEnabled] of [
    [undefined, false],
    [undefined, true],
    ['preserved', true],
    ['cleaned', true],
    ['deleted', true],
  ] as const) {
    dbTest(
      `authenticated MCP archive ${filesystemAction ?? 'default'} (facade=${facade}, policy=${policyEnabled}) uses owned writes, not public patches`,
      async ({ db }) => {
        const { branch, user } = await seedEnvironmentCommandBranch(db, {
          path: getBranchPath('test/archive', 'branch'),
        });
        const { rawKey } = await new UserApiKeysRepository(db).create(
          user.user_id,
          'archive fixture'
        );
        await new RepoRepository(db).update(branch.repo_id, {
          cleanup_policy: {
            enabled: policyEnabled,
            command: 'git clean -fdX',
            allow_branch_protection: true,
          },
        });
        const fixture = await archiveMcpFixture(db);
        try {
          vi.mocked(requestExecutor).mockResolvedValue({
            success: true,
            data: { branchId: branch.branch_id, exists: true, kind: 'directory' },
          });
          // No command token is used against a daemon: both executor boundaries are stubbed.
          Object.assign(fixture.app, {
            sessionTokenService: {
              generateCommandToken: vi.fn().mockResolvedValue('disposable-unused-token'),
            },
          });
          vi.spyOn(
            fixture.service as unknown as {
              resolveEnvironmentExecutorContext: (typeof fixture.service)['resolveEnvironmentExecutorContext'];
            },
            'resolveEnvironmentExecutorContext'
          ).mockResolvedValue({
            env: {},
            sandboxMounts: {},
            executionUserId: user.user_id,
            branchFsAccess: 'write',
          });
          const patch = vi.spyOn(fixture.service, 'patch');
          const begin = vi.spyOn(BranchMaintenanceRepository.prototype, 'beginExecution');
          const archive = vi.spyOn(fixture.service, 'archiveOrDelete');
          const response = await fixture.call(
            rawKey,
            'agor_branches_archive',
            { branchId: branch.branch_id, ...(filesystemAction ? { filesystemAction } : {}) },
            facade
          );
          expect(response.status).toBe(200);
          expect(response.error).toBeUndefined();
          expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
          expect(archive).toHaveBeenCalledWith(
            branch.branch_id,
            expect.anything(),
            expect.objectContaining({
              provider: 'mcp',
              authenticated: true,
              user: expect.objectContaining({ user_id: user.user_id }),
            })
          );
          expect(patch).not.toHaveBeenCalled();
          const effectiveAction = filesystemAction ?? (policyEnabled ? 'cleaned' : 'preserved');
          const files = effectiveAction !== 'preserved';
          expect(await new BranchRepository(db).findById(branch.branch_id)).toMatchObject({
            archived: true,
            filesystem_status: 'ready',
            workspace_operation: { status: files ? 'accepted' : 'succeeded' },
          });
          expect(spawnExecutor).toHaveBeenCalledTimes(files ? 1 : 0);
          expect(requestExecutor).toHaveBeenCalledTimes(effectiveAction === 'cleaned' ? 1 : 0);
          if (files)
            expect(spawnExecutor).toHaveBeenCalledWith(
              expect.objectContaining({
                command: 'branch.archive',
                params: expect.objectContaining({
                  branchId: branch.branch_id,
                  filesystemAction: effectiveAction,
                }),
              }),
              expect.anything()
            );
          if (files) {
            // Settle only this disposable claim; executor/report authentication and
            // actual storage removal have separate boundary fixtures.
            const claim = begin.mock.calls[0]![0];
            const execution = await begin.mock.results[0]!.value;
            const operations = new BranchWorkspaceOperationRepository(db);
            await new BranchMaintenanceRepository(db).claimExecution(claim, execution, (tx) =>
              operations.validateLaunch(tx, claim)
            );
            await operations.finish(claim, execution, 'succeeded');
            expect(await new BranchRepository(db).findById(branch.branch_id)).toMatchObject({
              archived: true,
              filesystem_status: effectiveAction,
              workspace_operation: { status: 'succeeded' },
            });
            expect(patch).not.toHaveBeenCalled();
          }
        } finally {
          await fixture.close();
        }
      }
    );
  }
}

dbTest(
  'authenticated archive requires Manager and writable files; external status writes remain rejected',
  async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const member = await new UsersRepository(db).create({
      email: 'archive-member@example.test',
      role: 'member',
    });
    const { rawKey } = await new UserApiKeysRepository(db).create(
      member.user_id,
      'archive fixture'
    );
    const fixture = await archiveMcpFixture(db);
    try {
      for (const action of ['preserved', 'cleaned', 'deleted'] as BranchFilesystemAction[]) {
        await setTestBranchUserRole(
          db,
          branch.branch_id,
          member.user_id,
          'collaborator',
          'write',
          user.user_id
        );
        const denied = await fixture.call(
          rawKey,
          'agor_branches_archive',
          { branchId: branch.branch_id, filesystemAction: action },
          true
        );
        expect(denied.result?.isError).toBe(true);
      }
      await setTestBranchUserRole(
        db,
        branch.branch_id,
        member.user_id,
        'manager',
        'read',
        user.user_id
      );
      for (const action of ['cleaned', 'deleted']) {
        const denied = await fixture.call(rawKey, 'agor_branches_archive', {
          branchId: branch.branch_id,
          filesystemAction: action,
        });
        expect(denied.result?.isError).toBe(true);
        expect(JSON.stringify(denied)).toContain('filesystem write');
      }
      for (const filesystem_status of [
        'ready',
        'failed',
        'preserved',
        'cleaned',
        'deleted',
      ] as const) {
        await expect(
          fixture.service.patch(branch.branch_id, { filesystem_status }, { provider: 'mcp', user })
        ).rejects.toThrow('filesystem_status is managed by branch materialization.');
      }
      expect((await new BranchRepository(db).findById(branch.branch_id))?.archived).toBe(false);
      expect(spawnExecutor).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
  }
);

dbTest(
  'materialization status exception remains bound to the exact executor command and branch',
  async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const fixture = await archiveMcpFixture(db);
    try {
      const payload = {
        type: EXECUTOR_SESSION_TOKEN_TYPE,
        purpose: EXECUTOR_COMMAND_TOKEN_PURPOSE,
        session_id: 'git.branch.add',
        branch_id: branch.branch_id,
        tenant_id: 'default',
        sub: user.user_id,
        provisioning_attempt_id: undefined as string | undefined,
      };
      const params = (token: typeof payload): AuthenticatedParams => ({
        provider: 'rest',
        user,
        tenant: { tenant_id: 'default' as TenantID, source: 'explicit' },
        authentication: { strategy: 'jwt', payload: token },
      });
      // Service-level payload fixtures, not minted credentials or live executor identities.
      for (const token of [
        { ...payload, purpose: EXECUTOR_SESSION_TOKEN_PURPOSE },
        { ...payload, session_id: 'branch.archive' },
        { ...payload, branch_id: generateId() },
      ]) {
        await expect(
          fixture.service.patch(branch.branch_id, { filesystem_status: 'ready' }, params(token))
        ).rejects.toThrow('filesystem_status is managed');
      }
      for (const filesystem_status of ['preserved', 'cleaned', 'deleted'] as const) {
        await expect(
          fixture.service.patch(branch.branch_id, { filesystem_status }, params(payload))
        ).rejects.toThrow('filesystem_status is managed');
      }
      await runWithTenantDatabaseScope(db, 'default', async () => {
        const branches = new BranchRepository(db);
        // A valid command token cannot overwrite an already-terminal branch.
        await expect(
          fixture.service.patch(branch.branch_id, { filesystem_status: 'failed' }, params(payload))
        ).resolves.toMatchObject({ filesystem_status: 'ready' });
        await branches.update(branch.branch_id, { filesystem_status: 'cleaned' });
        for (const filesystem_status of ['failed', 'ready'] as const) {
          // Each terminal acknowledgement must belong to its own active attempt.
          const attemptId = generateId();
          expect(
            (await branches.claimForProvisioning(branch.branch_id, attemptId, { restore: true }))
              .claimed
          ).toBe(true);
          const current = params({ ...payload, provisioning_attempt_id: attemptId });
          await expect(
            fixture.service.patch(
              branch.branch_id,
              {
                provisioning_claim: true,
                provisioning_attempt_id: attemptId,
                repo_id: branch.repo_id,
              },
              current as never
            )
          ).resolves.toMatchObject({ filesystem_status: 'creating' });
          await expect(
            fixture.service.patch(
              branch.branch_id,
              { filesystem_status, provisioning_attempt_id: attemptId },
              current
            )
          ).resolves.toMatchObject({ filesystem_status });
          const staleOutcome = filesystem_status === 'ready' ? 'failed' : 'ready';
          await expect(
            fixture.service.patch(
              branch.branch_id,
              { filesystem_status: staleOutcome, provisioning_attempt_id: attemptId },
              current
            )
          ).resolves.toMatchObject({ filesystem_status });
        }
      });
    } finally {
      await fixture.close();
    }
  }
);

dbTest('archive cannot bypass active-work admission even when preserving files', async ({ db }) => {
  const { branch, user } = await seedEnvironmentCommandBranch(db);
  const { rawKey } = await new UserApiKeysRepository(db).create(user.user_id, 'archive fixture');
  await new BranchRepository(db).update(branch.branch_id, {
    environment_instance: { status: 'running' },
  });
  const fixture = await archiveMcpFixture(db);
  try {
    const response = await fixture.call(rawKey, 'agor_branches_archive', {
      branchId: branch.branch_id,
      filesystemAction: 'preserved',
    });
    expect(response.result?.isError).toBe(true);
    expect(JSON.stringify(response)).toContain('environment is active');
    expect((await new BranchRepository(db).findById(branch.branch_id))?.archived).toBe(false);
    expect(spawnExecutor).not.toHaveBeenCalled();
  } finally {
    await fixture.close();
  }
});

for (const filesystemAction of ['preserved', 'deleted'] as const) {
  dbTest(
    `MCP ${filesystemAction} archive publishes and returns the archived branch`,
    async ({ db }) => {
      const { branch, user } = await seedEnvironmentCommandBranch(db);
      const { rawKey } = await new UserApiKeysRepository(db).create(
        user.user_id,
        'archive fixture'
      );
      const fixture = await archiveMcpFixture(db);
      try {
        Object.assign(fixture.app, {
          sessionTokenService: {
            generateCommandToken: vi.fn().mockResolvedValue('disposable-unused-token'),
          },
        });
        vi.spyOn(
          fixture.service as unknown as {
            resolveEnvironmentExecutorContext: (typeof fixture.service)['resolveEnvironmentExecutorContext'];
          },
          'resolveEnvironmentExecutorContext'
        ).mockResolvedValue({
          env: {},
          sandboxMounts: {},
          executionUserId: user.user_id,
          branchFsAccess: 'write',
        });
        const patched = vi.fn();
        fixture.app.service('branches').on('patched', patched);
        const response = await fixture.call(rawKey, 'agor_branches_archive', {
          branchId: branch.branch_id,
          filesystemAction,
        });
        expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
        expect((await new BranchRepository(db).findById(branch.branch_id))?.archived).toBe(true);
        // Clients evict a branch only when the realtime patch says it is archived.
        expect(patched).toHaveBeenCalledOnce();
        expect(patched).toHaveBeenCalledWith(
          expect.objectContaining({ branch_id: branch.branch_id, archived: true }),
          expect.anything()
        );
        expect(JSON.parse(response.result!.content[0]!.text).branch).toMatchObject({
          archived: true,
        });
      } finally {
        await fixture.close();
      }
    }
  );
}

dbTest(
  'MCP unarchive returns the restored branch, not the prefetched archived row',
  async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const branches = new BranchRepository(db);
    await branches.update(branch.branch_id, { archived: true, filesystem_status: 'preserved' });
    const { rawKey } = await new UserApiKeysRepository(db).create(user.user_id, 'archive fixture');
    const fixture = await archiveMcpFixture(db);
    try {
      // Restoration's executor owner is out of scope; commit only its archived flip.
      fixture.app.use(
        'repos',
        {
          async get() {
            throw new Error('unused');
          },
          retryBranchProvisioning: (id: string) => branches.update(id, { archived: false }),
        },
        { methods: ['get', 'retryBranchProvisioning'] }
      );
      const response = await fixture.call(rawKey, 'agor_branches_unarchive', {
        branchId: branch.branch_id,
      });
      expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
      expect((await branches.findById(branch.branch_id))?.archived).toBe(false);
      expect(JSON.parse(response.result!.content[0]!.text).branch).toMatchObject({
        archived: false,
      });
    } finally {
      await fixture.close();
    }
  }
);

dbTest(
  'explicit-board unarchive compares the committed board, not the cached row',
  async ({ db }) => {
    const { branch, user } = await seedEnvironmentCommandBranch(db);
    const branches = new BranchRepository(db);
    const boards = new BoardRepository(db);
    const requested = await boards.create({ name: 'Requested', created_by: user.user_id });
    const other = await boards.create({ name: 'Other', created_by: user.user_id });
    const archived = await branches.update(branch.branch_id, {
      archived: true,
      filesystem_status: 'preserved',
      board_id: requested.board_id,
    });
    const fixture = await archiveMcpFixture(db);
    try {
      fixture.app.use(
        'repos',
        {
          async get() {
            throw new Error('unused');
          },
          // Joins the unarchive admission transaction, as the real admission does.
          retryBranchProvisioning: (id: string) =>
            new BranchRepository(createTenantScopedDatabaseProxy(db)).update(id, {
              archived: false,
            }),
        },
        { methods: ['get', 'retryBranchProvisioning'] }
      );
      // Placement is already present; board-object restoration is not under test.
      Object.assign(fixture.service, {
        boardObjectsService: { findByBranchId: async () => ({ object_id: 'existing' }) },
      });
      const service = fixture.app.service('branches') as unknown as typeof fixture.service;
      const move = vi.spyOn(service, 'patch').mockResolvedValue(archived as never);
      // The route's authorization hook cached the request-start row (on Requested);
      // a concurrent move to Other commits before the unarchive admission lock.
      await branches.update(branch.branch_id, { board_id: other.board_id });
      await service.unarchive(branch.branch_id, { boardId: requested.board_id }, {
        provider: 'rest',
        user,
        tenant: { tenant_id: 'default', source: 'explicit' },
        branch: archived,
      } as never);
      expect(move).toHaveBeenCalledWith(
        branch.branch_id,
        { board_id: requested.board_id },
        expect.anything()
      );
    } finally {
      await fixture.close();
    }
  }
);
