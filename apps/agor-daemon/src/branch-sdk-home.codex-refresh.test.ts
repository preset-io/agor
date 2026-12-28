/**
 * Regression coverage for branch-scoped Codex sessions losing refreshed
 * ChatGPT tokens.
 *
 * Codex's `FileAuthStorage::save` (codex-rs/login/src/auth/storage.rs and
 * storage_file.rs) follows `$CODEX_HOME/auth.json` symlinks, writes a temp
 * file beside the resolved file, renames it over that file, and serializes the
 * read/modify/write with a lock on `$CODEX_HOME/auth.lock`. The script below
 * reproduces those steps so the tests exercise the same filesystem operations
 * against the layout the daemon builds for a branch SDK home.
 */

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { probeBwrapBindFd } from '@agor/core/unix';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareBranchCodexCredentialLinks } from './branch-sdk-home.js';

/**
 * Codex refresh model. argv: <CODEX_HOME> <new auth.json content>.
 * Prints one JSON line: { before, lock } on success or { error } on failure.
 */
const CODEX_REFRESH_SCRIPT = `
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync,
  renameSync, statSync, unlinkSync, writeSync, constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
const [codexHome, next] = process.argv.slice(-2);
try {
  // lock_for_write: open(create, no truncate) $CODEX_HOME/auth.lock.
  const lockFd = openSync(join(codexHome, 'auth.lock'), constants.O_RDWR | constants.O_CREAT, 0o644);
  const lock = realpathSync(join(codexHome, 'auth.lock'));
  // load(): File::open follows symlinks.
  const before = readFileSync(join(codexHome, 'auth.json'), 'utf8');
  // resolve_auth_file: follow symlinks without requiring the final target.
  let path = join(codexHome, 'auth.json');
  for (let i = 0; i < 40; i++) {
    let metadata;
    try { metadata = lstatSync(path); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (!metadata.isSymbolicLink()) break;
    const target = readlinkSync(path);
    path = isAbsolute(target) ? target : join(dirname(path), target);
  }
  // check_replaceable: single link, writable.
  if (statSync(path).nlink > 1) throw Object.assign(new Error('hard link'), { code: 'EMLINK' });
  closeSync(openSync(path, constants.O_WRONLY));
  // tempfile_in(parent) + rename over the resolved file.
  const temporary = join(dirname(path), '.auth-' + randomBytes(6).toString('hex'));
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  writeSync(fd, next);
  fsyncSync(fd);
  closeSync(fd);
  try { renameSync(temporary, path); } catch (error) { unlinkSync(temporary); throw error; }
  closeSync(lockFd);
  console.log(JSON.stringify({ before, lock }));
} catch (error) {
  console.log(JSON.stringify({ error: error.code ?? String(error) }));
}
`;

type RefreshResult = { before?: string; lock?: string; error?: string };

function parseRefresh(stdout: string, stderr: string): RefreshResult {
  const line = stdout.trim().split('\n').pop();
  if (!line) throw new Error(`Codex refresh model produced no result: ${stderr}`);
  return JSON.parse(line) as RefreshResult;
}

function refreshOnHost(codexHome: string, next: string): RefreshResult {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', CODEX_REFRESH_SCRIPT, codexHome, next],
    { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 8000 }
  );
  return parseRefresh(result.stdout, result.stderr);
}

