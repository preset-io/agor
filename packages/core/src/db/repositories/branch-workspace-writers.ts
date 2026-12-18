import type { BranchArchiveRejection, BranchMaintenanceClaim } from '../../types';
import {
  hasActiveEnvironmentCommand,
  hasUnverifiedEnvironmentWriter,
} from '../../types/environment-command';
import type { branches } from '../schema';
import { hasUnsettledBranchProvisioning } from './branches';

type WriterBlocker = { reason: BranchArchiveRejection['reason']; message: string };

export function isDestructiveBranchMaintenance(kind: BranchMaintenanceClaim['kind']): boolean {
  return kind === 'cleanup' || kind === 'delete';
}

/** Read only while holding the branch admission lock. */
export function destructiveWorkspaceWriterBlocker(
  row: typeof branches.$inferSelect
): WriterBlocker | undefined {
  if (Object.keys(row.data.workspace_materializations ?? {}).length)
    return {
      reason: 'workspace_materialization_active',
      message: 'Branch workspace materialization is active or unverified',
    };
  if (row.data.workspace_logs_invocation)
    return {
      reason: 'workspace_logs_active',
      message: 'Branch shell logs execution is active or unverified',
    };
  const environment = row.data.environment_instance;
  if (hasUnverifiedEnvironmentWriter(environment))
    return {
      reason: 'managed_environment_unknown',
      message: 'Branch managed environment command outcome is unknown',
    };
  if (
    hasActiveEnvironmentCommand(environment) ||
    (environment && ['starting', 'running', 'stopping'].includes(environment.status))
  )
    return {
      reason: 'managed_environment_active',
      message: 'Branch environment is active; stop it before maintenance',
    };
  if (row.filesystem_status === 'creating' || hasUnsettledBranchProvisioning(row))
    return {
      reason: 'workspace_materializing',
      message:
        'Branch filesystem materialization is active or unsettled; wait for verified completion before maintenance',
    };
}
