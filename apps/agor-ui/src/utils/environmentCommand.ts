import { type BranchEnvironmentInstance, hasActiveEnvironmentCommand } from '@agor/core/types';

type CommandAction = NonNullable<BranchEnvironmentInstance['last_command']>['action'];

const actionLabels: Record<CommandAction, string> = {
  start: 'Start',
  stop: 'Stop',
  restart: 'Restart',
  nuke: 'Nuke',
  sync: 'Sync',
};

/** Command completion is deliberately separate from application health. */
export function getEnvironmentCommandStatus(environment?: BranchEnvironmentInstance): {
  text: string;
  type: 'info' | 'error' | 'warning';
} | null {
  const attempt = environment?.command_attempt;
  if (attempt && hasActiveEnvironmentCommand(environment)) {
    return {
      text: `${actionLabels[attempt.action]} ${attempt.claimed_at ? 'executing' : 'queued'}`,
      type: 'info',
    };
  }
  const result = environment?.last_command;
  const actionName = result?.action ?? attempt?.action;
  if (actionName) {
    const action = actionLabels[actionName];
    switch (result?.status) {
      case 'succeeded':
        return { text: `${action} completed`, type: 'info' };
      case 'failed':
        return { text: `${action} failed`, type: 'error' };
      default:
        return { text: `${action} outcome unknown`, type: 'warning' };
    }
  }
  return environment?.last_error ? { text: 'Environment error', type: 'error' } : null;
}

export function hasEnvironmentCommandLogs(environment?: BranchEnvironmentInstance): boolean {
  return !!(
    environment?.command_attempt ||
    environment?.last_command ||
    environment?.last_error ||
    environment?.command_history?.length
  );
}

/** Log availability only; callers must still enforce branch permissions. */
export function hasEnvironmentLogs(
  environment: BranchEnvironmentInstance | undefined,
  logsCommand: string | null | undefined,
  shellLogs = true
): boolean {
  return (
    hasEnvironmentCommandLogs(environment) ||
    (!!logsCommand && (shellLogs || /^https?:\/\//i.test(logsCommand.trim())))
  );
}
