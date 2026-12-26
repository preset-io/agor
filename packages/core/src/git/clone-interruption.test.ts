import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simpleGit } from 'simple-git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneRepo, getRemoteUrl } from './index';

const gitPackage = fileURLToPath(new URL('../../../git/src/index.ts', import.meta.url));

/**
 * Runs `cloneRepo` in its own process and kills that process with SIGKILL.
 *
 * Every Git command and every rename is one step. `before:N` dies just before
 * step N. `transfer` also kills Git itself, as soon as the local copy has
 * written its staging origin.
 */
const CLONE_AND_DIE = `
  import childProcess from 'node:child_process';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import path from 'node:path';

  const [gitPackage, url, targetDir, killAt] = process.argv.slice(1);
  const die = () => {
    process.kill(process.pid, 'SIGKILL');
    for (;;);
  };
  let step = 0;
  const nextStep = () => {
    step += 1;
    if (killAt === 'before:' + step) die();
  };
  const { spawn } = childProcess;
  childProcess.spawn = (...args) => {
    nextStep();
    const child = spawn(...args);
    const argv = args[1] ?? [];
    if (killAt === 'transfer' && argv.includes('clone') && argv.includes('--no-hardlinks')) {
      const config = path.join(argv.at(-2), '.git', 'config');
      const destination = [config, path.join(argv.at(-1), '.git', 'config')];
      const started = () =>
        destination.some((file) => {
          try {
            return fs.readFileSync(file, 'utf8').includes('agor-git-clone-');
          } catch {
            return false;
          }
        });
      while (!started());
      process.kill(child.pid, 'SIGKILL');
      die();
    }
    return child;
  };
  const { rename } = fs.promises;
  fs.promises.rename = (...args) => {
    nextStep();
    return rename(...args);
  };
  syncBuiltinESMExports();

  const { cloneRepo } = await import(gitPackage);
  await cloneRepo({ url, targetDir });
`;

describe.skipIf(process.platform === 'win32')('cloneRepo after an interruption', () => {
  let tempDir: string;
  let remoteDir: string;
  let targetDir: string;

  beforeEach(async () => {
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agor-interrupted-')));
    remoteDir = path.join(tempDir, 'remote');
    targetDir = path.join(tempDir, 'repos', 'org', 'repo');
    await fs.mkdir(remoteDir);
    await fs.mkdir(path.join(tempDir, 'tmp'));
    const git = simpleGit(remoteDir);
    await git.init(['--initial-branch=main']);
    await git.addConfig('user.name', 'Test User');
    await git.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(remoteDir, 'README.md'), '# Test Repo');
    await git.add('README.md');
    await git.commit('Initial commit');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function cloneKilledAt(killAt: string): Promise<NodeJS.Signals | null> {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--conditions=source',
        '--input-type=module',
        '--eval',
        CLONE_AND_DIE,
        gitPackage,
        remoteDir,
        targetDir,
        killAt,
      ],
      {
        env: { ...process.env, TMPDIR: path.join(tempDir, 'tmp') },
        stdio: ['ignore', 'ignore', 'pipe'],
      }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const [code, signal] = await once(child, 'close');
    if (!signal && code !== 0) throw new Error(stderr);
    return signal;
  }

  async function expectCompleteClone(): Promise<void> {
    expect(await getRemoteUrl(targetDir)).toBe(remoteDir);
    expect(await fs.readFile(path.join(targetDir, 'README.md'), 'utf8')).toBe('# Test Repo');
    expect((await simpleGit(targetDir).status()).isClean()).toBe(true);
  }

  /** What a clone killed during the local transfer left behind before clones were staged. */
  async function leaveStagingOrigin(): Promise<string> {
    const stagedClone = path.join(tempDir, 'tmp', 'agor-git-clone-Ab12Cd', 'repository');
    await fs.mkdir(path.dirname(stagedClone), { recursive: true });
    await simpleGit().clone(remoteDir, stagedClone, ['--no-checkout']);
    await simpleGit().clone(stagedClone, targetDir, ['--no-checkout']);
    await fs.rm(path.dirname(stagedClone), { recursive: true });
    return stagedClone;
  }

  it('never exposes a partial repository and recovers on retry, wherever it was killed', async () => {
    const siblings = path.dirname(targetDir);
    let kills = 0;
    for (const killAt of ['transfer', ...Array.from({ length: 40 }, (_, i) => `before:${i + 1}`)]) {
      const signal = await cloneKilledAt(killAt);
      if (signal) {
        kills += 1;
        const entries = await fs.readdir(targetDir).catch(() => []);
        if (entries.length > 0) await expectCompleteClone();
      }

      await cloneRepo({ url: remoteDir, targetDir });
      await expectCompleteClone();
      expect(await fs.readdir(siblings), killAt).toEqual(['repo']);
      await fs.rm(siblings, { recursive: true });
      if (!signal) break;
    }
    // Every step was reached: the last run finished without being killed.
    expect(kills).toBeGreaterThan(5);
    expect(kills).toBeLessThan(41);
  }, 120_000);

  it('sets aside a leftover that still points at staging and clones again', async () => {
    const stagedClone = await leaveStagingOrigin();

    await cloneRepo({ url: remoteDir, targetDir });

    await expectCompleteClone();
    const siblings = await fs.readdir(path.dirname(targetDir));
    const setAside = siblings.filter((entry) => entry.startsWith('repo.unfinished-'));
    expect(siblings).toHaveLength(2);
    expect(setAside).toHaveLength(1);
    expect(await getRemoteUrl(path.join(path.dirname(targetDir), setAside[0]))).toBe(stagedClone);
  });

  it('leaves a staging-origin repository alone when it holds files or a checkout', async () => {
    const stagedClone = await leaveStagingOrigin();
    await fs.writeFile(path.join(targetDir, 'notes.txt'), 'keep me');
    await expect(cloneRepo({ url: remoteDir, targetDir })).rejects.toThrow('different remote');
    expect(await fs.readFile(path.join(targetDir, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(stagedClone));

    await fs.rm(path.join(targetDir, 'notes.txt'));
    await simpleGit(targetDir).raw(['read-tree', 'HEAD']);
    await expect(cloneRepo({ url: remoteDir, targetDir })).rejects.toThrow('different remote');
    expect(await fs.readdir(path.dirname(targetDir))).toEqual(['repo']);
  });

  it('clones into an existing empty directory and leaves nothing beside it on failure', async () => {
    await fs.mkdir(targetDir, { recursive: true });
    await expect(cloneRepo({ url: `${remoteDir}-missing`, targetDir })).rejects.toThrow();
    expect(await fs.readdir(path.dirname(targetDir))).toEqual([]);

    await fs.mkdir(targetDir);
    await cloneRepo({ url: remoteDir, targetDir });
    await expectCompleteClone();
    expect(await fs.readdir(path.dirname(targetDir))).toEqual(['repo']);
  });

  it.skipIf(process.getuid?.() === 0)(
    'clones in place when the parent directory is not writable',
    async () => {
      await fs.mkdir(targetDir, { recursive: true });
      await fs.chmod(path.dirname(targetDir), 0o555);
      try {
        await cloneRepo({ url: remoteDir, targetDir });
        await expectCompleteClone();
      } finally {
        await fs.chmod(path.dirname(targetDir), 0o755);
      }
    }
  );
});
