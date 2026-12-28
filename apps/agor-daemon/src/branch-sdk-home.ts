import path from 'node:path';

import { resolveOpenCodeCapabilities } from '@agor/agentic-tool-opencode/daemon';
import { getAgenticToolIntegration } from '@agor/agentic-tools';
import { ensureCredentialRedirectLink } from '@agor/core/codex/credential-file';
import type { AgorConfig, KeyResolutionContext } from '@agor/core/config';
import { getBranchHomePath, resolveApiKey } from '@agor/core/config';
import type { AgenticToolName, SessionSdkHomeScope, UserID } from '@agor/core/types';

/**
 * Per-branch SDK home resolution (design §6/§7/§8/§9).
 *
 * The deployment flag `execution.sandbox.sdk_home_mode` decides whether NEW
 * sessions on an unadopted branch use a branch SDK home. Branch intent and the
 * session's immutable scope are both sticky, so the *live* value of this flag
 * never moves an existing SDK conversation between homes. This module owns:
 *   1. the deployment-level policy read (`resolveSdkHomeConfig`);
 *   2. the per-tool env-var wiring that points a tool at the branch home.
 *
 * The env var NAMES come from the Phase 2 `configHomeOverride` mapping (single
 * source of truth in `@agor/agentic-tools`); only the on-disk sub-path layout
 * is a daemon-side policy here.
 */

export type SdkHomeMode = 'inherit' | 'per_branch';

/**
 * Deployment-level SDK-home policy. Precedent: `resolveWebTerminalCapability`
 * (`terminal-capability.ts`) — a single helper instead of reading the raw
 * config key at N call sites (design §9.1).
 */
export function resolveSdkHomeConfig(config: Pick<AgorConfig, 'execution'>): {
  mode: SdkHomeMode;
  /** Whether a fresh session on an unadopted branch should use a branch home. */
  enabledForNewSessions: boolean;
} {
  const mode: SdkHomeMode = config.execution?.sandbox?.sdk_home_mode ?? 'inherit';
  return { mode, enabledForNewSessions: mode === 'per_branch' };
}

/**
 * Whether local execution has the two boundaries required for a caller-scoped
 * native credential overlay: bubblewrap is enabled, and the caller has a
 * durable private home from which the daemon can pin `auth.json` by inode.
 * Functional `--bind-fd` support and bubblewrap's 0.12 setup-path fix are
 * enforced by the sandbox availability probe at spawn time.
 */
export function hasSecureLocalCredentialOverlay(config: Pick<AgorConfig, 'execution'>): boolean {
  return (
    config.execution?.sandbox?.enabled === true &&
    config.execution?.sandbox?.home_mode === 'per_user'
  );
}

/**
 * Decide the immutable SDK-state boundary for a newly created session.
 *
 * A genealogical child may explicitly inherit its parent's scope because it
 * continues the parent's SDK lineage. Every independent Session follows the
 * branch's sticky intent first, then the live deployment default. `adoptBranch`
 * lets the caller persist branch intent in the same transaction as Session
 * creation.
 */
export function resolveNewSessionSdkHomeScope(input: {
  branchSdkHomeIntent: 'per_branch' | null;
  enabledForNewSessions: boolean;
  inheritedScope?: SessionSdkHomeScope;
}): { scope: SessionSdkHomeScope; adoptBranch: boolean } {
  if (input.inheritedScope) {
    return { scope: input.inheritedScope, adoptBranch: false };
  }
  if (input.branchSdkHomeIntent === 'per_branch') {
    return { scope: 'branch', adoptBranch: false };
  }
  return input.enabledForNewSessions
    ? { scope: 'branch', adoptBranch: true }
    : { scope: 'execution_home', adoptBranch: false };
}

/**
 * Resolve the executor-time compatibility seam.
 *
 * Branch intent owns lifecycle and is the default for future sessions, while
 * the session stamp owns resume behavior. Therefore an execution-home session
 * deliberately ignores an adopted branch. A branch-scoped session without
 * matching branch intent is corrupt metadata and must fail closed rather than
 * silently resuming from a different home.
 */
export function sessionUsesBranchSdkHome(input: {
  sessionScope: SessionSdkHomeScope | undefined;
  branchSdkHomeIntent: 'per_branch' | null;
}): boolean {
  // Undefined is tolerated only as a defensive rolling-upgrade/test-fixture
  // fallback and chooses the non-sharing historical behavior.
  if ((input.sessionScope ?? 'execution_home') === 'execution_home') return false;
  if (input.branchSdkHomeIntent !== 'per_branch') {
    throw new Error(
      'Branch-scoped session references a branch without branch SDK-home intent; refusing fallback.'
    );
  }
  return true;
}

