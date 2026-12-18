/**
 * TOCTOU on the "Switch tool" swap: `canSwitchTool` is evaluated once when
 * the picker opens (session has zero tasks), but on a multiplayer canvas a
 * task can land on that same session — another tab, a collaborator, an MCP
 * `agor_sessions_prompt` call — before the swap *completes* and
 * `chooseAgenticTool` calls `sessions.remove(replacingSessionId)`. Without a
 * server-side re-check, that remove cascade-deletes the now-in-flight
 * session and its task with no confirmation.
 *
 * The client marks a swap-triggered removal via `query._swapReplace` so the
 * daemon can refuse *that* removal (Conflict) while leaving a normal,
 * user-intentional delete of a session with history unaffected.
 */
import {
  BranchMaintenanceRepository,
  BranchRepository,
  generateId,
  RepoRepository,
  runWithTenantDatabaseScope,
  SessionRepository,
  TaskRepository,
} from '@agor/core/db';
import type { Application } from '@agor/core/feathers';
import type { Session, Task, UUID } from '@agor/core/types';
import { SessionStatus, TaskStatus } from '@agor/core/types';
import { describe, expect } from 'vitest';
import { ownedDbTest as dbTest } from '../../../../packages/core/src/db/test-helpers';
import { SessionsService } from './sessions';

const STUB_APP = {} as unknown as Application;

async function createBranch(db: any): Promise<UUID> {
  const repoRepo = new RepoRepository(db);
  const branchRepo = new BranchRepository(db);
  const repo = await repoRepo.create({
    repo_id: generateId(),
    slug: `repo-${generateId()}`,
    name: 'Test Repo',
    repo_type: 'remote' as const,
    remote_url: 'https://github.com/test/repo.git',
    local_path: '/tmp/test-repo',
    default_branch: 'main',
  });
  const branch = await branchRepo.create({
    branch_id: generateId(),
    repo_id: repo.repo_id,
    name: 'feature',
    ref: 'feature',
    branch_unique_id: Math.floor(Math.random() * 1_000_000),
    path: `/tmp/test-repo/${generateId()}`,
    base_ref: 'main',
    new_branch: false,
    created_by: 'test-user' as UUID,
  });
  return branch.branch_id as UUID;
}

async function createSession(
  db: any,
  branchId: UUID,
  overrides: Partial<Session> = {}
): Promise<UUID> {
  const sessionRepo = new SessionRepository(db);
  const session = await sessionRepo.create({
    session_id: generateId(),
    branch_id: branchId,
    agentic_tool: 'claude-code',
    status: SessionStatus.IDLE,
    created_by: 'test-user' as UUID,
    tasks: [],
    contextFiles: [],
    genealogy: { children: [] },
    ...overrides,
  });
  return session.session_id as UUID;
}

async function createTask(db: any, sessionId: UUID, overrides: Partial<Task> = {}): Promise<UUID> {
  const taskRepo = new TaskRepository(db);
  const task = await taskRepo.create({
    task_id: generateId(),
    session_id: sessionId,
    created_by: 'test-user' as UUID,
    full_prompt: 'Do a thing',
    status: TaskStatus.RUNNING,
    message_range: { start_index: 0, end_index: 2, start_timestamp: new Date().toISOString() },
    git_state: { ref_at_start: 'main', sha_at_start: 'abc123' },
    ...overrides,
  });
  return task.task_id as UUID;
}

