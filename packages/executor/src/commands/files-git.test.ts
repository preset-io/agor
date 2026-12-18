import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createGit } from '../git/index.js';
import { browseBranchFiles, readBranchFile } from './files.js';
import { readBoundedGit } from './files-git.js';

it('reads exact blob bytes and rejects output over budget without truncating', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agor-bounded-git-'));
  try {
    const { git } = createGit(root);
    await git.init();
    await writeFile(join(root, 'file.txt'), ' x\n'.repeat(100_000));
    await git.add('file.txt');
    const args = ['show', ':file.txt'];
    await expect(readBoundedGit(root, args, 400_000)).resolves.toBe(' x\n'.repeat(100_000));
    await expect(readBoundedGit(root, args, 128)).rejects.toThrow();
    await expect(readBoundedGit(root, ['show', ':missing'], 128)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['clone', 'worktree'] as const)(
  'previews %s status without refreshing its index or running fsmonitor',
  async (mode) => {
    const parent = await mkdtemp(join(tmpdir(), 'agor-read-only-git-'));
    const source = join(parent, 'source');
    const checkout = join(parent, 'checkout');
    try {
      const { git } = createGit(parent);
      await git.raw(['init', source]);
      const sourceGit = createGit(source).git;
      await writeFile(join(source, 'tracked.txt'), 'tracked\n');
      await sourceGit.add('tracked.txt');
      await sourceGit.raw([
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.test',
        'commit',
        '-m',
        'fixture',
      ]);
      if (mode === 'clone') {
        // Test-only local transport for a disposable fixture repository.
        await git.raw(['-c', 'protocol.file.allow=always', 'clone', source, checkout]);
      } else {
        await sourceGit.raw(['worktree', 'add', '--detach', checkout]);
      }
      const checkoutGit = createGit(checkout).git;
      const sentinel = join(parent, 'monitor-ran');
      const monitor = join(parent, 'monitor.sh');
      await writeFile(monitor, `#!/bin/sh\nprintf ran > '${sentinel}'\nexit 1\n`, { mode: 0o700 });
      await checkoutGit.addConfig('core.fsmonitor', monitor);
      const indexPath = resolve(
        checkout,
        (await checkoutGit.raw(['rev-parse', '--git-path', 'index'])).trim()
      );
      // Change the working tree stat without changing the blob to provoke an index refresh.
      await utimes(join(checkout, 'tracked.txt'), 1_234_567_890, 1_234_567_890);
      await writeFile(join(checkout, 'new.txt'), 'untracked\n');
      const indexBefore = await readFile(indexPath);
      const statBefore = await stat(indexPath, { bigint: true });

      expect(await browseBranchFiles(checkout)).toContainEqual(
        expect.objectContaining({ path: 'new.txt', gitStatus: 'untracked' })
      );
      expect(await readBranchFile(checkout, 'new.txt')).toMatchObject({
        content: 'untracked\n',
        gitStatus: 'untracked',
      });

      expect(await readFile(indexPath)).toEqual(indexBefore);
      expect(await stat(indexPath, { bigint: true })).toMatchObject({
        ino: statBefore.ino,
        mtimeNs: statBefore.mtimeNs,
        ctimeNs: statBefore.ctimeNs,
      });
      await expect(stat(`${indexPath}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(sentinel)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  }
);