/**
 * Per-env-var sub-directory under the branch SDK home. Keyed by the env var
 * name recorded in the tool's `configHomeOverride`. Codex's two vars co-locate
 * (its sqlite state lives inside the codex home); Copilot's cache is a distinct
 * dir because `COPILOT_CACHE_HOME` does not follow `COPILOT_HOME` (design
 * §8A.6 item 5). Fail closed on an unmapped name so a newly added tool cannot
 * be silently mis-wired.
 */
const ENV_VAR_SUBDIR: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CONFIG_DIR: 'claude',
  CODEX_HOME: 'codex',
  CODEX_SQLITE_HOME: 'codex',
  GEMINI_CLI_HOME: 'gemini',
  COPILOT_HOME: 'copilot',
  COPILOT_CACHE_HOME: 'copilot-cache',
});

/** Hosted OpenCode keeps credentials and live state on Job scratch; only sealed checkpoints use a branch home. */
export function isHostedOpenCode(
  config: Parameters<typeof resolveOpenCodeCapabilities>[0]
): boolean {
  return resolveOpenCodeCapabilities(config).mode === 'managed-projection';
}

/** Why a tool must be refused before a branch adopts shared SDK state. */
export function branchSdkHomeUnsupportedReason(
  tool: AgenticToolName,
  hostedOpenCode = false
): string | undefined {
  const integration = getAgenticToolIntegration(tool);
  if (!integration.capabilities.supportsConfigHomeOverride) {
    return 'its SDK cannot relocate its config/state directory';
  }
  if (tool === 'opencode' && !hostedOpenCode) {
    return 'its current XDG data home combines native credentials with relocatable state';
  }
  return undefined;
}

/** Local native-auth modes that cannot keep credentials out of branch state. */
export function branchSdkHomeAuthUnsupportedReason(input: {
  tool: AgenticToolName;
  delegated: boolean;
  /** Local sandbox can project a caller credential through a pinned fd bind. */
  secureLocalCredentialOverlay: boolean;
  auth?: { useNativeAuth: boolean; apiKey?: string };
}): string | undefined {
  if (
    input.tool === 'codex' &&
    !input.delegated &&
    input.auth?.useNativeAuth === true &&
    !input.auth.apiKey &&
    !input.secureLocalCredentialOverlay
  ) {
    return (
      'local Codex subscription auth requires the fail-closed per-user sandbox credential ' +
      'overlay; enable sandbox home_mode=per_user, switch Codex to an API key, use a reviewed ' +
      'delegated launcher, or use a branch without a per-branch SDK home'
    );
  }
  return undefined;
}

/**
 * Resolve the complete actor-sensitive compatibility policy at an admission
 * or launch boundary. Keeping the credential lookup beside the static tool
 * policy prevents Session, scheduler, and executor paths from drifting.
 */
export async function resolveBranchSdkHomeCompatibility(input: {
  tool: AgenticToolName;
  delegated: boolean;
  /** See {@link isHostedOpenCode}. */
  hostedOpenCode: boolean;
  secureLocalCredentialOverlay: boolean;
  userId?: UserID;
  db: NonNullable<KeyResolutionContext['db']>;
}): Promise<{
  unsupportedReason?: string;
  /** Launch must project this caller's native Codex auth file by pinned fd. */
  requiresLocalCodexAuthOverlay: boolean;
}> {
  const toolReason = branchSdkHomeUnsupportedReason(input.tool, input.hostedOpenCode);
  if (toolReason) return { unsupportedReason: toolReason, requiresLocalCodexAuthOverlay: false };

  const localCodexAuth =
    input.tool === 'codex' && !input.delegated
      ? await resolveApiKey('OPENAI_API_KEY', {
          userId: input.userId,
          db: input.db,
          tool: 'codex',
        })
      : undefined;
  const unsupportedReason = branchSdkHomeAuthUnsupportedReason({
    tool: input.tool,
    delegated: input.delegated,
    secureLocalCredentialOverlay: input.secureLocalCredentialOverlay,
    auth: localCodexAuth,
  });
  const requiresLocalCodexAuthOverlay =
    input.tool === 'codex' &&
    !input.delegated &&
    localCodexAuth?.useNativeAuth === true &&
    !localCodexAuth.apiKey;
  return {
    ...(unsupportedReason ? { unsupportedReason } : {}),
    requiresLocalCodexAuthOverlay,
  };
}

/** Reason-only compatibility adapter used by metadata admission paths. */
export async function resolveBranchSdkHomeIncompatibility(
  input: Parameters<typeof resolveBranchSdkHomeCompatibility>[0]
): Promise<string | undefined> {
  return (await resolveBranchSdkHomeCompatibility(input)).unsupportedReason;
}

