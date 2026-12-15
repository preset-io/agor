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
  it('asks the sender to connect the tool and mentions the shared key alternative', () => {
    expect(reply()).toBe(
      `I run on Codex, and you haven't connected an account yet. [Connect Codex](${settingsUrl}), then mention me again. An admin can also add a shared API key for everyone.`
    );
    expect(reply({ policy: 'tenant_preferred' })).toBe(reply());
  });

  it('never offers a shared key the workspace would not use', () => {
    expect(reply({ policy: 'user_required' })).not.toContain('shared API key');
  });

  it('gives the settings path when no link is reachable', () => {
    expect(reply({ settingsUrl: null })).toContain('User Settings → AI Providers → Codex');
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
