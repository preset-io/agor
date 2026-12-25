import { spawnSync } from 'node:child_process';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureCredentialRedirectLink } from './credential-file';

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agor-credential-link-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const TARGET = '/home/agor/.codex/auth.json';

describe.runIf(process.platform === 'linux')('branch credential redirect link', () => {
  it('creates one link across concurrent and repeated preparation', async () => {
    const root = await fixture();
    const home = join(root, 'tenant-a', 'branch', 'codex');
    const path = join(home, 'auth.json');
    await Promise.all(Array.from({ length: 16 }, () => ensureCredentialRedirectLink(path, TARGET)));
    const inode = (await lstat(path)).ino;
    for (let i = 0; i < 3; i++) await ensureCredentialRedirectLink(path, TARGET);
    expect((await lstat(path)).ino).toBe(inode);
    expect(await readlink(path)).toBe(TARGET);
    // No temporary links are left behind.
    expect(await readdir(home)).toEqual(['auth.json']);
  });

  it.each(['empty-private', 'empty-lock'])(
    'replaces a legacy %s regular file that holds no credential bytes',
    async (kind) => {
      const root = await fixture();
      const home = join(root, 'branch', 'codex');
      await mkdir(home, { recursive: true });
      const path = join(home, 'auth.json');
      await writeFile(path, '', { mode: 0o600 });
      if (kind === 'empty-lock') await chmod(path, 0o644);
      await ensureCredentialRedirectLink(path, TARGET);
      expect(await readlink(path)).toBe(TARGET);
    }
  );

  it('repairs a link that points anywhere else', async () => {
    const root = await fixture();
    const home = join(root, 'branch', 'codex');
    const foreign = join(root, 'tenant-b', 'auth.json');
    await mkdir(home, { recursive: true });
    await mkdir(join(root, 'tenant-b'));
    await writeFile(foreign, 'DUMMY-TENANT-B', { mode: 0o600 });
    const path = join(home, 'auth.json');
    await symlink(foreign, path);
    await ensureCredentialRedirectLink(path, TARGET);
    expect(await readlink(path)).toBe(TARGET);
    expect(await readFile(foreign, 'utf8')).toBe('DUMMY-TENANT-B');
  });

  it.each(['hardlink', 'directory', 'fifo', 'nonempty'])(
    'rejects a %s leaf without replacing it or mutating another tenant',
    async (kind) => {
      const root = await fixture();
      const home = join(root, 'tenant-a', 'branch', 'codex');
      const foreign = join(root, 'tenant-b', 'auth.json');
      await mkdir(home, { recursive: true });
      await mkdir(join(root, 'tenant-b'));
      await writeFile(foreign, '', { mode: 0o600 });
      const path = join(home, 'auth.json');
      if (kind === 'hardlink') await link(foreign, path);
      if (kind === 'directory') await mkdir(path);
      if (kind === 'fifo') {
        expect(spawnSync('mkfifo', [path]).status).toBe(0);
      }
      if (kind === 'nonempty') await writeFile(path, 'DUMMY-CORRUPT', { mode: 0o600 });
      const before = await lstat(path);
      const foreignBefore = await lstat(foreign);
      await expect(ensureCredentialRedirectLink(path, TARGET)).rejects.toThrow();
      expect(await lstat(path)).toMatchObject({ ino: before.ino, mode: before.mode });
      expect(await lstat(foreign)).toMatchObject({
        ino: foreignBefore.ino,
        mode: foreignBefore.mode,
        size: 0,
      });
      if (kind === 'nonempty') expect(await readFile(path, 'utf8')).toBe('DUMMY-CORRUPT');
    }
  );

  it('rejects a relative link target', async () => {
    const root = await fixture();
    await expect(
      ensureCredentialRedirectLink(join(root, 'codex', 'auth.json'), '../auth.json')
    ).rejects.toThrow(/absolute/);
  });

  it('refuses a symlinked parent and pins the directory across a cross-tenant substitution', async () => {
    const root = await fixture();
    const branch = join(root, 'tenant-a', 'branch');
    const home = join(branch, 'codex');
    const saved = join(branch, 'codex-opened');
    const foreign = join(root, 'tenant-b', 'codex');
    await mkdir(home, { recursive: true });
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, 'auth.json'), '', { mode: 0o600 });
    await ensureCredentialRedirectLink(join(home, 'auth.json'), TARGET, {
      afterDirectoryOpenForTest: async () => {
        await rename(home, saved);
        await symlink(foreign, home);
      },
    });
    // The link landed in the directory that was opened, not the substitute.
    expect(await readlink(join(saved, 'auth.json'))).toBe(TARGET);
    await expect(ensureCredentialRedirectLink(join(home, 'auth.json'), TARGET)).rejects.toThrow();
    expect((await lstat(join(foreign, 'auth.json'))).isFile()).toBe(true);
    expect(await readdir(foreign)).toEqual(['auth.json']);
  });
});
