import { describe, expect, it, vi } from 'vitest';
import {
  formatMessage,
  relativeDays,
  relativeYears,
  resolveLanguage,
  uiCount,
  uiFixed,
} from './index';
import polish from './pl.json';

describe('interface language', () => {
  it('prefers an explicit choice and handles unavailable or invalid preferences', () => {
    expect(resolveLanguage(null, 'en-US', 'pl')).toBe('pl');
    expect(resolveLanguage('en', 'pl-PL', 'pl')).toBe('en');
    expect(resolveLanguage(null, 'pl-PL', 'unknown')).toBe('pl');
    expect(resolveLanguage('en', 'pl-PL')).toBe('en');
    expect(resolveLanguage('pl', 'en-GB')).toBe('pl');
    expect(resolveLanguage(null, 'pl')).toBe('pl');
    expect(resolveLanguage('unknown', 'PL-pl')).toBe('pl');
    expect(resolveLanguage(null, 'de')).toBe('en');
  });

  it('falls back to the original message and never translates interpolated content', () => {
    expect(formatMessage('pl', 'Uncatalogued {0}', 'Board')).toBe('Uncatalogued Board');
    expect(formatMessage('pl', 'Board')).toBe('Tablica');
    expect(formatMessage('en', 'Board')).toBe('Board');
    expect(formatMessage('pl', 'Open session {0}', 'Board $& {0}')).toBe(
      'Otwórz sesję Board $& {0}'
    );
  });

  it('keeps placeholders, variable names and template examples intact', () => {
    const tokens = (s: string) => (s.match(/\{\{[^}]+\}\}|\{(?:\d+|filepath)\}/g) ?? []).sort();
    const invalid = Object.entries(polish)
      .filter(([en, pl]) => !pl.trim() || tokens(en).join('|') !== tokens(pl).join('|'))
      .map(([en]) => en);
    expect(invalid).toEqual([]);
  });

  it('preserves technical examples and credential prefixes in translated hints', () => {
    const examples =
      /(?:xapp-|xoxb-|sk-(?:ant-)?|text-embedding-3-\w+|@modelcontextprotocol\/\S+|~\/[^\s)…]*|git@github\.com:[\w./-]+|\b[A-Z][A-Z_]+_[A-Z_]+\b)/g;
    for (const [source, translated] of Object.entries(polish)) {
      for (const example of source.match(examples) ?? []) {
        expect(translated, source).toContain(example);
      }
    }
  });

  it('inflects elapsed time and waiting time independently', () => {
    expect(relativeDays(1, false, 'pl')).toBe('1 dzień temu');
    expect(relativeDays(2, true, 'pl')).toBe('czeka od 2 dni');
    expect(relativeYears(1, false, 'pl')).toBe('rok temu');
    expect(relativeYears(2, false, 'pl')).toBe('2 lata temu');
    expect(relativeYears(2, true, 'pl')).toBe('czeka od 2 lat');
    expect(relativeYears(2, true, 'en')).toBe('waiting 2y');
    expect(relativeYears(2, false, 'en')).toBe('2y ago');
  });

  it('keeps fixed precision and only groups English token counts', () => {
    expect(uiFixed(1.5, 2, 'pl')).toBe('1,50');
    expect(uiFixed(1.5, 2, 'en')).toBe('1.50');
    expect(uiFixed(1536 / 1024, 1, 'pl')).toBe('1,5');
    expect(uiFixed(1.25, 1, 'en')).toBe('1.3');
    expect(uiCount('token', 12345, 'en')).toBe('12,345 tokens');
    expect(uiCount('token', 12345, 'pl')).toBe('12\u00a0345 tokenów');
    expect(uiCount('file', 12345, 'en')).toBe('12345 files');
  });

  it('uses the Polish forms for counts, including teens and fractions', () => {
    expect([0, 1, 2, 5, 12, 22, 1.5].map((n) => uiCount('session', n, 'pl'))).toEqual([
      '0 sesji',
      '1 sesja',
      '2 sesje',
      '5 sesji',
      '12 sesji',
      '22 sesje',
      '1,5 sesji',
    ]);
    expect(uiCount('member', 5, 'pl')).toBe('5 członków');
    expect(uiCount('year', 2, 'pl')).toBe('2 lata');
    expect(uiCount('more task', 1, 'pl')).toBe('1 kolejne zadanie');
    expect(uiCount('more task', 22, 'pl')).toBe('22 kolejne zadania');
    expect(uiCount('more task', 12, 'pl')).toBe('12 kolejnych zadań');
    expect(uiCount('more task', 1, 'en')).toBe('1 more task');
    expect(uiCount('permission', 5, 'pl')).toBe('5 próśb o zgodę');
    expect(uiCount('comment', 22, 'pl')).toBe('22 komentarze');
    expect(uiCount('tool call', 12, 'pl')).toBe('12 wywołań narzędzi');
    expect(uiCount('session', 1, 'en')).toBe('1 session');
    expect(uiCount('session', 2, 'en')).toBe('2 sessions');
  });
});

describe('Polish UI', () => {
  it('uses the Polish catalogue for sign-in failures while preserving unknown diagnostics', async () => {
    localStorage.setItem('agor.ui.language', 'pl');
    vi.resetModules();
    try {
      const { loginErrorText, LAUNCH_SIGN_IN_FAILURE } = await import('./login');
      expect(loginErrorText(LAUNCH_SIGN_IN_FAILURE)).toContain('Jednorazowy kod');
      expect(loginErrorText('Invalid login')).toBe('Nieprawidłowe dane logowania');
      expect(loginErrorText('Board')).toBe('Board');
    } finally {
      localStorage.removeItem('agor.ui.language');
      vi.resetModules();
    }
  });
});
