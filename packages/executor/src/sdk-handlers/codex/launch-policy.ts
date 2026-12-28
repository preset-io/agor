import { join } from 'node:path';
import type { CodexOptions } from '@agor/core/sdk';
import type { SessionSdkHomeScope } from '@agor/core/types';
import { resolveEffectiveUserInfo } from '../../user-runtime-paths.js';

type CodexConfigObject = NonNullable<CodexOptions['config']>;

function isCodexConfigObject(value: unknown): value is CodexConfigObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Blank every env var that carries an MCP credential in the shells Codex runs.
 *
 * Codex reads `bearer_token_env_var` and `env_http_headers` from its own
 * process env, which its shell tool would otherwise inherit. The names are
 * derived from the server config Agor hands Codex — the only place these
 * credentials live, since Agor never writes them to the executor's own
 * `process.env`. `set` names exact variables and merges across config layers,
 * so whatever exclude/filter form a user, project or system layer uses stays
 * in effect.
 */
function mcpCredentialShellPolicy(config: CodexConfigObject | undefined): CodexConfigObject {
  const names = new Set<string>();
  const servers = config?.mcp_servers;
  for (const server of isCodexConfigObject(servers) ? Object.values(servers) : []) {
    if (!isCodexConfigObject(server)) continue;
    if (typeof server.bearer_token_env_var === 'string') names.add(server.bearer_token_env_var);
    const headers = server.env_http_headers;
    for (const name of isCodexConfigObject(headers) ? Object.values(headers) : []) {
      if (typeof name === 'string') names.add(name);
    }
  }
  if (names.size === 0) return {};
  const policy = isCodexConfigObject(config?.shell_environment_policy)
    ? config.shell_environment_policy
    : {};
  const set = isCodexConfigObject(policy.set) ? policy.set : {};
  return {
    shell_environment_policy: {
      ...policy,
      set: { ...set, ...Object.fromEntries([...names].map((name) => [name, ''])) },
    },
  };
}

/**
 * Apply Agor-owned Codex process policy without changing the user's
 * `~/.codex/config.toml`.
 *
 * The Codex SDK flattens these objects into per-process overrides such as
 * `--config features.multi_agent=false` and
 * `--config tools.update_plan.enabled=true`. They intentionally win over user
 * configuration while every unrelated config key, including other feature
 * flags and tool toggles, remains intact.
 *
 * `tools.update_plan.enabled` is forced on because Agor renders the Codex
 * `update_plan` (todo_list) tool as its sticky task list. Newer Codex CLI
 * builds no longer expose that tool by default, so — mirroring the Claude
 * `allowedTools` opt-in — Agor always enables it rather than relying on the
 * runtime default. `update_plan` is a nested table (`{ enabled: bool }`), not a
 * scalar toggle like `tools.web_search`.
 */
export function applyAgorCodexLaunchPolicy(
  config: CodexConfigObject | undefined,
  includePlugins = false
): CodexConfigObject {
  const features = config?.features;
  if (features !== undefined && !isCodexConfigObject(features)) {
    throw new Error(
      'Cannot launch Codex with Agor policy: config.features must be an object so features.multi_agent can be disabled'
    );
  }

  const tools = config?.tools;
  if (tools !== undefined && !isCodexConfigObject(tools)) {
    throw new Error(
      'Cannot launch Codex with Agor policy: config.tools must be an object so tools.update_plan can be enabled'
    );
  }

  const updatePlan = tools?.update_plan;
  if (updatePlan !== undefined && !isCodexConfigObject(updatePlan)) {
    throw new Error(
      'Cannot launch Codex with Agor policy: config.tools.update_plan must be an object so its enabled flag can be set'
    );
  }

  return {
    ...config,
    ...mcpCredentialShellPolicy(config),
    features: {
      ...features,
      // Agor sessions/subsessions are the supported, observable orchestration boundary.
      multi_agent: false,
      // Opt-in permits native settings; it never forces plugins on.
      ...(includePlugins ? {} : { plugins: false }),
    },
    tools: {
      ...tools,
      update_plan: {
        ...updatePlan,
        // Agor's sticky task list is driven by Codex's update_plan tool.
        enabled: true,
      },
    },
  };
}

/**
 * Keep login/logout launched by Codex shells out of shared branch state.
 * Login unlinks auth.json before saving, which would replace the branch link
 * with credential bytes. The outer sandbox maps the caller's private store
 * over the effective passwd home. This changes only shell children, not the
 * parent Codex process's branch-scoped config and conversation state.
 */
export function branchCodexShellPolicy(
  scope: SessionSdkHomeScope | undefined,
  home = resolveEffectiveUserInfo().homedir
): CodexConfigObject {
  return scope === 'branch'
    ? { shell_environment_policy: { set: { CODEX_HOME: join(home, '.codex') } } }
    : {};
}
