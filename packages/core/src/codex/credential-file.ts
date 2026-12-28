import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
} from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';
import { parseCodexAuthJson } from './auth-file.js';
import {
  CREDENTIAL_AUTHORITY_GENERATION_FILENAME,
  CREDENTIAL_AUTHORITY_LOCK_FILENAME,
  CREDENTIAL_AUTHORITY_SIDECAR_FILENAMES,
} from './credential-authority.js';

export {
  CREDENTIAL_AUTHORITY_GENERATION_FILENAME,
  CREDENTIAL_AUTHORITY_LOCK_FILENAME,
  CREDENTIAL_AUTHORITY_SIDECAR_FILENAMES,
} from './credential-authority.js';

const LOCK_WAIT_MS = 10_000;
const FLOCK_EXECUTABLE = '/usr/bin/flock';

interface CredentialDirectory {
  handle: FileHandle;
  path: string;
}

/** An opened directory inode suitable for a race-safe local sandbox bind. */
export interface SyncDirectoryBindSource {
  fd: number;
  close(): void;
}

interface CredentialDirectoryTestOptions {
  /** Deterministic race-test seam; production callers must omit. */
  afterDirectoryOpenForTest?: () => Promise<void>;
  /** Deterministic lock-contention test seam; production callers must omit. */
  afterLockAcquiredForTest?: () => Promise<void>;
  /** Deterministic stable-inode reader/writer test seam; production callers must omit. */
  afterStableTruncateForTest?: () => Promise<void>;
}

interface CredentialLock {
  release: () => Promise<void>;
}

// Keep this sensitive storage primitive's ambient filesystem authority behind
// nine narrow adapters. Besides making the operations auditable by Agor's
// daemon-filesystem boundary registry, callers cannot accidentally bypass the
// directory-capability path with a one-off fs call.
async function openPath(path: string, flags: string | number, mode?: number): Promise<FileHandle> {
  return open(path, flags, mode);
}

// Resolve a trusted, admin/daemon-owned anchor path to its canonical form,
// following any STATIC symlinks in it (e.g. a root-owned `/home/<user>` ->
// `/var/lib/.../<user>` alias on non-standard hosts). Only ever applied to the
// credential directory's parent home, never to a component a sandboxed actor
// can write; the leaf stays O_NOFOLLOW.
async function resolveCanonicalDirectory(path: string): Promise<string> {
  return realpath(path);
}

