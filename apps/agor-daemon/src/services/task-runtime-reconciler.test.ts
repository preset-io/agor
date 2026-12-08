import { getCurrentTenantId } from '@agor/core/db';
import { TaskStatus } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';

const requestTermination = vi.hoisted(() => vi.fn());
const beginTermination = vi.hoisted(() => vi.fn());
vi.mock('../termination-coordinator.js', () => ({
  requestExecutorTermination: requestTermination,
  beginExecutorTermination: beginTermination,
}));

import { TaskRuntimeReconciler } from './task-runtime-reconciler.js';

describe('scheduled run deadline', () => {
  it.each([true, false])('only requests its verified initial task (%s)', async (exactTask) => {
    beginTermination.mockClear().mockResolvedValue({ status: TaskStatus.STOPPING });
    const deadline = { version: 1, closeout_at: 100, stop_at: 200, next_tick_at: 300 };
    const task = {
      task_id: 'task-a',
      session_id: 'session-a',
      status: TaskStatus.AWAITING_PERMISSION,
      metadata: { scheduled_run_deadline: { ...deadline, schedule_id: 'schedule-a' } },
    };
    const session = {
      scheduled_from_branch: 'branch-a',
      schedule_id: 'schedule-a',
      custom_context: {
        scheduled_run: {
          initial_task_id: exactTask ? task.task_id : 'different-task',
          execution_deadline: deadline,
        },
      },
    };
    const reconciler = new TaskRuntimeReconciler({
      app: {
        service: (name: string) => ({
          get: async (id: string) => {
            expect(getCurrentTenantId()).toBe('tenant-a');
            if (name === 'sessions') {
              expect(id).toBe(task.session_id);
              return session;
            }
            expect(id).toBe(task.task_id);
            return task;
          },
        }),
      } as never,
      db: {} as never,
      config: { interval_ms: 1000 } as never,
      workIdentity: { instanceId: 'new-daemon', bootId: 'test' },
    });
    Reflect.set(reconciler, 'discoverCandidates', async () => [
      { task_id: task.task_id, tenant_id: 'tenant-a', kind: 'scheduled_deadline' },
    ]);
    Reflect.set(
      reconciler,
      'runInFreshTenantWriteDatabase',
      async (tenant: string, work: () => Promise<unknown>) => {
        expect(tenant).toBe('tenant-a');
        expect(getCurrentTenantId()).toBe(tenant);
        return work();
      }
    );
    expect(await reconciler.checkOnce()).toMatchObject({
      scheduledDeadlineCandidates: 1,
      processed: exactTask ? 1 : 0,
      failures: 0,
    });
    if (exactTask) {
      expect(beginTermination).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          taskId: task.task_id,
          expectedStatus: TaskStatus.AWAITING_PERMISSION,
          requestedBy: { requested_via: 'agor' },
          params: expect.objectContaining({
            tenant: expect.objectContaining({ tenant_id: 'tenant-a' }),
          }),
        })
      );
    } else {
      expect(beginTermination).not.toHaveBeenCalled();
    }
  });
});

describe('remote pre-connect startup policy', () => {
  it.each([false, true])(
    'warns without automatic containment even with a cleanup helper (%s)',
    async (configured) => {
      requestTermination.mockClear();
      const task = {
        task_id: 'task-a',
        session_id: 'session-a',
        status: TaskStatus.DISPATCHING,
        executor_mode: 'templated',
      };
      const warning = vi.fn().mockResolvedValue(task);
      const get = vi.fn(async () => {
        expect(getCurrentTenantId()).toBe('tenant-a');
        return task;
      });
      const reconciler = new TaskRuntimeReconciler({
        app: {
          get: () => ({
            execution: { executor_cleanup_command_template: configured ? 'helper' : undefined },
          }),
          service: () => ({ get, recordExecutorStartupWarning: warning }),
        } as never,
        db: {} as never,
        config: { interval_ms: 1000 } as never,
        workIdentity: { instanceId: 'test', bootId: 'test' },
      });
      // Bounded routing fixture: discovery already proved the startup deadline.
      Reflect.set(reconciler, 'discoverCandidates', async () => [
        {
          task_id: task.task_id,
          tenant_id: 'tenant-a',
          kind: 'dispatch_timeout',
        },
      ]);
      Reflect.set(
        reconciler,
        'runInFreshTenantWriteDatabase',
        async (tenant: string, work: () => Promise<unknown>) => {
          expect(tenant).toBe('tenant-a');
          expect(getCurrentTenantId()).toBe(tenant);
          return work();
        }
      );
      expect(await reconciler.checkOnce()).toMatchObject({ processed: 1, failures: 0 });
      expect(warning).toHaveBeenCalledWith(
        task.task_id,
        expect.stringContaining('still waiting'),
        expect.objectContaining({ tenant: expect.objectContaining({ tenant_id: 'tenant-a' }) })
      );
      expect(requestTermination).not.toHaveBeenCalled();
    }
  );
});