/** Run the refresh model in a bubblewrap sandbox shaped like a per_user launch. */
function refreshInSandbox(input: {
  ownerHomeStore: string;
  sandboxHomeDir: string;
  branchHome: string;
  next: string;
  /** Legacy layout: caller file inode bound over the branch-owned auth.json. */
  legacyFileBind?: { sourceFd: number; destination: string };
}): RefreshResult {
  const codexHome = join(input.branchHome, 'codex');
  const result = spawnSync(
    'bwrap',
    [
      '--unshare-user',
      '--die-with-parent',
      '--ro-bind',
      '/',
      '/',
      '--bind',
      input.ownerHomeStore,
      input.sandboxHomeDir,
      '--bind',
      input.branchHome,
      input.branchHome,
      ...(input.legacyFileBind ? ['--bind-fd', '3', input.legacyFileBind.destination] : []),
      '--setenv',
      'HOME',
      input.sandboxHomeDir,
      '--',
      process.execPath,
      '--input-type=module',
      '-e',
      CODEX_REFRESH_SCRIPT,
      codexHome,
      input.next,
    ],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
      stdio: [
        'ignore',
        'pipe',
        'pipe',
        ...(input.legacyFileBind ? [input.legacyFileBind.sourceFd] : []),
      ],
      timeout: 15_000,
    }
  );
  return parseRefresh(result.stdout, result.stderr);
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'agor-codex-refresh-'));
  roots.push(root);
  const sandboxHomeDir = join(root, 'home', 'agor');
  await mkdir(sandboxHomeDir, { recursive: true });
  const store = async (name: string, content: string) => {
    const dir = join(root, 'stores', name);
    await mkdir(join(dir, '.codex'), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, '.codex', 'auth.json'), content, { mode: 0o600 });
    return dir;
  };
  const branch = async (name: string) => {
    const dir = join(root, 'branch-homes', name);
    await mkdir(join(dir, 'codex'), { recursive: true });
    return dir;
  };
  return { root, sandboxHomeDir, store, branch };
}