async function resolveCanonicalDirectoryAnchor(path: string): Promise<{
  path: string;
  missingComponents: string[];
}> {
  let candidate = resolve(path);
  const missingComponents: string[] = [];
  while (true) {
    try {
      return {
        path: await resolveCanonicalDirectory(candidate),
        missingComponents,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      missingComponents.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

async function createDirectory(
  path: string,
  options: { mode?: number; recursive?: boolean } = {}
): Promise<void> {
  await mkdir(path, options);
}

async function inspectLink(path: string) {
  return lstat(path);
}

async function replacePath(from: string, to: string): Promise<void> {
  await rename(from, to);
}

async function removePath(path: string, recursive = false): Promise<void> {
  await rm(path, { recursive, force: true });
}

async function readLinkTarget(path: string): Promise<string> {
  return readlink(path);
}

async function createLink(linkTarget: string, path: string): Promise<void> {
  await symlink(linkTarget, path);
}

function spawnLockAcquirer(lockHandle: FileHandle) {
  return spawn(FLOCK_EXECUTABLE, ['--exclusive', '--wait', String(LOCK_WAIT_MS / 1_000), '3'], {
    stdio: ['ignore', 'ignore', 'ignore', lockHandle.fd],
    detached: false,
    // The helper needs only fd 3. Do not copy database, signing, or
    // application secrets from the daemon.
    env: {},
  });
}

function linuxDirectoryFlags(): number {
  return constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
}

/**
 * Open the credential directory as a race-safe capability. The credential
 * leaf (`.codex`) is opened with `O_NOFOLLOW` relative to its already-open
 * parent, so the final `/proc/self/fd` path stays attached to that inode even
 * if a sandbox process concurrently renames `.codex` and replaces it with a
 * cross-home symlink.
 *
 * The parent home is a distinct trust tier: it and its ancestors are admin- or
 * daemon-owned and not writable by a sandboxed actor, and on non-standard hosts
 * the home may be reached through a STATIC, root-owned symlink alias. We
 * therefore canonicalize the parent (following those static links) and keep
 * `O_NOFOLLOW` strictly for the sandbox-writable leaf, rather than walking the
 * whole path `O_NOFOLLOW` — which would fail closed on a legitimate home alias.
 */
async function openLinuxDirectory(
  rawDirectory: string,
  create: boolean
): Promise<CredentialDirectory> {
  const absolute = resolve(rawDirectory);
  const parent = await resolveCanonicalDirectoryAnchor(dirname(absolute));
  const leaf = basename(absolute);
  // The existing anchor is canonical (symlink-free) and its terminal node is
  // not sandbox-renamable, so following it here is safe. Any not-yet-created
  // tenant/home suffix and the credential leaf are then walked relative to an
  // open descriptor with O_NOFOLLOW, retaining the original recursive-create
  // behavior without following a user-controlled replacement.
  let current = await openPath(parent.path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const component of [...parent.missingComponents, leaf]) {
      const child = join('/proc/self/fd', String(current.fd), component);
      if (create) {
        try {
          await createDirectory(child, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      const next = await openPath(child, linuxDirectoryFlags());
      await current.close();
      current = next;
    }
    if (create) await current.chmod(0o700);
    return { handle: current, path: `/proc/self/fd/${current.fd}` };
  } catch (error) {
    await current.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Standalone macOS/Windows fallback. HA sandbox mode is Linux-only and always
 * uses the race-safe capability path above; this preserves local single-user
 * auth-file support on other platforms while still rejecting a static symlink.
 */
async function openPortableDirectory(
  rawDirectory: string,
  create: boolean
): Promise<CredentialDirectory> {
  const directory = resolve(rawDirectory);
  if (create) await createDirectory(directory, { recursive: true, mode: 0o700 });
  const metadata = await inspectLink(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('Credential directory must be a real directory');
  }
  const handle = await openPath(directory, 'r');
  if (create) await handle.chmod(0o700);
  return { handle, path: directory };
}

async function openCredentialDirectory(target: string, create: boolean) {
  const directory = dirname(resolve(target));
  return process.platform === 'linux'
    ? openLinuxDirectory(directory, create)
    : openPortableDirectory(directory, create);
}

async function syncDirectory(directory: CredentialDirectory): Promise<void> {
  try {
    await directory.handle.sync();
  } catch {
    // Some local filesystems cannot fsync directories. Files are still fsynced
    // before rename; Linux production paths exercise the durable arm.
  }
}

async function readNoFollow(path: string): Promise<string> {
  const flags =
    process.platform === 'linux' ? constants.O_RDONLY | constants.O_NOFOLLOW : constants.O_RDONLY;
  const handle = await openPath(path, flags);
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function atomicWrite(
  directory: CredentialDirectory,
  name: string,
  content: string,
  mode: number
): Promise<void> {
  const target = join(directory.path, name);
  const temporary = join(directory.path, `.${name}.${randomBytes(6).toString('hex')}`);
  const handle = await openPath(temporary, 'wx', mode);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await replacePath(temporary, target);
    await syncDirectory(directory);
  } finally {
    await removePath(temporary);
  }
}

/**
 * Rewrite one pre-created authority leaf without replacing its inode.
 *
 * Bubblewrap file masks are attached to the destination dentry. An atomic
 * rename from the host while a sandbox is alive would install a new dentry
 * underneath the writable `.claude` parent and thereby escape that sandbox's
 * existing leaf mask. Claude's contained authority therefore uses this narrow
 * in-place arm after the real leaves have been materialized. The credential
 * lock still serializes writers; a crash during the rewrite fails closed as an
 * empty/malformed credential rather than publishing an unfenced replacement
 * inode.
 */
async function stableInodeWrite(
  directory: CredentialDirectory,
  name: string,
  content: string,
  mode: number,
  afterTruncateForTest?: () => Promise<void>
): Promise<void> {
  const handle = await openPath(
    join(directory.path, name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
    mode
  );
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error('Credential authority path must be a singly-linked regular file');
    }
    await handle.truncate(0);
    await afterTruncateForTest?.();
    if (content.length > 0) await handle.writeFile(content, 'utf8');
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
}

async function writeAuthorityLeaf(
  directory: CredentialDirectory,
  name: string,
  content: string,
  preserveInode: boolean,
  afterTruncateForTest?: () => Promise<void>
): Promise<void> {
  if (preserveInode && process.platform === 'linux') {
    await stableInodeWrite(directory, name, content, 0o600, afterTruncateForTest);
  } else await atomicWrite(directory, name, content, 0o600);
}

async function acquireLinuxLock(directory: CredentialDirectory): Promise<CredentialLock> {
  const lockHandle = await openPath(
    join(directory.path, CREDENTIAL_AUTHORITY_LOCK_FILENAME),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600
  );
  try {
    const metadata = await lockHandle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) {
      throw new Error('Credential mutation lock must be a singly-linked regular file');
    }
    await lockHandle.chmod(0o600);
    const child = spawnLockAcquirer(lockHandle);
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveClose, rejectClose) => {
        child.once('error', rejectClose);
        child.once('close', (code, signal) => resolveClose({ code, signal }));
      }
    );
    if (outcome.code !== 0) throw new Error('Credential mutation lock timed out');
  } catch (error) {
    await lockHandle.close().catch(() => undefined);
    throw error;
  }

  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      // `flock` applied the lock to the open-file description shared with this
      // descriptor. Retaining it binds lock lifetime directly to the writer;
      // daemon death or this release closes the last local copy.
      await lockHandle.close();
    },
  };
}

async function acquirePortableLock(directory: CredentialDirectory): Promise<CredentialLock> {
  const lockDir = join(directory.path, CREDENTIAL_AUTHORITY_LOCK_FILENAME);
  try {
    await createDirectory(lockDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Credential mutation lock is already held');
    }
    throw error;
  }
  return {
    release: async () => removePath(lockDir, true),
  };
}

/**
 * Linux asks a fixed, secret-free `flock` helper to lock the daemon's open-file
 * description, then retains the original descriptor for the mutation. A
 * database disconnect may release PostgreSQL authority while the callback is
 * still alive, but a retry cannot steal this lock. Process or container death
 * closes the descriptor and releases the kernel lock automatically.
 */
async function acquireLock(directory: CredentialDirectory): Promise<CredentialLock> {
  return process.platform === 'linux'
    ? acquireLinuxLock(directory)
    : acquirePortableLock(directory);
}

async function currentGeneration(path: string): Promise<number> {
  try {
    const value = Number.parseInt(await readNoFollow(path), 10);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/**
 * Point one shared branch-state entry at a fixed in-sandbox credential path.
 *
 * Branch-scoped Codex sessions share `<branch home>/codex` across every
 * collaborator, but each sandbox overlays its own caller's private home at the
 * same `$HOME`. A symlink to `$HOME/.codex/<name>` therefore resolves to the
 * caller's own credential inside every sandbox, while the branch state itself
 * never holds credential bytes. Codex follows this link for reads, for its
 * atomic temp-file + rename replacement, and for its `auth.lock` flock, so a
 * token refresh lands in the one per-user file every later session reads.
 *
 * Replaces only entries that hold no credential bytes: an existing symlink
 * (repaired atomically when its target differs) or an empty singly-linked
 * regular file (the former file mountpoint, or an empty Codex lock file).
 * Directories, FIFOs, hard links, and non-empty files fail closed. Live
 * sandboxes that still had a caller inode mounted on the former mountpoint
 * lose that mount when it is replaced and then resolve the link to the same
 * caller file through their own `$HOME`.
 *
 * Uses the credential directory capability (trusted home anchor, no-follow
 * writable leaf), so a concurrently swapped `codex` directory cannot redirect
 * the write into another branch or tenant.
 */
export async function ensureCredentialRedirectLink(
  link: string,
  linkTarget: string,
  testOptions: Pick<CredentialDirectoryTestOptions, 'afterDirectoryOpenForTest'> = {}
): Promise<void> {
  if (process.platform !== 'linux') {
    throw new Error('Credential redirect links require Linux');
  }
  if (!linkTarget.startsWith(sep)) {
    throw new Error('Credential redirect link target must be absolute');
  }
  const directory = await openCredentialDirectory(link, true);
  try {
    await testOptions.afterDirectoryOpenForTest?.();
    const name = basename(resolve(link));
    const path = join(directory.path, name);
    let metadata: Awaited<ReturnType<typeof inspectLink>> | undefined;
    try {
      metadata = await inspectLink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (metadata?.isSymbolicLink()) {
      if ((await readLinkTarget(path)) === linkTarget) return;
    } else if (metadata && (!metadata.isFile() || metadata.nlink !== 1 || metadata.size !== 0)) {
      throw new Error(
        'Credential redirect link path must be a symlink or an empty singly-linked regular file. ' +
          'Stop all executors on this branch before offline repair; remove the unsafe branch entry ' +
          '(not the caller credential), then sign in again using the caller home and relaunch. ' +
          'Non-empty branch files may contain exposed credentials; do not copy them to another caller.'
      );
    }
    const temporary = join(directory.path, `.${name}.${randomBytes(6).toString('hex')}`);
    try {
      await createLink(linkTarget, temporary);
      await replacePath(temporary, path);
    } finally {
      await removePath(temporary);
    }
    await syncDirectory(directory);
  } finally {
    await directory.handle.close();
  }
}

/**
 * Materialize the real files required by the credential authority and sandbox
 * masks without truncating existing authority bytes.
 *
 * Linux walks the target directory through the same no-follow directory
 * capability used by mutations. Each leaf is opened with O_NOFOLLOW and must
 * be a regular file. This makes a pre-spawn preparation fail closed on a
 * runtime-created directory/file symlink instead of following it into another
 * home. The empty credential created for a signed-out user is intentionally a
 * tombstone/mountpoint; inspectors must report it as not-found.
 */
export async function ensureCredentialAuthorityLayout(target: string): Promise<void> {
  if (process.platform !== 'linux') {
    throw new Error('Credential authority sandbox layout requires Linux');
  }
  const directory = await openCredentialDirectory(target, true);
  try {
    for (const name of [basename(resolve(target)), ...CREDENTIAL_AUTHORITY_SIDECAR_FILENAMES]) {
      const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW;
      const handle = await openPath(join(directory.path, name), flags, 0o600);
      try {
        const metadata = await handle.stat();
        if (!metadata.isFile() || metadata.nlink !== 1) {
          throw new Error('Credential authority path must be a singly-linked regular file');
        }
        await handle.chmod(0o600);
      } finally {
        await handle.close();
      }
    }
    await syncDirectory(directory);
  } finally {
    await directory.handle.close();
  }
}

/**
 * Synchronous pre-spawn form of {@link ensureCredentialAuthorityLayout}.
 *
 * Executor launch is intentionally fire-and-forget and process tracking starts
 * in its synchronous `onSpawn` callback. An asynchronous layout-preparation
 * gap would let Stop observe no child and settle the task before a delayed
 * continuation spawns it. Keep this small filesystem-only operation inside the
 * launch chokepoint so either preparation fails or the child is tracked before
 * `spawnExecutor` returns.
 */
export function ensureCredentialAuthorityLayoutSync(target: string): void {
  if (process.platform !== 'linux') {
    throw new Error('Credential authority sandbox layout requires Linux');
  }

  const absoluteDirectory = resolve(dirname(resolve(target)));
  const directory = openOrCreatePrivateDirectoryForBindSync(absoluteDirectory);
  try {
    const directoryPath = `/proc/self/fd/${directory.fd}`;
    for (const name of [basename(resolve(target)), ...CREDENTIAL_AUTHORITY_SIDECAR_FILENAMES]) {
      const leafFd = openSync(
        join(directoryPath, name),
        constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600
      );
      try {
        const metadata = fstatSync(leafFd);
        if (!metadata.isFile() || metadata.nlink !== 1) {
          throw new Error('Credential authority path must be a singly-linked regular file');
        }
        fchmodSync(leafFd, 0o600);
      } finally {
        closeSync(leafFd);
      }
    }
    try {
      fsyncSync(directory.fd);
    } catch {
      // Match the async arm: not every local filesystem permits directory fsync.
    }
  } finally {
    directory.close();
  }
}

/**
 * Create and open a private directory without following any path component.
 *
 * The walk is rooted at an already-open filesystem root and advances only via
 * `/proc/self/fd/<fd>/<component>` plus `O_DIRECTORY | O_NOFOLLOW`. Existing
 * symlink and non-directory components therefore fail closed. The returned fd
 * pins the validated terminal inode across later pathname replacement and is
 * suitable for bubblewrap's `--bind-fd`; the caller must close it after spawn.
 */
export function openOrCreatePrivateDirectoryForBindSync(
  targetDirectory: string
): SyncDirectoryBindSource {
  if (process.platform !== 'linux') {
    throw new Error('No-follow directory bind sources require Linux');
  }

  const absoluteDirectory = resolve(targetDirectory);
  const root = parse(absoluteDirectory).root;
  let directoryFd = openSync(root, linuxDirectoryFlags());
  try {
    for (const component of absoluteDirectory.slice(root.length).split(sep).filter(Boolean)) {
      const child = join('/proc/self/fd', String(directoryFd), component);
      try {
        mkdirSync(child, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const nextFd = openSync(child, linuxDirectoryFlags());
      closeSync(directoryFd);
      directoryFd = nextFd;
    }
    fchmodSync(directoryFd, 0o700);

    let closed = false;
    return {
      fd: directoryFd,
      close: () => {
        if (closed) return;
        closed = true;
        closeSync(directoryFd);
      },
    };
  } catch (error) {
    closeSync(directoryFd);
    throw error;
  }
}

/** Read one credential file without following its directory or file symlinks. */
export async function readCredentialFile(
  target: string,
  testOptions: CredentialDirectoryTestOptions = {}
): Promise<string> {
  const directory = await openCredentialDirectory(target, false);
  try {
    await testOptions.afterDirectoryOpenForTest?.();
    return await readNoFollow(join(directory.path, basename(resolve(target))));
  } finally {
    await directory.handle.close();
  }
}

/** Coherent reader for stable-inode Claude authority files. */
export async function readCredentialAuthorityFile(target: string): Promise<string> {
  if (process.platform !== 'linux') return readCredentialFile(target);
  const directory = await openCredentialDirectory(target, false);
  try {
    const lock = await acquireLock(directory);
    try {
      return await readNoFollow(join(directory.path, basename(resolve(target))));
    } finally {
      await lock.release();
    }
  } finally {
    await directory.handle.close();
  }
}

/**
 * Open one credential file as a stable bind-mount capability.
 *
 * Linux bubblewrap's `--bind-fd` is the mount-side counterpart to this
 * helper: the daemon opens every directory component and the final file with
 * no-follow semantics, validates the resulting inode, then passes that exact
 * descriptor to bubblewrap. A sandbox process may rename or replace the
 * pathname after this function returns, but it cannot change the inode named
 * by the descriptor. This avoids the check-then-`--bind <path>` race that
 * would otherwise let an actor-controlled `auth.json` symlink select an
 * unrelated host file.
 *
 * The caller owns the returned handle and must keep it open through
 * `child_process.spawn()`, then close its parent-side copy.
 */
export async function openCredentialFileForBind(target: string): Promise<FileHandle> {
  if (process.platform !== 'linux') {
    throw new Error('Credential file descriptor binds require Linux');
  }

  const directory = await openCredentialDirectory(target, false);
  try {
    const handle = await openPath(
      join(directory.path, basename(resolve(target))),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile()) throw new Error('Credential bind source must be a regular file');
      // A second pathname to this inode would let an otherwise hidden file be
      // selected without a symlink. Agor's atomic credential writer always
      // produces a single-link file, so fail closed on unusual manual layouts.
      if (metadata.nlink !== 1) {
        throw new Error('Credential bind source must not have additional hard links');
      }
      return handle;
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  } finally {
    await directory.handle.close();
  }
}

/**
 * Credential mutation with a per-home generation fence. Normal callers use
 * atomic replacement; contained Claude authority uses a locked, stable-inode
 * rewrite so live bwrap masks cannot detach. Linux callers
 * mutate through an opened directory capability, so path replacement cannot
 * redirect a daemon/helper into another user's home.
 */
export async function mutateCredentialFile(
  options: {
    target: string;
    content?: string;
    generation?: number;
    /** Keep Claude authority mountpoints attached across live sandboxes. */
    preserveAuthorityInodes?: boolean;
  } & CredentialDirectoryTestOptions
): Promise<'applied' | 'stale'> {
  const directory = await openCredentialDirectory(options.target, true);
  const targetName = basename(resolve(options.target));
  const target = join(directory.path, targetName);
  try {
    await options.afterDirectoryOpenForTest?.();
    if (options.generation === undefined) {
      if (options.preserveAuthorityInodes) {
        const lock = await acquireLock(directory);
        try {
          await options.afterLockAcquiredForTest?.();
          await writeAuthorityLeaf(
            directory,
            targetName,
            options.content ?? '',
            true,
            options.afterStableTruncateForTest
          );
        } finally {
          await lock.release();
        }
      } else if (options.content === undefined) await removePath(target);
      else await atomicWrite(directory, targetName, options.content, 0o600);
      return 'applied';
    }
    if (!Number.isSafeInteger(options.generation) || options.generation <= 0) {
      throw new Error('Credential mutation generation is invalid');
    }

    const lock = await acquireLock(directory);
    try {
      await options.afterLockAcquiredForTest?.();
      const generationPath = join(directory.path, CREDENTIAL_AUTHORITY_GENERATION_FILENAME);
      if (options.generation < (await currentGeneration(generationPath))) return 'stale';
      await writeAuthorityLeaf(
        directory,
        CREDENTIAL_AUTHORITY_GENERATION_FILENAME,
        `${options.generation}\n`,
        options.preserveAuthorityInodes === true,
        options.afterStableTruncateForTest
      );
      if (options.preserveAuthorityInodes) {
        await writeAuthorityLeaf(
          directory,
          targetName,
          options.content ?? '',
          true,
          options.afterStableTruncateForTest
        );
      } else if (options.content === undefined) {
        await removePath(target);
        await syncDirectory(directory);
      } else {
        await atomicWrite(directory, targetName, options.content, 0o600);
      }
      return 'applied';
    } finally {
      await lock.release();
    }
  } finally {
    await directory.handle.close();
  }
}

/**
 * Advance only the per-home credential generation tombstone. The credential
 * bytes are preserved. This fences an in-flight lower-generation OAuth writer
 * when a newer API-key/token/method choice is committed in PostgreSQL.
 */
export async function advanceCredentialFileGeneration(options: {
  target: string;
  generation: number;
  /** Keep the Claude generation mountpoint attached across live sandboxes. */
  preserveAuthorityInodes?: boolean;
}): Promise<'applied' | 'stale'> {
  if (!Number.isSafeInteger(options.generation) || options.generation <= 0) {
    throw new Error('Credential mutation generation is invalid');
  }
  const directory = await openCredentialDirectory(options.target, true);
  try {
    const lock = await acquireLock(directory);
    try {
      const generationPath = join(directory.path, CREDENTIAL_AUTHORITY_GENERATION_FILENAME);
      if (options.generation < (await currentGeneration(generationPath))) return 'stale';
      await writeAuthorityLeaf(
        directory,
        CREDENTIAL_AUTHORITY_GENERATION_FILENAME,
        `${options.generation}\n`,
        options.preserveAuthorityInodes === true
      );
      return 'applied';
    } finally {
      await lock.release();
    }
  } finally {
    await directory.handle.close();
  }
}

export type CredentialFileCompareAndSwapResult =
  | { outcome: 'written' }
  | { outcome: 'changed'; content?: string };

/**
 * Replace a credential only when the bytes observed before provider I/O are
 * still authoritative.
 *
 * The provider request must happen before this function is called: this holds
 * the per-home kernel lock only for the local compare/generation/write unit.
 * A login, logout, route change, or refresh winner that changed the file while
 * the request was in flight wins; the caller receives the current bytes and
 * must adopt or reject them rather than replaying its stale result.
 */
export async function compareAndSwapCredentialFile(options: {
  target: string;
  expectedContent: string;
  content: string;
  /** HA supplies its durable authority generation; standalone uses only the locked byte CAS. */
  generation?: number;
  /** Keep Claude authority mountpoints attached across live sandboxes. */
  preserveAuthorityInodes?: boolean;
}): Promise<CredentialFileCompareAndSwapResult> {
  if (
    options.generation !== undefined &&
    (!Number.isSafeInteger(options.generation) || options.generation <= 0)
  ) {
    throw new Error('Credential mutation generation is invalid');
  }
  const directory = await openCredentialDirectory(options.target, true);
  const targetName = basename(resolve(options.target));
  const target = join(directory.path, targetName);
  try {
    const lock = await acquireLock(directory);
    try {
      let current: string | undefined;
      try {
        current = await readNoFollow(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (current !== options.expectedContent) {
        return current === undefined
          ? { outcome: 'changed' }
          : { outcome: 'changed', content: current };
      }

      if (options.generation !== undefined) {
        const generationPath = join(directory.path, CREDENTIAL_AUTHORITY_GENERATION_FILENAME);
        if (options.generation < (await currentGeneration(generationPath))) {
          return { outcome: 'changed', content: current };
        }
        await writeAuthorityLeaf(
          directory,
          CREDENTIAL_AUTHORITY_GENERATION_FILENAME,
          `${options.generation}\n`,
          options.preserveAuthorityInodes === true
        );
      }
      await writeAuthorityLeaf(
        directory,
        targetName,
        options.content,
        options.preserveAuthorityInodes === true
      );
      return { outcome: 'written' };
    } finally {
      await lock.release();
    }
  } finally {
    await directory.handle.close();
  }
}

export type VerifiedCodexAuthWrite =
  | { outcome: 'stale' }
  | {
      outcome: 'written';
      authMode: 'chatgpt' | 'api_key';
      planType?: string;
      lastRefresh?: string;
    };

/** Shared write/read-back/parse semantics for daemon-local and executor routes. */
export async function writeVerifiedCodexAuthFile(options: {
  target: string;
  content: string;
  generation?: number;
}): Promise<VerifiedCodexAuthWrite> {
  if (!parseCodexAuthJson(options.content).ok) {
    throw new Error('Codex credential content is malformed');
  }
  if ((await mutateCredentialFile(options)) === 'stale') return { outcome: 'stale' };

  let readBack: string;
  try {
    readBack = await readCredentialFile(options.target);
  } catch {
    readBack = await readCredentialFile(options.target);
  }
  if (readBack !== options.content) throw new Error('Codex credential write verification failed');
  const parsed = parseCodexAuthJson(readBack);
  if (!parsed.ok) throw new Error('Codex credential write verification failed');
  return {
    outcome: 'written',
    authMode: parsed.summary.authMode,
    ...(parsed.summary.planType ? { planType: parsed.summary.planType } : {}),
    ...(parsed.summary.lastRefresh ? { lastRefresh: parsed.summary.lastRefresh } : {}),
  };
}
