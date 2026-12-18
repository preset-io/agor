import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const SOURCE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DISPATCH_MODULE =
  /(?:^|\/)(spawn-executor|workspace-materialization|environment-command-dispatch)(?:\.js)?$/;
const DISPATCH_EXPORTS = new Map<string, number>([
  ['requestExecutor', 0],
  ['spawnExecutor', 0],
  ['spawnExecutorFireAndForget', 0],
  ['startContainedExecutorCommand', 0],
  ['startInteractiveExecutor', 0],
  ['createConfiguredSpawner', 0],
  ['dispatchEnvironmentCommand', 0],
  ['requestWorkspaceMaterialization', 2],
]);

function ownerOf(node: ts.Node, source: ts.SourceFile): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isMethodDeclaration(parent) || ts.isFunctionDeclaration(parent)) {
      return parent.name?.getText(source) ?? '<anonymous>';
    }
  }
  return '<module>';
}

function dispatchesIn(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const imported = new Map<string, string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !DISPATCH_MODULE.test(statement.moduleSpecifier.text)
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) return [`${file}: namespace dispatch import`];
    for (const specifier of bindings.elements) {
      const primitive = (specifier.propertyName ?? specifier.name).text;
      if (DISPATCH_EXPORTS.has(primitive)) imported.set(specifier.name.text, primitive);
    }
  }
  const results: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = node.arguments[0];
      if (target && ts.isStringLiteralLike(target) && DISPATCH_MODULE.test(target.text))
        results.push(`${file}#${ownerOf(node, source)} dynamic dispatch import`);
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      DISPATCH_MODULE.test(node.moduleSpecifier.text)
    )
      results.push(`${file} indirect dispatch export`);
    const primitive = ts.isIdentifier(node) && imported.get(node.text);
    if (primitive && !ts.isImportSpecifier(node.parent)) {
      const id = `${file}#${ownerOf(node, source)} ${primitive}`;
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
        const payload = node.parent.arguments[DISPATCH_EXPORTS.get(primitive) ?? 0];
        const command =
          payload && ts.isObjectLiteralExpression(payload)
            ? payload.properties.find((property) => property.name?.getText(source) === 'command')
            : undefined;
        const reference =
          command && ts.isPropertyAssignment(command)
            ? command.initializer
            : (command?.name ?? payload);
        const value = reference && ts.isAsExpression(reference) ? reference.expression : reference;
        const label =
          value && ts.isStringLiteral(value)
            ? value.text
            : ((value && (ts.isCallExpression(value) ? value.expression : value).getText(source)) ??
              '<no payload>');
        results.push(`${id} ${label}`);
      } else {
        results.push(`${id} indirect reference`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return results;
}

type Writer = { lock: string; active: string; terminal: string; removal: string };

const writers = {
  task: {
    lock: 'Branch → Session → Task on createPending and queued claim; relocation locks both branches.',
    active: 'Task binding and execution identity, nonterminal or terminal with unresolved absence.',
    terminal: 'Ordinary executor completion or exact durable termination verification.',
    removal:
      'Session tree removal, relocation and scheduled retention recheck liveness; verified branch retirement may drain rows.',
  },
  provisioning: {
    lock: 'Branch row locks reservation, one-shot executor claim, watchdog CAS and acknowledgement.',
    active: 'Provisioning attempt and exact reserved/claimed provisioning_writer.',
    terminal:
      'Authenticated attempt settlement after writing, or exact proven nonlaunch for an unclaimed invocation.',
    removal:
      'Exact acknowledgement releases the writer; watchdog display failures and unrelated generations preserve it.',
  },
  environment: {
    lock: 'Branch row locks command admission, executor claim and exact outcome.',
    active:
      'Environment command ID and generation; unresolved claimed commands survive newer commands.',
    terminal:
      'Authenticated command completion with local or delegated execution proof, or proven nonlaunch.',
    removal:
      'Only exact settlement or verified containment retires its fence; display history can be pruned independently.',
  },
  log: {
    lock: 'Branch row locks log reservation and settlement.',
    active: 'workspace_logs_invocation records exact log ID.',
    terminal: 'Confirmed process-group absence or authoritative launcher refusal.',
    removal: 'Exact invocation settlement clears the branch record. Transport errors retain it.',
  },
  materialization: {
    lock: 'Branch row locks materialization admission and settlement.',
    active: 'workspace_materializations stores the exact invocation, command and owning branch.',
    terminal:
      'Authenticated executor result from the exact handler or authoritative prelaunch refusal.',
    removal: 'Exact invocation settlement clears the record. Ambiguous outcomes retain it.',
  },
  credential: {
    lock: 'Branch row locks each managed clone reservation, one-shot checkout claim and settlement.',
    active:
      'workspace_materializations records the command and exact invocation; signed branch lookup consumes the claim.',
    terminal:
      'Authenticated credential result after the exact checkout claim, or authoritative nonlaunch while unclaimed.',
    removal:
      'Exact claimed/unclaimed settlement clears only the matching invocation; timeout retains it.',
  },
  exportConfig: {
    lock: 'Branch row locks workspace_write maintenance claim and its invocation.',
    active: 'Branch maintenance claim with exact execution ID.',
    terminal: 'Contained short command confirms process absence.',
    removal: 'Settle exact execution then release maintenance; loss of containment retains it.',
  },
  branchMaintenance: {
    lock: 'Branch row locks maintenance admission and executor launch validation.',
    active: 'Exact maintenance claim and execution invocation with branch/storage snapshot.',
    terminal: 'Authenticated exact filesystem result or verified cleanup of the exact invocation.',
    removal:
      'Matching settlement releases the claim or permanently removes the branch after verified deletion.',
  },
} satisfies Record<string, Writer>;

// Inventory each imported dispatch, including transport wrappers. The label
// after the primitive identifies the literal command or its local payload.
const INVENTORY: Record<string, Writer | string | { writer: Writer; count: number }> = {
  'register-services.ts#createExecuteHandler spawnExecutor executorPayload': {
    writer: writers.task,
    count: 2,
  },
  'startup.ts#startup requestExecutor MANAGED_GIT_CREDENTIAL_RECONCILE':
    'Base repository scrub only.',
  'services/artifacts.ts#publishArtifact requestExecutor branch.artifact.publish':
    'Workspace snapshot read.',
  'services/artifacts.ts#land requestWorkspaceMaterialization branch.artifact.land':
    writers.materialization,
  'services/artifacts.ts#checkBuildFromFolder requestExecutor branch.artifact.validate':
    'Workspace validation read.',
  'services/branches.ts#runReportedEnvironmentAction dispatchEnvironmentCommand payload':
    writers.environment,
  'services/branches.ts#runReportedEnvironmentAction requestExecutor payload': writers.environment,
  'services/branches.ts#runReportedEnvironmentAction spawnExecutor payload': writers.environment,
  'services/branches.ts#fetchEnvironmentLogsViaExecutor requestExecutor environment.logs':
    writers.log,
  'services/branches.ts#requestWorkspaceOperation requestExecutor branch.filesystem.status':
    'Workspace metadata read.',
  "services/branches.ts#requestWorkspaceOperation spawnExecutor action === 'clean' ? BRANCH_CLEANUP_COMMAND : BRANCH_ARCHIVE_COMMAND":
    writers.branchMaintenance,
  'services/branches.ts#requestPermanentDeletion spawnExecutor BRANCH_DELETION_COMMAND':
    writers.branchMaintenance,
  'services/file.ts#runCommand requestWorkspaceMaterialization command': writers.materialization,
  'services/files.ts#find requestExecutor branch.files.list': 'Workspace directory read.',
  'services/repos.ts#cloneRepository spawnExecutorFireAndForget git.clone':
    'Base repository provisioning.',
  'services/repos.ts#addLocalRepository requestExecutor git.repo.inspect':
    'Local repository metadata read.',
  'services/repos.ts#dispatchBranchProvisioning spawnExecutorFireAndForget git.branch.add':
    writers.provisioning,
  'services/repos.ts#runAgorYmlExecutorCommand requestExecutor payload':
    'Import only, workspace read.',
  'services/repos.ts#runAgorYmlExecutorCommand startContainedExecutorCommand payload':
    writers.exportConfig,
  'services/repos.ts#remove requestExecutor git.repo.delete':
    'Base repository only, requires zero branch rows.',
  'services/terminals.ts#spawnTerminal spawnExecutorFireAndForget zellij.attach':
    'Independently admitted; requires deployment containment.',
  'utils/environment-command-dispatch.ts#dispatchEnvironmentCommand spawnExecutor payload':
    writers.environment,
  'utils/executor-claude-auth.ts#inspectClaudeAuthViaExecutor requestExecutor claude.auth-file':
    'SDK home read.',
  'utils/executor-claude-auth.ts#writeClaudeAuthViaExecutor requestExecutor claude.auth-file':
    'SDK home write.',
  'utils/executor-claude-auth.ts#deleteClaudeAuthViaExecutor requestExecutor claude.auth-file':
    'SDK home delete.',
  'utils/executor-codex-auth.ts#mutateViaExecutor requestExecutor payload': 'SDK home mutation.',
  'utils/executor-codex-auth.ts#inspectCodexAuthViaExecutor requestExecutor codex.auth-file':
    'SDK home read.',
  'utils/git-remote-credential-scan.ts#reconcileManagedCloneGitCredentials requestExecutor command':
    writers.credential,
  'utils/realign-repo-origin.ts#ensureRepoOriginAlignedForRepo spawnExecutorFireAndForget git.repo.realign-origin':
    'Base repository config only.',
  'utils/workspace-materialization.ts#requestWorkspaceMaterialization requestExecutor payload':
    writers.materialization,
  'integrations/opencode/executor-command.ts#startOpenCodeExecutorInvocation startContainedExecutorCommand createOpenCodeExecutorInvocation':
    'Contained SDK-home invocation.',
  'integrations/opencode/oauth-executor.ts#startOpenCodeOAuthExecutor startInteractiveExecutor createOpenCodeExecutorInvocation':
    'SDK OAuth; requires interactive containment.',
  'mcp/tools/branches.ts#registerBranchTools requestExecutor branch.filesystem.status':
    'Workspace metadata read.',
  'mcp/tools/gateway-channels.ts#registerGatewayChannelTools requestWorkspaceMaterialization branch.upload.materialize':
    writers.materialization,
  'mcp/tools/gateway-channels.ts#registerGatewayChannelTools requestExecutor branch.gateway.slack-file-upload':
    'Workspace payload read.',
  'mcp/tools/knowledge.ts#runBranchKnowledgeCommand requestWorkspaceMaterialization command':
    writers.materialization,
  'mcp/tools/knowledge.ts#runBranchKnowledgeCommand requestExecutor payload': 'Read command only.',
};

function compareDispatches(actual: string[]) {
  const remaining = new Map(
    Object.entries(INVENTORY).map(([site, owner]) => [
      site,
      typeof owner === 'object' && 'count' in owner ? owner.count : 1,
    ])
  );
  const unreviewed = actual.filter((site) => {
    const count = remaining.get(site);
    if (!count) return true;
    remaining.set(site, count - 1);
    return false;
  });
  const missing = [...remaining].filter(([, count]) => count > 0).map(([site]) => site);
  return { unreviewed, missing };
}

it('inventories each daemon executor dispatch and rejects stale entries', () => {
  const dispatches = readdirSync(SOURCE_ROOT, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith('.ts') && !file.name.endsWith('.test.ts'))
    .flatMap((file) => {
      const path = join(file.parentPath, file.name);
      return dispatchesIn(relative(SOURCE_ROOT, path), readFileSync(path, 'utf8'));
    });
  expect(compareDispatches(dispatches)).toEqual({ unreviewed: [], missing: [] });
});

it('rejects a second, unguarded daemon dispatch of an already registered writer', () => {
  const file = 'services/artifacts.ts';
  const source = readFileSync(join(SOURCE_ROOT, file), 'utf8');
  const extra = `\nfunction bypass() { requestExecutor({ command: 'branch.artifact.land' }); }`;
  const expected = compareDispatches(dispatchesIn(file, source));
  expect(expected.unreviewed).toEqual([]);
  expect(compareDispatches(dispatchesIn(file, source + extra)).unreviewed).toEqual([
    'services/artifacts.ts#bypass requestExecutor branch.artifact.land',
  ]);
});

it('requires review for dynamic dispatch imports and indirect re-exports', () => {
  const file = 'services/new-writer.ts';
  const source = `
    async function bypass() { return import('../utils/spawn-executor.js'); }
    export { requestExecutor } from '../utils/spawn-executor.js';
  `;
  expect(compareDispatches(dispatchesIn(file, source)).unreviewed).toEqual([
    'services/new-writer.ts#bypass dynamic dispatch import',
    'services/new-writer.ts indirect dispatch export',
  ]);
});
