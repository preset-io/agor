import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CodexOptions } from '@agor/core/sdk';
import { describe, expect, it } from 'vitest';
import { applyAgorCodexLaunchPolicy, branchCodexShellPolicy } from './launch-policy.js';

type CodexConfigObject = NonNullable<CodexOptions['config']>;

describe('applyAgorCodexLaunchPolicy', () => {
  it('disables native multi-agent while preserving every unrelated override', () => {
    const config: CodexConfigObject = {
      features: {
        goals: false,
        memories: true,
        multi_agent: true,
      },
      model_instructions_file: '/tmp/agor-instructions.md',
      mcp_servers: {
        agor: {
          url: 'http://localhost:3030/mcp',
        },
      },
    };

    expect(applyAgorCodexLaunchPolicy(config, false)).toEqual({
      features: {
        goals: false,
        memories: true,
        multi_agent: false,
        plugins: false,
      },
      tools: {
        update_plan: { enabled: true },
      },
      model_instructions_file: '/tmp/agor-instructions.md',
      mcp_servers: {
        agor: {
          url: 'http://localhost:3030/mcp',
        },
      },
    });
    expect(config.features).toEqual({
      goals: false,
      memories: true,
      multi_agent: true,
    });
  });

  it('creates the required per-process overrides when no other config exists', () => {
    expect(applyAgorCodexLaunchPolicy(undefined, false)).toEqual({
      features: { multi_agent: false, plugins: false },
      tools: { update_plan: { enabled: true } },
    });
  });

  it('forces update_plan on while preserving sibling tool toggles and sub-fields', () => {
    const config: CodexConfigObject = {
      tools: {
        web_search: true,
        update_plan: { enabled: false, some_future_field: 'keep' },
      },
    };

    expect(applyAgorCodexLaunchPolicy(config, false)).toEqual({
      features: { multi_agent: false, plugins: false },
      tools: {
        web_search: true,
        update_plan: { enabled: true, some_future_field: 'keep' },
      },
    });
    // Input is not mutated.
    expect((config.tools as CodexConfigObject).update_plan).toEqual({
      enabled: false,
      some_future_field: 'keep',
    });
  });

  it.each([undefined, false])('vetoes enabled plugins when the opt-in is %s', (includePlugins) => {
    const config = { features: { plugins: true, apps: true }, skills: { config: [] } };
    expect(applyAgorCodexLaunchPolicy(config, includePlugins)).toMatchObject({
      features: { plugins: false, apps: true },
      skills: { config: [] },
    });
    expect(config.features.plugins).toBe(true);
  });

  it.each([undefined, false, true])(
    'opt-in preserves native plugin setting %s instead of forcing on',
    (plugins) => {
      const features: CodexConfigObject = plugins === undefined ? {} : { plugins };
      const result = applyAgorCodexLaunchPolicy({ features }, true);
      expect(result.features).toEqual({ ...features, multi_agent: false });
      if (plugins === undefined) expect(result.features).not.toHaveProperty('plugins');
    }
  );

  it('fails clearly instead of dropping the policy when features cannot be merged', () => {
    expect(() => applyAgorCodexLaunchPolicy({ features: true } as CodexConfigObject)).toThrow(
      'Cannot launch Codex with Agor policy: config.features must be an object so features.multi_agent can be disabled'
    );
  });

  it('fails clearly when tools cannot be merged', () => {
    expect(() => applyAgorCodexLaunchPolicy({ tools: true } as CodexConfigObject)).toThrow(
      'Cannot launch Codex with Agor policy: config.tools must be an object so tools.update_plan can be enabled'
    );
  });

  it('fails clearly when tools.update_plan cannot be merged', () => {
    expect(() =>
      applyAgorCodexLaunchPolicy({ tools: { update_plan: true } } as CodexConfigObject)
    ).toThrow(
      'Cannot launch Codex with Agor policy: config.tools.update_plan must be an object so its enabled flag can be set'
    );
  });
});

