import { type BranchMaintenanceRepository, getCurrentTenantDatabaseScope } from '@agor/core/db';
import type { Branch } from '@agor/core/types';
import { isExecutorLaunchRefusal } from './executor-launch-refusal.js';
import { type RunExecutorCommandOptions, requestExecutor } from './spawn-executor.js';

const TERMINAL_ERRORS = {
  'branch.knowledge.write': 'BRANCH_KNOWLEDGE_WRITE_FAILED',
  'branch.artifact.land': 'BRANCH_ARTIFACT_LAND_FAILED',
  'branch.upload.materialize': 'UPLOAD_MATERIALIZE_FAILED',
  'branch.files.browse': 'BRANCH_FILES_BROWSE_FAILED',
  'branch.files.read': 'BRANCH_FILES_READ_FAILED',
};

/** Journal the writer before dispatch. Never clear the fence from a transport timeout. */
export async function requestWorkspaceMaterialization(
  maintenance: Pick<
    BranchMaintenanceRepository,
    'reserveWorkspaceMaterialization' | 'finishWorkspaceMaterialization'
  >,
  branch: Pick<Branch, 'branch_id' | 'path'>,
  payload: Record<string, unknown> & { command: keyof typeof TERMINAL_ERRORS },
  options: RunExecutorCommandOptions
) {
  const scope = getCurrentTenantDatabaseScope();
  if (scope?.kind === 'tenant' && scope.transactionActive)
    throw new Error('Workspace materialization requires committed admission before dispatch');
  if ((payload.params as { branchId?: unknown } | undefined)?.branchId !== branch.branch_id)
    throw new Error('Workspace materialization branch does not match its admission');
  const invocation = await maintenance.reserveWorkspaceMaterialization(
    branch.branch_id,
    branch.path,
    payload.command
  );
  const result = await requestExecutor(payload, options);
  const error = result.error?.code;
  if (
    result.success ||
    isExecutorLaunchRefusal(result) ||
    error === TERMINAL_ERRORS[payload.command]
  ) {
    await maintenance.finishWorkspaceMaterialization(branch.branch_id, invocation, payload.command);
  }
  return result;
}
