import { describe, expect, it } from 'vitest';
import { generateSlug, generateUniqueSlug } from './slugs';

describe('generateSlug', () => {
  it('slugifies names', () => {
    expect(generateSlug('My Board Name')).toBe('my-board-name');
    expect(generateSlug('  Auth & Security  ')).toBe('auth-security');
    expect(generateSlug('🎉✨💫')).toBe('');
  });

  it('caps the slug at 64 characters', () => {
    expect(generateSlug('a'.repeat(80))).toBe('a'.repeat(64));
  });

  it('does not end with a hyphen when the 64-character cut lands on a separator', () => {
    // The separator before "tail" is the 64th character, so the cut keeps it.
    const name = `${'a'.repeat(63)} tail`;
    const slug = generateSlug(name);
    expect(slug).toBe('a'.repeat(63));
    expect(slug.endsWith('-')).toBe(false);
  });

  it('gives a unique slug for a truncated name without a doubled hyphen', () => {
    const name = `${'a'.repeat(63)} tail`;
    expect(generateUniqueSlug(name, ['a'.repeat(63)])).toBe(`${'a'.repeat(63)}-1`);
  });
});
