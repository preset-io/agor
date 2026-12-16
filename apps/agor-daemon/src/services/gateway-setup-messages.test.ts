import { describe, expect, it } from 'vitest';
import { missingAiAccessReply, noAccountSetupReply } from './gateway-setup-messages.js';

const settingsUrl = 'https://team.example.com/ui/?user_settings=codex';
const reply = (overrides: Partial<Parameters<typeof missingAiAccessReply>[0]> = {}) =>
  missingAiAccessReply({
    tool: 'codex',
    policy: 'user_preferred',
    runsAsSender: true,
    settingsUrl,
    ...overrides,
  });

describe('noAccountSetupReply', () => {
  it('links to setup, or names the workspace when no link is reachable', () => {
    expect(noAccountSetupReply('ada@example.com', settingsUrl)).toBe(
      `You need to open Agor once as ada@example.com before I can help you here. [Set up Agor](${settingsUrl}), then mention me again. If you can't get in, accept your invite email first, or ask a workspace admin to invite you.`
    );
    expect(noAccountSetupReply('ada@example.com', null)).toContain(
      'Open this workspace in your browser, then mention me again.'
    );
  });
});

describe('missingAiAccessReply', () => {
  it('asks the sender to connect the tool', () => {
    expect(reply()).toBe(
      `I run on Codex, and you haven't connected an account yet. [Connect Codex](${settingsUrl}), then mention me again.`
    );
    expect(reply({ policy: 'tenant_preferred' })).toBe(reply());
    expect(reply({ policy: 'user_required' })).toBe(reply());
  });

  it('gives the settings path when no link is reachable', () => {
    expect(reply({ settingsUrl: null })).toContain('User Settings → AI Providers → Codex');
  });

  it('names the OpenCode provider whose key is missing', () => {
    expect(reply({ tool: 'opencode', openCodeProvider: 'OpenAI' })).toBe(
      `I run on OpenCode with OpenAI, and you haven't added an API key for it yet. [Add an API key](${settingsUrl}), then mention me again.`
    );
    expect(reply({ tool: 'opencode', openCodeProvider: 'OpenAI', settingsUrl: null })).toContain(
      'User Settings → AI Providers → OpenCode'
    );
    expect(reply({ tool: 'opencode', openCodeProvider: 'OpenAI', runsAsSender: false })).toContain(
      'Ask a workspace admin'
    );
  });

  it.each([
    ['only workspace keys are allowed', { policy: 'tenant_required' }, 'for this workspace'],
    ['the channel runs as a fixed user', { runsAsSender: false }, 'for this channel'],
  ] as const)('sends the sender to an admin when %s', (_name, overrides, text) => {
    const message = reply(overrides);
    expect(message).toContain('Ask a workspace admin');
    expect(message).toContain(text);
    expect(message).not.toContain(settingsUrl);
  });
});
