import { type BranchEnvironmentInstance, hasActiveEnvironmentCommand } from '@agor/core/types';
import { uiText } from '../i18n';

const actionLabels = {
  start: uiText('Start'),
  stop: uiText('Stop'),
  restart: uiText('Restart'),
  nuke: uiText('Nuke'),
};

/** Command completion is deliberately separate from application health. */
export function getEnvironmentCommandStatus(environment?: BranchEnvironmentInstance): {
  text: string;
  type: 'info' | 'error' | 'warning';
} | null {
  const attempt = environment?.command_attempt;
  if (attempt && hasActiveEnvironmentCommand(environment)) {
    return {
      text: uiText(
        attempt.claimed_at ? '{0} executing' : '{0} queued',
        actionLabels[attempt.action]
      ),
      type: 'info',
    };
  }
  const result = environment?.last_command;
  const actionName = result?.action ?? attempt?.action;
  if (actionName) {
    const action = actionLabels[actionName];
    switch (result?.status) {
      case 'succeeded':
        return { text: uiText('{0} completed', action), type: 'info' };
      case 'failed':
        return { text: uiText('{0} failed', action), type: 'error' };
      default:
        return { text: uiText('{0} outcome unknown', action), type: 'warning' };
    }
  }
  return environment?.last_error ? { text: uiText('Environment error'), type: 'error' } : null;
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
