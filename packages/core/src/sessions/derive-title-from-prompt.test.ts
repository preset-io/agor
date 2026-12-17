import { describe, expect, it } from 'vitest';
import { buildUploadAttachmentPrompt, type UploadPromptAttachment } from '../types/upload.js';
import { deriveTitleFromPrompt } from './derive-title-from-prompt.js';

const attachments: UploadPromptAttachment[] = [
  {
    ref: 'upl_00000000-0000-4000-8000-000000000001',
    filename: 'chart-a.png',
    mimeType: 'image/png',
    size: 5,
  },
  {
    ref: 'upl_00000000-0000-4000-8000-000000000002',
    filename: 'chart-b.png',
    mimeType: 'image/png',
    size: 2048,
  },
];

describe('deriveTitleFromPrompt', () => {
  it('returns short prompts unchanged', () => {
    expect(deriveTitleFromPrompt('Add authentication to the login flow')).toBe(
      'Add authentication to the login flow'
    );
  });

  it('collapses internal whitespace and newlines', () => {
    expect(deriveTitleFromPrompt('Fix   the\n\nbug   in checkout')).toBe('Fix the bug in checkout');
  });

  it('trims leading/trailing whitespace', () => {
    expect(deriveTitleFromPrompt('   hello world   ')).toBe('hello world');
  });

  it('truncates long prompts at a word boundary with an ellipsis', () => {
    const prompt =
      'Implement a full JWT-based authentication system with secure password storage and refresh token rotation';
    const title = deriveTitleFromPrompt(prompt);
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith('…')).toBe(true);
    expect(title).not.toMatch(/\s…$/);
  });

  it('hard-cuts when there is no reasonable word boundary', () => {
    const prompt = `${'a'.repeat(100)} b`;
    const title = deriveTitleFromPrompt(prompt);
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith('…')).toBe(true);
  });

  it('returns an empty string for blank input', () => {
    expect(deriveTitleFromPrompt('   ')).toBe('');
    expect(deriveTitleFromPrompt('')).toBe('');
  });

  it('returns an empty string for an attachment-only prompt', () => {
    expect(deriveTitleFromPrompt('Attached files:\n- .agor/uploads/chart.png')).toBe('');
  });

  it('derives from user text after the attachment preamble', () => {
    expect(
      deriveTitleFromPrompt(
        'Attached files:\n- .agor/uploads/chart-a.png\n- .agor/uploads/chart-b.png\n\nCompare these charts'
      )
    ).toBe('Compare these charts');
  });

  it('derives from slash-command text before the attachment block', () => {
    expect(
      deriveTitleFromPrompt('/compact focus on this chart\n\nAttached files:\n- /tmp/chart.png')
    ).toBe('/compact focus on this chart');
  });

  it('derives from user text after an upload attachment block', () => {
    expect(
      deriveTitleFromPrompt(buildUploadAttachmentPrompt('Compare these charts', attachments))
    ).toBe('Compare these charts');
  });

  it('derives from slash-command text before an upload attachment block', () => {
    expect(
      deriveTitleFromPrompt(
        buildUploadAttachmentPrompt('/compact focus on this chart', attachments)
      )
    ).toBe('/compact focus on this chart');
  });

  it('returns an empty string for an upload-attachment-only prompt', () => {
    expect(deriveTitleFromPrompt(buildUploadAttachmentPrompt('', attachments))).toBe('');
  });
});
