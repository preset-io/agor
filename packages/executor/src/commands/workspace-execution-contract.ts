import {
  BRANCH_ARCHIVE_COMMAND,
  BRANCH_CLEANUP_COMMAND,
  BRANCH_DELETION_COMMAND,
  type ExecutorCommandName,
  MANAGED_GIT_CREDENTIAL_RECONCILE,
} from '@agor/core/types';

type WorkspaceExecution = {
  disposition: 'fenced-writer' | 'read-only' | 'non-workspace' | 'requires-containment';
  authority: string;
};

function fenced(authority: string): WorkspaceExecution {
  return { disposition: 'fenced-writer', authority };
}

function readOnly(authority: string): WorkspaceExecution {
  return { disposition: 'read-only', authority };
}

function outside(authority: string): WorkspaceExecution {
  return { disposition: 'non-workspace', authority };
}

function containment(authority: string): WorkspaceExecution {
  return { disposition: 'requires-containment', authority };
}

/** Trace the daemon dispatch authority for every executable registration. */
export const WORKSPACE_EXECUTION_CONTRACT = {
  prompt: fenced('Session and Task branch admission, dispatch and verified execution termination'),
  'agentic-tool.invoke': containment('SDK auxiliary invocations require deployment containment'),
  'git.clone': outside('ReposService managed base repository provisioning'),
  'git.branch.add': fenced(
    'ReposService provisioning and restore attempt, executor acknowledgement'
  ),
  'git.branch.remove': fenced(
    'ReposService owner-controlled branch removal and verified filesystem result'
  ),
  'git.branch.clean': fenced('Branch workspace maintenance and verified executor completion'),
  [BRANCH_DELETION_COMMAND]: fenced(
    'Branch permanent deletion claim and verified filesystem result'
  ),
  [BRANCH_CLEANUP_COMMAND]: fenced('Branch cleanup claim and verified filesystem result'),
  [BRANCH_ARCHIVE_COMMAND]: fenced('Branch archive claim and verified filesystem result'),
  'branch.files.list': readOnly('File listing executor performs a stat-only traversal'),
  'branch.files.browse': fenced(
    'FileService reserves the workspace for Git status preview and requests read-only mounts'
  ),
  'branch.files.read': fenced(
    'FileService reserves the workspace for Git status preview and requests read-only mounts'
  ),
  'branch.filesystem.status': readOnly('Executor probes workspace paths and metadata'),
  'branch.artifact.publish': readOnly('Artifact executor reads a snapshot from the workspace'),
  'branch.artifact.land': fenced(
    'ArtifactsService reserves workspace materialization through terminal response'
  ),
  'branch.artifact.validate': readOnly('Artifact executor reads and validates workspace files'),
  'branch.knowledge.write': fenced(
    'Knowledge tool reserves workspace materialization through terminal response'
  ),
  'branch.knowledge.read': readOnly('Knowledge executor reads the selected workspace file'),
  'branch.gateway.slack-file-upload': readOnly(
    'Gateway executor reads a selected workspace file for upload'
  ),
  'branch.upload.materialize': fenced(
    'Gateway tool reserves workspace materialization through terminal response'
  ),
  'branch.agor-yml.import': readOnly(
    'ReposService executor reads configuration from the workspace'
  ),
  'branch.agor-yml.export': fenced(
    'ReposService workspace-write maintenance claim with contained executor'
  ),
  'environment.lifecycle': fenced('Environment command admission and durable outcome'),
  'environment.logs': fenced(
    'BranchesService shell-log reservation until proven process-group absence'
  ),
  'git.repo.realign-origin': outside('Managed base repository origin configuration'),
  'git.repo.delete': fenced('Repository retirement verifies removal of managed workspace storage'),
  'git.repo.inspect': readOnly(
    'Repository inspection requires containment for external configuration execution'
  ),
  [MANAGED_GIT_CREDENTIAL_RECONCILE]: fenced(
    'Startup clone credential repair claims per-checkout materialization. Base work stays at the repo root.'
  ),
  'zellij.attach': containment('Interactive terminal access is independently admitted'),
  'zellij.tab': containment('Interactive terminal access is independently admitted'),
  'codex.auth-file': outside('Writes the resolved Codex SDK home'),
  'claude.auth-file': outside('Writes the resolved Claude SDK home'),
} as const satisfies Record<ExecutorCommandName, WorkspaceExecution>;

export function assertWorkspaceExecutionClassified(command: string): void {
  if (!Object.hasOwn(WORKSPACE_EXECUTION_CONTRACT, command)) {
    throw new Error(`Executor command ${command} has no workspace execution contract`);
  }
}
