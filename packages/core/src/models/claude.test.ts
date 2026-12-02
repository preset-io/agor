import { describe, expect, it } from 'vitest';
import {
  AVAILABLE_CLAUDE_MODEL_ALIASES,
  alignContextUsageSnapshot,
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

    expect(ids).toContain('claude-opus-4-8[1m]');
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
});

describe('hasNativeMillionContext', () => {
  it.each([
    'claude-fable-5-2',
    'claude-fable-5-1',
    'claude-fable-5',
    'claude-sonnet-5-5',
    'claude-sonnet-5',
    'claude-haiku-5-5',
  ])('recognizes %s as native 1M', (modelId) => {
    expect(hasNativeMillionContext(modelId)).toBe(true);
  });

  it.each([
    'claude-opus-5-5',
    'claude-opus-5',
    'claude-opus-4-8',
    'claude-opus-4-7',
    'claude-opus-4-6',
  ])('keeps %s on the opt-in context path', (modelId) => {
    expect(hasNativeMillionContext(modelId)).toBe(false);
    expect(hasNativeMillionContext(`${modelId}[1m]`)).toBe(false);
  });
});

describe('Claude context-window accounting fallback', () => {
  it.each(['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6'])(
    'recognizes %s as a dual context choice',
    (modelId) => expect(supportsClaudeExtendedContext(modelId)).toBe(true)
  );

  it('distinguishes persisted standard, extended, and native-only selections', () => {
    expect(getClaudeContextWindowLimit('claude-opus-4-8')).toBe(200_000);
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

describe('alignContextUsageSnapshot', () => {
  const sdkReports1m = { totalTokens: 72_320, maxTokens: 1_000_000, percentage: 7 };

  it('rebases a 1M SDK snapshot onto the selected 200k Claude window', () => {
    expect(alignContextUsageSnapshot(sdkReports1m, 'claude-opus-4-8')).toEqual({
      totalTokens: 72_320,
      maxTokens: 200_000,
      percentage: 36.16,
    });
  });

  it('leaves the snapshot alone when the 1M window was selected', () => {
    expect(alignContextUsageSnapshot(sdkReports1m, 'claude-opus-4-8[1m]')).toEqual(sdkReports1m);
  });

  it('leaves the snapshot alone for unknown or non-Claude models', () => {
    expect(alignContextUsageSnapshot(sdkReports1m, 'gpt-6.2-astra')).toEqual(sdkReports1m);
    expect(alignContextUsageSnapshot(sdkReports1m, undefined)).toEqual(sdkReports1m);
  });

  it('leaves a snapshot that already matches the selected 200k window', () => {
    const snapshot = { totalTokens: 72_320, maxTokens: 200_000, percentage: 36 };
    expect(alignContextUsageSnapshot(snapshot, 'claude-opus-4-8')).toEqual(snapshot);
  });

  it('clamps a rebased percentage to the 0-100 range', () => {
    expect(
      alignContextUsageSnapshot(
        { totalTokens: 0, maxTokens: 1_000_000, percentage: 0 },
        'claude-opus-4-8'
      )
    ).toEqual({ totalTokens: 0, maxTokens: 200_000, percentage: 0 });
    expect(
      alignContextUsageSnapshot(
        { totalTokens: 300_000, maxTokens: 1_000_000, percentage: 30 },
        'claude-opus-4-8'
      )
    ).toEqual({ totalTokens: 300_000, maxTokens: 200_000, percentage: 100 });
  });
});
