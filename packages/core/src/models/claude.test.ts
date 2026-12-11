import { describe, expect, it } from 'vitest';
import {
  AVAILABLE_CLAUDE_MODEL_ALIASES,
  getClaudeAdvisorPairingIssue,
  getClaudeContextWindowLimit,
  hasNativeMillionContext,
  supportsClaudeExtendedContext,
} from './claude.js';

describe('AVAILABLE_CLAUDE_MODEL_ALIASES', () => {
  it('includes current Claude model aliases', () => {
    const ids = AVAILABLE_CLAUDE_MODEL_ALIASES.map((model) => model.id);

    expect(ids).toContain('claude-opus-5-5');
    expect(ids).toContain('claude-opus-5');
    expect(ids).toContain('claude-opus-4-8');
    expect(ids).toContain('claude-sonnet-5-5');
    expect(ids).toContain('claude-sonnet-5');
    expect(ids).toContain('claude-opus-4-7');
    expect(ids).toContain('claude-sonnet-4-6');
    expect(ids).toContain('claude-haiku-5-5');
    expect(ids).toContain('claude-haiku-4-5');
    expect(ids).toContain('claude-fable-5-2');
    expect(ids).toContain('claude-fable-5-1');
    expect(ids).toContain('claude-fable-5');
  });

  it('offers distinct standard and 1M choices only for Claude Code supported models', () => {
    const ids = AVAILABLE_CLAUDE_MODEL_ALIASES.map((model) => model.id);

    expect(ids).not.toContain('claude-opus-4-8[1m]');
    expect(ids).toContain('claude-opus-4-7[1m]');
    expect(ids).toContain('claude-opus-4-6[1m]');
    expect(ids).not.toContain('claude-fable-5-2[1m]');
    expect(ids).not.toContain('claude-haiku-5-5[1m]');
    expect(ids).not.toContain('claude-sonnet-5-5[1m]');
    expect(ids).not.toContain('claude-sonnet-5[1m]');
    expect(ids).toContain('claude-sonnet-4-6[1m]');
    expect(ids).toContain('claude-opus-5-5[1m]');
    expect(ids).toContain('claude-opus-5[1m]');
    expect(ids).not.toContain('claude-sonnet-4-5[1m]');
  });

  it('marks plain Claude Opus 4.8 as native 1M without an extended sibling', () => {
    const opus48 = AVAILABLE_CLAUDE_MODEL_ALIASES.find((model) => model.id === 'claude-opus-4-8');

    expect(opus48).toMatchObject({
      displayName: 'Claude Opus 4.8 · 1M',
      contextWindow: 1_000_000,
    });
  });
});

describe('hasNativeMillionContext', () => {
  it.each([
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-fable-5',
    'claude-sonnet-5-5',
    'claude-sonnet-5',
    'claude-haiku-5-5',
    'claude-opus-4-8',
  ])('recognizes %s as native 1M', (modelId) => {
    expect(hasNativeMillionContext(modelId)).toBe(true);
  });

  it('recognizes a persisted legacy [1m] Opus 4.8 selection as native 1M', () => {
    expect(hasNativeMillionContext('claude-opus-4-8[1m]')).toBe(true);
  });

  it.each(['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-7', 'claude-opus-4-6'])(
    'keeps %s on the opt-in context path',
    (modelId) => {
      expect(hasNativeMillionContext(modelId)).toBe(false);
      expect(hasNativeMillionContext(`${modelId}[1m]`)).toBe(false);
    }
  );
});

describe('Claude context-window accounting fallback', () => {
  it.each(['claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6'])(
    'recognizes %s as a dual context choice',
    (modelId) => expect(supportsClaudeExtendedContext(modelId)).toBe(true)
  );

  it('does not offer an extended choice for native 1M Opus 4.8', () => {
    expect(supportsClaudeExtendedContext('claude-opus-4-8')).toBe(false);
    expect(supportsClaudeExtendedContext('claude-opus-4-8[1m]')).toBe(false);
  });

  it('keeps the 200k/1M toggle unchanged for an unaffected model', () => {
    expect(getClaudeContextWindowLimit('claude-opus-4-7')).toBe(200_000);
    expect(getClaudeContextWindowLimit('claude-opus-4-7[1m]')).toBe(1_000_000);
    expect(hasNativeMillionContext('claude-opus-4-7')).toBe(false);
    expect(supportsClaudeExtendedContext('claude-opus-4-7')).toBe(true);
  });

  it('distinguishes persisted standard, extended, and native-only selections', () => {
    expect(getClaudeContextWindowLimit('claude-opus-4-8')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-opus-4-8[1m]')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-opus-5-5')).toBe(200_000);
    expect(getClaudeContextWindowLimit('claude-opus-5-5[1m]')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-opus-5')).toBe(200_000);
    expect(getClaudeContextWindowLimit('claude-opus-5[1m]')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-sonnet-5-5')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-haiku-5-5')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-sonnet-5')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-fable-5-2')).toBe(1_000_000);
    expect(getClaudeContextWindowLimit('claude-fable-5-1')).toBe(1_000_000);
  });

  it('does not guess for unknown exact models or unsupported suffixes', () => {
    expect(getClaudeContextWindowLimit('custom-claude-model')).toBeUndefined();
    expect(getClaudeContextWindowLimit('claude-sonnet-4-5[1m]')).toBeUndefined();
    expect(getClaudeContextWindowLimit('claude-opus-5-private')).toBeUndefined();
    expect(getClaudeContextWindowLimit('claude-opus-4-8-preview[1m]')).toBeUndefined();
    expect(supportsClaudeExtendedContext('claude-opus-5-private')).toBe(false);
    expect(hasNativeMillionContext('claude-sonnet-5-private')).toBe(false);
  });
});

describe('getClaudeAdvisorPairingIssue', () => {
  it.each([
    ['claude-fable-5-2', 'claude-fable-5-1'],
    ['claude-fable-5-2', 'claude-opus-5-5'],
    ['fable', 'claude-mythos-5-1'],
    ['claude-mythos-5-2', 'opus'],
    [' Claude-Fable-5-2[1m] ', 'claude-sonnet-5-5'],
  ])('flags %s with a %s advisor', (model, advisor) => {
    expect(getClaudeAdvisorPairingIssue(model, advisor)).toMatch(/won't run/);
  });

  it.each([
    ['claude-fable-5-2', 'claude-fable-5-2'],
    ['claude-fable-5-2', 'claude-mythos-5-2'],
    ['claude-fable-5-2', 'fable'],
    ['claude-mythos-5-2', 'claude-fable-5-2'],
    ['claude-fable-5-1', 'claude-fable-5-1'],
    ['claude-opus-5-5', 'claude-sonnet-5-5'],
    ['claude-fable-5-2', undefined],
    [undefined, 'claude-fable-5-1'],
  ])('accepts %s with a %s advisor', (model, advisor) => {
    expect(getClaudeAdvisorPairingIssue(model, advisor)).toBeUndefined();
  });
});
