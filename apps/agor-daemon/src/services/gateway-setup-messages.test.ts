import { describe, expect, it } from 'vitest';
import {
  missingAiAccessReply,
  noAccountSetupReply,
  slackSenderMention,
} from './gateway-setup-messages.js';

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

  it('names the sender when a mention is given', () => {
    expect(reply({ senderMention: '<@U0CS123>' })).toBe(`<@U0CS123> ${reply()}`);
    expect(reply({ runsAsSender: false, senderMention: '<@U0CS123>' })).not.toContain('<@');
  });

  it('gives the settings path when no link is reachable', () => {
    expect(reply({ settingsUrl: null })).toContain('User Settings → AI Providers → Codex');
  });

  it.each([
    [
      'only workspace keys are allowed',
      { policy: 'tenant_required' },
      'for this workspace yet. Ask a workspace admin',
    ],
    [
      'the channel runs as a fixed user',
      { runsAsSender: false },
      'for this channel yet. Ask the Agor user this channel runs as, or a workspace admin',
    ],
  ] as const)('sends the sender to someone else when %s', (_name, overrides, text) => {
    const message = reply(overrides);
    expect(message).toContain(text);
    expect(message).not.toContain(settingsUrl);
  });
});

describe('slackSenderMention', () => {
  it('mentions Slack user ids only', () => {
    expect(slackSenderMention('U0CS123')).toBe('<@U0CS123>');
    expect(slackSenderMention('W0CS123')).toBe('<@W0CS123>');
    for (const id of [undefined, '', 'unknown', 'U0CS123> <!channel', 'B0CS123']) {
      expect(slackSenderMention(id)).toBeNull();
    }
  });
});
