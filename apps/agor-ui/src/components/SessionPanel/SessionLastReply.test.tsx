import type { ContentBlock } from '@agor-live/client';
import { describe, expect, it } from 'vitest';
import { assistantText } from './SessionLastReply';

describe('assistantText', () => {
  it('reads a plain reply and the text blocks of a structured one', () => {
    expect(assistantText({ content: 'Done.' })).toBe('Done.');
    const blocks = [
      { type: 'thinking', text: 'hidden' },
      { type: 'text', text: 'First.' },
      { type: 'tool_use' },
      { type: 'text', text: 'Second.' },
    ] as ContentBlock[];
    expect(assistantText({ content: blocks })).toBe('First.\n\nSecond.');
  });
});