describe('SessionsService.remove — swap-replace TOCTOU guard', () => {
  dbTest(
    'refuses a _swapReplace removal when a task has landed on the session since the swap was initiated',
    async ({ db }) => {
      const service = new SessionsService(db, STUB_APP);
      const branchId = await createBranch(db);
      const sessionId = await createSession(db, branchId);

      // Simulates the TOCTOU window: the picker opened while the session had
      // zero tasks, but a task lands (another tab / collaborator / MCP call)
      // before the swap's remove() call reaches the server.
      await createTask(db, sessionId);

      await expect(
        service.remove(sessionId, { query: { _swapReplace: true } } as any)
      ).rejects.toThrow(/gained.*task/i);

      const sessionRepo = new SessionRepository(db);
      const stillThere = await sessionRepo.findById(sessionId);
      expect(stillThere).not.toBeNull();
    }
  );

  dbTest('allows a _swapReplace removal when the session still has zero tasks', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const branchId = await createBranch(db);
    const sessionId = await createSession(db, branchId);

    const removed = (await service.remove(sessionId, {
      query: { _swapReplace: true },
    } as any)) as Session;
    expect(removed.session_id).toBe(sessionId);

    const sessionRepo = new SessionRepository(db);
    expect(await sessionRepo.findById(sessionId)).toBeNull();
  });

  dbTest(
    'refuses a normal delete while a task is unfinished so its executor lease cannot be orphaned',
    async ({ db }) => {
      const service = new SessionsService(db, STUB_APP);
      const branchId = await createBranch(db);
      const sessionId = await createSession(db, branchId);
      const taskId = await createTask(db, sessionId);

      await expect(service.remove(sessionId)).rejects.toThrow(/unfinished tasks/i);

      const sessionRepo = new SessionRepository(db);
      const taskRepo = new TaskRepository(db);
      expect(await sessionRepo.findById(sessionId)).not.toBeNull();
      expect(await taskRepo.findById(taskId)).not.toBeNull();
    }
  );

  dbTest('allows a normal delete after every task reaches a terminal state', async ({ db }) => {
    const service = new SessionsService(db, STUB_APP);
    const branchId = await createBranch(db);
    const sessionId = await createSession(db, branchId);
    await createTask(db, sessionId, { status: TaskStatus.COMPLETED });

    const removed = (await service.remove(sessionId)) as Session;
    expect(removed.session_id).toBe(sessionId);

    const sessionRepo = new SessionRepository(db);
    expect(await sessionRepo.findById(sessionId)).toBeNull();
  });

  dbTest(
    'retains the entire tree when a child was force-failed without verified termination',
    async ({ db }) => {
      const service = new SessionsService(db, STUB_APP);
      const branchId = await createBranch(db);
      const root = await createSession(db, branchId);
      const otherChild = await createSession(db, branchId, {
        genealogy: { parent_session_id: root, children: [] },
      });
      const affected = await createSession(db, branchId, {
        genealogy: { parent_session_id: root, children: [] },
      });
      const taskId = await createTask(db, affected);
      const tasks = new TaskRepository(db);
      const requested = await tasks.claimTermination({
        taskId,
        cause: 'user_stop',
        errorMessage: 'Requested Stop',
      });
      await tasks.claimTerminationCoordination({
        taskId,
        claimToken: 'owner',
        leaseDurationMs: 30000,
        instanceId: 'daemon',
        bootId: 'boot',
      });
      await tasks.settleTermination({
        taskId,
        outcome: 'unverified',
        coordinationToken: 'owner',
        errorMessage: 'Process may still exist',
        sdkFailure: {
          reason: 'termination_unverified',
          tool: 'codex',
          termination: 'unverified',
          detected_at: new Date().toISOString(),
        },
      });
      await expect(
        tasks.settleTermination({
          taskId,
          outcome: 'forced_unverified',
          expectedTerminationRequestedAt: requested.task.termination_request!.requested_at,
          errorMessage: 'Operator force-failed',
        })
      ).resolves.toMatchObject({ outcome: 'transitioned', task: { status: TaskStatus.FAILED } });
      await expect(tasks.hasUnverifiedTerminationForBranch(branchId)).resolves.toBe(true);
      await expect(service.remove(root)).rejects.toThrow(/unverified termination/i);
      const sessions = new SessionRepository(db);
      await expect(sessions.delete(affected)).rejects.toThrow(/unverified termination/i);
      const target = await createBranch(db);
      await expect(sessions.update(affected, { branch_id: target })).rejects.toThrow(
        /unverified termination/i
      );
      for (const id of [root, affected, otherChild])
        expect(await sessions.findById(id)).not.toBeNull();
      expect(await tasks.findById(taskId)).not.toBeNull();
    }
  );

  dbTest(
    'permits relocation and deletion after verified absence without a cooperative acknowledgement',
    async ({ db }) => {
      const branchId = await createBranch(db);
      const target = await createBranch(db);
      const sessionId = await createSession(db, branchId);
      const taskId = await createTask(db, sessionId);
      const tasks = new TaskRepository(db);
      await tasks.claimTermination({ taskId, cause: 'user_stop', errorMessage: 'Requested Stop' });
      await tasks.claimTerminationCoordination({
        taskId,
        claimToken: 'owner',
        leaseDurationMs: 30000,
        instanceId: 'daemon',
        bootId: 'boot',
      });
      const result = await tasks.settleTermination({
        taskId,
        outcome: 'verified_absent',
        coordinationToken: 'owner',
      });
      expect(result.outcome).toBe('transitioned');
      expect(result.task.termination_request?.executor_quiesced_at).toBeUndefined();
      expect(result.task.sdk_failure).toBeUndefined();
      await expect(tasks.hasUnverifiedTerminationForBranch(branchId)).resolves.toBe(false);
      const sessions = new SessionRepository(db);
      await expect(sessions.update(sessionId, { branch_id: target })).resolves.toMatchObject({
        branch_id: target,
      });
      await sessions.delete(sessionId);
      expect(await sessions.findById(sessionId)).toBeNull();
    }
  );

  dbTest.for([
    { mode: 'templated', unverified: false, allows: true },
    { mode: 'templated', unverified: true, allows: false },
    { mode: 'local', unverified: false, allows: false },
  ] as const)(
    'historical $mode cooperative stop with unverified=$unverified has the expected archive and session authority',
    async ({ mode, unverified, allows }, { db: raw }) => {
      await runWithTenantDatabaseScope(raw, 'default', async (db) => {
        const branchId = await createBranch(db);
        const branch = (await new BranchRepository(db).findById(branchId))!;
        const target = await createBranch(db);
        const sessionId = await createSession(db, branchId);
        const quiescedAt = '2026-06-01T00:00:02.000Z';
        await createTask(db, sessionId, {
          status: TaskStatus.STOPPED,
          executor_mode: mode,
          executor_connected_at: '2026-06-01T00:00:00.000Z',
          completed_at: '2026-06-01T00:00:03.000Z',
          termination_request: {
            cause: 'user_stop',
            requested_at: '2026-06-01T00:00:01.000Z',
            executor_quiesced_at: quiescedAt,
          },
          ...(unverified
            ? {
                sdk_failure: {
                  reason: 'termination_unverified',
                  detected_at: quiescedAt,
                  tool: 'codex',
                  termination: 'unverified',
                },
              }
            : {}),
        });
        const maintenance = new BranchMaintenanceRepository(db);
        const authorize = async () => {};
        const precondition = await maintenance.getArchivePrecondition(
          branchId,
          branch.created_by,
          authorize
        );
        const archive = () =>
          maintenance.claim(branchId, 'cleanup', branch.created_by, authorize, {
            precondition: {
              preconditionSha256: precondition.precondition_sha256,
              requestId: generateId().replaceAll('-', ''),
            },
            operation: {
              action: 'archive',
              filesystem_action: 'deleted',
              status: 'accepted',
              requested_by: branch.created_by,
              requested_at: new Date().toISOString(),
              deadline_at: new Date(Date.now() + 60_000).toISOString(),
            },
            snapshot: {
              repo_id: branch.repo_id,
              path: branch.path,
              repo_path: '/tmp/test-repo',
              storage_mode: 'worktree',
            },
          });
        const sessions = new SessionRepository(db);
        if (allows) {
          const { claim, acquired } = await archive();
          expect(acquired).toBe(true);
          await maintenance.release(claim);
          await expect(sessions.update(sessionId, { branch_id: target })).resolves.toMatchObject({
            branch_id: target,
          });
          await sessions.delete(sessionId);
          expect(await sessions.findById(sessionId)).toBeNull();
        } else {
          await expect(archive()).rejects.toThrow(/termination is unverified/);
          await expect(sessions.update(sessionId, { branch_id: target })).rejects.toThrow(
            /unverified termination/
          );
          await expect(sessions.delete(sessionId)).rejects.toThrow(/unverified termination/);
        }
      });
    }
  );
});
