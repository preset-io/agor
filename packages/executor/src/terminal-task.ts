/**
 * Terminal-status helpers for the executor's fail-safe paths.
 *
 * The executor has three fail-safe paths that try to mark a task terminal —
 * the top-level catch in `AgorExecutor.start()`, the `uncaughtException` handler, and the
 * `unhandledRejection` handler. The SDK handler (`base-executor`) is
 * the authoritative writer for terminal state and stamps a richer payload
 * (timing, `git_state.sha_at_end`, normalized SDK responses). If that
 * inner path already ran, the fail-safe paths must NOT redundantly emit a
 * second `'patched'` event — that's the bug the UI saw as
 * "chime plays twice".
 * Signals instead request fenced containment and never use this fallback.
 *
 * Lives outside `index.ts` so the helper and its constant don't pollute
 * the package's public surface, and so the unit tests don't have to
 * import from the file that bootstraps the executor.
 */
import { retryOnTransientDbError, shortId } from '@agor/core/db';
import type { Task } from '@agor/core/types';
import { TaskStatus } from '@agor/core/types';
import type { AgorClient } from './services/feathers-client.js';

const persistedTaskFailures = new WeakSet<Error>();

/**
 * Remember that the authoritative SDK failure path received the daemon's
 * acknowledgement for its terminal Task patch. The task-scoped credential is
 * revoked by that patch, so the top-level fail-safe must not try to read and
 * patch the same Task again after the failure is rethrown.
 */
export function markTaskFailurePersisted<T extends Error>(failure: T): T {
  persistedTaskFailures.add(failure);
  return failure;
}

export function isTaskFailurePersisted(failure: unknown): failure is Error {
  return failure instanceof Error && persistedTaskFailures.has(failure);
}

/**
 * Statuses past which any subsequent terminal-write is a no-op.
 * Includes `TIMED_OUT` so a subsequent uncaught-rejection/SIGTERM
 * doesn't overwrite a permission/input timeout with `FAILED` or
 * `STOPPED`.
 */
export const TERMINAL_STATUSES: ReadonlySet<Task['status']> = new Set<Task['status']>([
  TaskStatus.COMPLETED,
  TaskStatus.FAILED,
  TaskStatus.STOPPED,
  TaskStatus.TIMED_OUT,
]);

/**
 * Patch a task to a terminal status, but ONLY if the task is not already
 * terminal. Reads the task first and bails on terminal — the inner SDK
 * patch is authoritative; this is a fallback for cases where it never
 * ran (SDK init crash, etc.).
 */
export async function tryMarkTaskTerminal(
  client: AgorClient,
  taskId: string,
  status: typeof TaskStatus.FAILED | typeof TaskStatus.STOPPED,
  errorMessage?: string
): Promise<void> {
  try {
    // Read-then-patch is safe to repeat after a dropped daemon database
    // connection: the read sees a terminal write that already landed.
    await retryOnTransientDbError(async () => {
      const current = (await client.service('tasks').get(taskId)) as Task;
      if (TERMINAL_STATUSES.has(current.status)) {
        console.log(
          `[executor] Task ${shortId(taskId)} already terminal (${current.status}), skipping ${status} patch`
        );
        return;
      }
      await client.service('tasks').patch(taskId, {
        status,
        completed_at: new Date().toISOString(),
        ...(errorMessage ? { error_message: errorMessage } : {}),
      });
    });
  } catch (patchError) {
    console.error('[executor] Failed to update task status:', patchError);
  }
}
