import { runWithTenantContext } from '@agor/core/db';
import type { Task, User } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_TASK_START_RETRIES,
  planTaskStartRetry,
  submitTaskStartRetry,
} from './task-start-recovery.js';

const failed = {
  task_id: '019fd900-0000-7000-8000-000000000060',
  status: TaskStatus.FAILED,
  error_message: 'write CONNECTION_CLOSED db.example.invalid:5432',
} as Task;
const recovery = {
  status: 'pending',
  expires_at: '2099-01-01T00:00:00Z',
  launch_options: { stream: true },
} as const;

describe('task start recovery eligibility', () => {
  it('requires a launch-catch verdict, not persisted diagnostic text', () => {
    expect(planTaskStartRetry(failed)).toBeNull();
    expect(
      planTaskStartRetry({
        ...failed,
        error_message: 'Failed query: update tasks params: text',
        metadata: { startup_recovery: recovery },
      })
    ).not.toBeNull();
  });

  it('retains the originating tenant and Task actor instead of ambient caller identity', async () => {
    const task = {
      ...failed,
      session_id: '019fd900-0000-7000-8000-000000000061',
      created_by: 'task-actor',
      full_prompt: 'turn',
      metadata: { startup_recovery: recovery },
    } as Task;
    const submit = vi.fn(async () => task);
    const user = { user_id: task.created_by } as User;
    await runWithTenantContext('unrelated-tenant', () =>
      submitTaskStartRetry(submit, user, task, planTaskStartRetry(task)!, 'originating-tenant')
    );
    expect(submit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        user,
        tenant: { tenant_id: 'originating-tenant', source: 'explicit' },
      })
    );
  });

  it.each(['completion_callback', 'is_agor_callback', 'system_authored', 'widget_id'])(
    'does not replay automated prompt semantics it cannot preserve: %s',
    (field) => {
      expect(
        planTaskStartRetry({ ...failed, metadata: { startup_recovery: recovery, [field]: true } })
      ).toBeNull();
    }
  );

  it('preserves the recorded permission mode and stream setting on re-admission', async () => {
    const task = {
      ...failed,
      full_prompt: 'turn',
      metadata: {
        startup_recovery: {
          ...recovery,
          launch_options: { permissionMode: 'plan', stream: false },
        },
      },
    } as Task;
    const submit = vi.fn(async () => task);
    await submitTaskStartRetry(
      submit,
      { user_id: task.created_by } as User,
      task,
      { attempt: 1, rootTaskId: task.task_id, retryTaskId: task.task_id },
      'originating-tenant'
    );
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: 'plan', stream: false }),
      expect.anything()
    );
  });

  it('stops re-admission at the retry cap', () => {
    for (let attempt = 0; attempt <= MAX_TASK_START_RETRIES; attempt++) {
      const plan = planTaskStartRetry({
        ...failed,
        metadata: {
          startup_recovery: recovery,
          startup_retry: { root_task_id: failed.task_id, attempt },
        },
      });
      expect(plan?.attempt ?? null).toBe(attempt < MAX_TASK_START_RETRIES ? attempt + 1 : null);
    }
  });

  it('does not silence a retry abandoned during daemon shutdown', () => {
    expect(
      planTaskStartRetry({
        ...failed,
        metadata: { startup_recovery: { ...recovery, expires_at: '2000-01-01T00:00:00Z' } },
      })
    ).toBeNull();
  });
});
