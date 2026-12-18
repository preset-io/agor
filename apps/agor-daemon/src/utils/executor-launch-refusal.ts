import type { ExecutorCommandResult } from '@agor/core/executor-protocol';

// Only the daemon launch boundary can mark an in-process result. Error codes
// received over the executor response channel do not prove non-launch.
const preLaunchRefusals = new WeakSet<ExecutorCommandResult>();

export function recordExecutorLaunchRefusal(result: ExecutorCommandResult): ExecutorCommandResult {
  preLaunchRefusals.add(result);
  return result;
}

export function isExecutorLaunchRefusal(result: ExecutorCommandResult): boolean {
  return !result.success && preLaunchRefusals.has(result);
}