describe.runIf(process.platform === 'linux')('branch Codex credential links', () => {
  it('writes a Codex refresh from one branch back to the per-user credential every branch reads', async () => {
    const { store, branch } = await fixture();
    const owner = await store('caller-a', '{"tokens":"DUMMY-OLD"}');
    const branchOne = await branch('one');
    const branchTwo = await branch('two');
    // Without a sandbox, model the per_user overlay by pointing the in-sandbox
    // home at the caller store itself.
    for (const branchHome of [branchOne, branchTwo]) {
      await prepareBranchCodexCredentialLinks({
        branchCodexHome: join(branchHome, 'codex'),
        sandboxHomeDir: owner,
      });
    }

    const first = refreshOnHost(join(branchOne, 'codex'), '{"tokens":"DUMMY-NEW-1"}');
    expect(first).toMatchObject({ before: '{"tokens":"DUMMY-OLD"}' });
    expect(await readFile(join(owner, '.codex', 'auth.json'), 'utf8')).toBe(
      '{"tokens":"DUMMY-NEW-1"}'
    );

    const second = refreshOnHost(join(branchTwo, 'codex'), '{"tokens":"DUMMY-NEW-2"}');
    expect(second).toMatchObject({ before: '{"tokens":"DUMMY-NEW-1"}' });
    expect(await readFile(join(owner, '.codex', 'auth.json'), 'utf8')).toBe(
      '{"tokens":"DUMMY-NEW-2"}'
    );

    // Both branches serialize on the one per-user lock file.
    const sharedLock = await realpath(join(owner, '.codex', 'auth.lock'));
    expect(first.lock).toBe(sharedLock);
    expect(second.lock).toBe(sharedLock);
    for (const branchHome of [branchOne, branchTwo]) {
      // Branch state holds only links: no credential bytes are copied into it.
      expect((await lstat(join(branchHome, 'codex', 'auth.json'))).isSymbolicLink()).toBe(true);
      expect((await lstat(join(branchHome, 'codex', 'auth.lock'))).isSymbolicLink()).toBe(true);
    }
  });

  it('replaces the legacy empty mountpoint and lock file, and is idempotent under concurrency', async () => {
    const { sandboxHomeDir, branch } = await fixture();
    const branchHome = await branch('legacy');
    const codexHome = join(branchHome, 'codex');
    await writeFile(join(codexHome, 'auth.json'), '', { mode: 0o600 });
    await writeFile(join(codexHome, 'auth.lock'), '', { mode: 0o644 });

    await Promise.all(
      Array.from({ length: 16 }, () =>
        prepareBranchCodexCredentialLinks({ branchCodexHome: codexHome, sandboxHomeDir })
      )
    );
    expect(await readlink(join(codexHome, 'auth.json'))).toBe(
      join(sandboxHomeDir, '.codex', 'auth.json')
    );
    expect(await readlink(join(codexHome, 'auth.lock'))).toBe(
      join(sandboxHomeDir, '.codex', 'auth.lock')
    );
  });

  it('fails closed with offline recovery instructions for branch credential bytes', async () => {
    const { sandboxHomeDir, branch } = await fixture();
    const codexHome = join(await branch('corrupt'), 'codex');
    await writeFile(join(codexHome, 'auth.json'), 'DUMMY-MUST-SURVIVE', { mode: 0o600 });
    await expect(
      prepareBranchCodexCredentialLinks({ branchCodexHome: codexHome, sandboxHomeDir })
    ).rejects.toThrow(/Stop.*executors.*remove.*sign in/s);
    expect(await readFile(join(codexHome, 'auth.json'), 'utf8')).toBe('DUMMY-MUST-SURVIVE');
  });

  it.runIf(probeBwrapBindFd())(
    'real bubblewrap: legacy file bind loses the refresh (EBUSY); links write it back per caller',
    async () => {
      const { sandboxHomeDir, store, branch } = await fixture();
      const ownerA = await store('caller-a', 'DUMMY-A-OLD');
      const ownerB = await store('caller-b', 'DUMMY-B-OLD');

      // Legacy layout: empty branch-owned auth.json with the caller inode bound
      // onto it. Codex's rename onto a mountpoint fails, so the refreshed
      // tokens never reach the shared per-user file.
      const legacyBranch = await branch('legacy');
      const legacyTarget = join(legacyBranch, 'codex', 'auth.json');
      await writeFile(legacyTarget, '', { mode: 0o600 });
      const { openCredentialFileForBind } = await import('@agor/core/codex/credential-file');
      const handle = await openCredentialFileForBind(join(ownerA, '.codex', 'auth.json'));
      let legacy: RefreshResult;
      try {
        legacy = refreshInSandbox({
          ownerHomeStore: ownerA,
          sandboxHomeDir,
          branchHome: legacyBranch,
          next: 'DUMMY-A-LOST',
          legacyFileBind: { sourceFd: handle.fd, destination: legacyTarget },
        });
      } finally {
        await handle.close();
      }
      expect(legacy).toEqual({ error: 'EBUSY' });
      expect(await readFile(join(ownerA, '.codex', 'auth.json'), 'utf8')).toBe('DUMMY-A-OLD');

      // Fixed layout on two branches.
      const branchOne = await branch('one');
      const branchTwo = await branch('two');
      for (const branchHome of [branchOne, branchTwo]) {
        await prepareBranchCodexCredentialLinks({
          branchCodexHome: join(branchHome, 'codex'),
          sandboxHomeDir,
        });
      }
      const sandboxLock = join(sandboxHomeDir, '.codex', 'auth.lock');
      const a1 = refreshInSandbox({
        ownerHomeStore: ownerA,
        sandboxHomeDir,
        branchHome: branchOne,
        next: 'DUMMY-A-NEW-1',
      });
      expect(a1).toEqual({ before: 'DUMMY-A-OLD', lock: sandboxLock });
      expect(await readFile(join(ownerA, '.codex', 'auth.json'), 'utf8')).toBe('DUMMY-A-NEW-1');

      // The next Codex process for the same caller on ANOTHER branch reads the
      // refreshed grant instead of the consumed one.
      const a2 = refreshInSandbox({
        ownerHomeStore: ownerA,
        sandboxHomeDir,
        branchHome: branchTwo,
        next: 'DUMMY-A-NEW-2',
      });
      expect(a2).toEqual({ before: 'DUMMY-A-NEW-1', lock: sandboxLock });
      expect(await readFile(join(ownerA, '.codex', 'auth.json'), 'utf8')).toBe('DUMMY-A-NEW-2');

      // Another caller on the same branch resolves to their own store only.
      const b1 = refreshInSandbox({
        ownerHomeStore: ownerB,
        sandboxHomeDir,
        branchHome: branchOne,
        next: 'DUMMY-B-NEW',
      });
      expect(b1).toEqual({ before: 'DUMMY-B-OLD', lock: sandboxLock });
      expect(await readFile(join(ownerB, '.codex', 'auth.json'), 'utf8')).toBe('DUMMY-B-NEW');
      expect(await readFile(join(ownerA, '.codex', 'auth.json'), 'utf8')).toBe('DUMMY-A-NEW-2');
      // Each caller's lock lives in that caller's own store, never in branch state.
      await expect(lstat(join(ownerA, '.codex', 'auth.lock'))).resolves.toBeTruthy();
      await expect(lstat(join(ownerB, '.codex', 'auth.lock'))).resolves.toBeTruthy();
    }
  );

  it.runIf(probeBwrapBindFd())(
    'real bubblewrap: live callers keep their own credential through concurrent launch preparation',
    async () => {
      const { sandboxHomeDir, store, branch } = await fixture();
      const ownerA = await store('caller-a', 'DUMMY-A');
      const ownerB = await store('caller-b', 'DUMMY-B');
      const branchHome = await branch('shared');
      const codexHome = join(branchHome, 'codex');
      await prepareBranchCodexCredentialLinks({ branchCodexHome: codexHome, sandboxHomeDir });

      function launch(ownerHomeStore: string) {
        const child = spawn(
          'bwrap',
          [
            '--unshare-user',
            '--die-with-parent',
            '--ro-bind',
            '/',
            '/',
            '--bind',
            ownerHomeStore,
            sandboxHomeDir,
            '--bind',
            branchHome,
            branchHome,
            '--',
            'sh',
            '-c',
            'while read -r _; do printf "<%s>\\n" "$(cat "$1")"; done',
            'sh',
            join(codexHome, 'auth.json'),
          ],
          { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } }
        );
        const closed = once(child, 'close');
        const lines = createInterface({ input: child.stdout });
        const iterator = lines[Symbol.asyncIterator]();
        let stderr = '';
        child.stderr.on('data', (data) => {
          stderr += data.toString();
        });
        return {
          read: async () => {
            child.stdin.write('read\n');
            const line = await iterator.next();
            expect(line.done, stderr).toBe(false);
            return line.value;
          },
          close: async () => {
            child.stdin.end();
            await closed;
            lines.close();
          },
        };
      }

      const a = launch(ownerA);
      const b = launch(ownerB);
      try {
        expect(await a.read()).toBe('<DUMMY-A>');
        expect(await b.read()).toBe('<DUMMY-B>');
        await Promise.all(
          Array.from({ length: 12 }, () =>
            prepareBranchCodexCredentialLinks({ branchCodexHome: codexHome, sandboxHomeDir })
          )
        );
        expect(await a.read()).toBe('<DUMMY-A>');
        expect(await b.read()).toBe('<DUMMY-B>');
        // A daemon-side credential replacement (import / re-login) is visible
        // to the live sandbox immediately: there is no pinned stale inode.
        await writeFile(join(ownerA, '.codex', 'auth.json.next'), 'DUMMY-A-IMPORTED', {
          mode: 0o600,
        });
        await rename(join(ownerA, '.codex', 'auth.json.next'), join(ownerA, '.codex', 'auth.json'));
        expect(await a.read()).toBe('<DUMMY-A-IMPORTED>');
        expect(await b.read()).toBe('<DUMMY-B>');
      } finally {
        await Promise.all([a.close(), b.close()]);
      }
    }
  );
});
