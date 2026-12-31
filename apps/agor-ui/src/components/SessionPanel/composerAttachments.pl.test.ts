import { afterAll, expect, it, vi } from 'vitest';
import { summarizeComposerFileRejections, validateComposerFileIntake } from './composerAttachments';

vi.hoisted(() => localStorage.setItem('agor.ui.language', 'pl'));
afterAll(() => localStorage.removeItem('agor.ui.language'));

it('prioritizes the batch limit over file size and localizes the remaining count', () => {
  const { rejections } = validateComposerFileIntake(
    [
      new File([new Uint8Array(1536)], 'large'),
      new File(['a'], 'first'),
      new File(['b'], 'second'),
    ],
    [],
    { maxFileBytes: 1024, maxTotalBytes: 2048, maxFiles: 1 }
  );
  expect(rejections.map(({ code }) => code)).toEqual(['file-size', 'file-count', 'file-count']);
  expect(rejections[0].reason).toContain('1,5 KiB');
  expect(summarizeComposerFileRejections(rejections)).toBe(
    'first: Do wiadomości możesz dołączyć maksymalnie 1 plik (+2 więcej)'
  );
});