export type BranchSdkHomeLaunch = {
  /** Host path of the branch SDK home (bind-mount source + real state root). */
  branchHomeDir: string;
  /** Env vars to inject so the tool writes into the branch home. */
  envVars: Record<string, string>;
  /** Directories to create before spawn — the bind source must exist (design §7.2). */
  ensureDirs: string[];
};

/**
 * Resolve the branch SDK home launch (env vars + dirs) for a tool that
 * relocates through the generic env path.
 *
 * Throws for tools that cannot preserve the branch-state/caller-credential
 * boundary. Callers MUST refuse such a session before reaching here; this throw
 * is a fail-closed backstop.
 *
 * The returned env values are REAL absolute host paths (sub-dirs of the branch
 * home). The sandbox binds the branch home at its own real path, so the same
 * value is valid inside and outside the sandbox — and in non-sandboxed modes
 * the daemon-account process reaches it directly. This uniformity is why the
 * env values do not depend on the in-sandbox `$HOME`.
 */
export function resolveBranchSdkHomeLaunch(input: {
  tool: AgenticToolName;
  branchId: string;
  tenantId?: string;
}): BranchSdkHomeLaunch {
  const unsupportedReason = branchSdkHomeUnsupportedReason(input.tool);
  if (unsupportedReason) {
    throw new Error(
      `Agentic tool "${input.tool}" cannot use a per-branch SDK home because ${unsupportedReason}.`
    );
  }

  const override = getAgenticToolIntegration(input.tool).configHomeOverride;
  if (!override) {
    throw new Error(`Missing config-home relocation metadata for supported tool ${input.tool}.`);
  }

  const branchHomeDir = getBranchHomePath(input.branchId, input.tenantId);
  const envVars: Record<string, string> = {};
  const dirs = new Set<string>([branchHomeDir]);
  for (const name of override.envVars) {
    const subdir = ENV_VAR_SUBDIR[name];
    if (!subdir) {
      throw new Error(
        `No branch-SDK-home sub-dir mapping for env var "${name}" (tool ${input.tool}). ` +
          `Add it to ENV_VAR_SUBDIR in branch-sdk-home.ts.`
      );
    }
    const dir = path.join(branchHomeDir, subdir);
    envVars[name] = dir;
    dirs.add(dir);
  }
  return { branchHomeDir, envVars, ensureDirs: [...dirs] };
}

/**
 * Codex files that must resolve to the caller's own credential directory from
 * a branch `CODEX_HOME`. `auth.json` is the credential Codex reads and
 * atomically replaces on refresh; `auth.lock` is the file Codex flocks around
 * that read/modify/write (codex-rs/login/src/auth/storage.rs).
 */
export const BRANCH_CODEX_CREDENTIAL_LINK_NAMES = ['auth.json', 'auth.lock'] as const;

/**
 * Link a branch `CODEX_HOME`'s credential files to `$HOME/.codex` inside the
 * per-user sandbox.
 *
 * The per_user sandbox overlays the prompt actor's private home store at
 * `sandboxHomeDir`, so `$HOME/.codex` there is the actor's own credential
 * directory. Codex follows these links: its refresh writes a temp file beside
 * the actor's `auth.json`, renames it over that file, and locks the actor's
 * `auth.lock`. A refresh from any branch is therefore written back to the one
 * file every later session reads. The lock serializes file writes, not the
 * preceding network exchange: token requests can race across branches and a
 * losing turn can still fail with "already used". The next launch reads the
 * successfully saved grant. The former layout bind-mounted the credential FILE
 * over an empty branch-owned `auth.json`; Codex's rename onto that mountpoint
 * fails with EBUSY after the single-use refresh token is already consumed.
 *
 * The branch state holds only these links, never credential bytes. Outside a
 * sandbox they resolve to the daemon account's own `~/.codex`, which a
 * same-account unsandboxed process can already read.
 */
export async function prepareBranchCodexCredentialLinks(input: {
  branchCodexHome: string;
  /** In-sandbox `$HOME` (the passwd home the per-user store is bound over). */
  sandboxHomeDir: string;
}): Promise<void> {
  if (!path.isAbsolute(input.sandboxHomeDir) || input.sandboxHomeDir === path.sep) {
    throw new Error('Codex credential links require an absolute sandbox home below /');
  }
  for (const name of BRANCH_CODEX_CREDENTIAL_LINK_NAMES) {
    await ensureCredentialRedirectLink(
      path.join(input.branchCodexHome, name),
      path.join(input.sandboxHomeDir, '.codex', name)
    );
  }
}

/** Project the launch owner's selected home without relocating historical SDK state. */
export function resolveExecutionSdkHomeEnv(input: {
  tool: AgenticToolName;
  executionHome: string;
  branchEnv?: Record<string, string>;
}): Record<string, string> {
  return {
    ...(input.tool === 'gemini' ? { GEMINI_CLI_HOME: input.executionHome } : {}),
    ...input.branchEnv,
  };
}