describe('MCP credential env vars', () => {
  it('blanks every bearer and header env var in the shells Codex runs', () => {
    const result = applyAgorCodexLaunchPolicy(
      {
        mcp_servers: {
          agor: { url: 'http://localhost:3030/mcp', bearer_token_env_var: 'AGOR_MCP_S1_AGOR' },
          remote: {
            url: 'https://example.test/mcp',
            bearer_token_env_var: 'AGOR_MCP_S1_REMOTE',
            env_http_headers: { 'X-Api-Key': 'AGOR_MCP_S1_REMOTE_HEADER_1' },
          },
          local: { command: 'tool' },
        },
      },
      false
    );
    expect(result.shell_environment_policy).toEqual({
      set: { AGOR_MCP_S1_AGOR: '', AGOR_MCP_S1_REMOTE: '', AGOR_MCP_S1_REMOTE_HEADER_1: '' },
    });
  });

  it('keeps an existing shell policy while blanking the config-derived credential vars', () => {
    const result = applyAgorCodexLaunchPolicy(
      {
        shell_environment_policy: { inherit: 'core', set: { CI: '1' } },
        mcp_servers: {
          agor: { url: 'http://localhost:3030/mcp', bearer_token_env_var: 'AGOR_MCP_S1_AGOR' },
        },
      },
      false
    );
    expect(result.shell_environment_policy).toEqual({
      inherit: 'core',
      set: { CI: '1', AGOR_MCP_S1_AGOR: '' },
    });
  });

  it('sets no shell policy when no MCP credential travels by env var', () => {
    expect(
      applyAgorCodexLaunchPolicy({ mcp_servers: { local: { command: 'tool' } } }, false)
    ).not.toHaveProperty('shell_environment_policy');
  });
});

describe('branch Codex shell credentials', () => {
  it('keeps shell login delete-save-relaunch in the caller home, not shared branch state', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-shell-login-'));
    try {
      const branchHome = join(root, 'branch', 'codex');
      const caller = join(root, 'tenant-a');
      const other = join(root, 'tenant-b', '.codex');
      await mkdir(branchHome, { recursive: true });
      await mkdir(join(caller, '.codex'), { recursive: true });
      await mkdir(other, { recursive: true });
      await writeFile(join(caller, '.codex', 'auth.json'), 'DUMMY-OLD');
      await writeFile(join(other, 'auth.json'), 'DUMMY-OTHER');
      await symlink(join(caller, '.codex', 'auth.json'), join(branchHome, 'auth.json'));
      const policy = applyAgorCodexLaunchPolicy({
        ...branchCodexShellPolicy('branch', caller),
        mcp_servers: { agor: { bearer_token_env_var: 'DUMMY_MCP_BEARER' } },
      });
      expect(policy.shell_environment_policy).toMatchObject({
        set: { CODEX_HOME: join(caller, '.codex'), DUMMY_MCP_BEARER: '' },
      });
      const shellHome = (policy.shell_environment_policy as { set: { CODEX_HOME: string } }).set
        .CODEX_HOME;
      // Model login's unlink then save, and logout's unlink. No provider calls.
      await unlink(join(shellHome, 'auth.json'));
      await writeFile(join(shellHome, 'auth.json'), 'DUMMY-NEW');
      expect((await lstat(join(branchHome, 'auth.json'))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(branchHome, 'auth.json'), 'utf8')).toBe('DUMMY-NEW');
      expect(await readFile(join(other, 'auth.json'), 'utf8')).toBe('DUMMY-OTHER');
      await unlink(join(shellHome, 'auth.json'));
      expect((await lstat(join(branchHome, 'auth.json'))).isSymbolicLink()).toBe(true);
      await expect(readFile(join(branchHome, 'auth.json'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readFile(join(other, 'auth.json'), 'utf8')).toBe('DUMMY-OTHER');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves execution-home shell policy', () => {
    expect(branchCodexShellPolicy('execution_home', '/fixture/home')).toEqual({});
  });
});
