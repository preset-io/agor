import { type ChildProcess, spawn } from 'node:child_process';
import { ENVIRONMENT_COMMAND_BUDGET as BUDGET } from '@agor/core/types';
import { assertEnvCommandAllowed } from '@agor/core/unix';

/** A bounded tail, including commands which write one enormous line. */
export class EnvironmentOutput {
  private tail = Buffer.alloc(0);
  truncated = false;
  append(chunk: Buffer) {
    this.truncated ||= this.tail.length + chunk.length > BUDGET.outputBytes;
    this.tail = Buffer.concat([this.tail, chunk.subarray(-BUDGET.outputBytes)]).subarray(
      -BUDGET.outputBytes
    );
  }
  text() {
    let text = this.tail.toString('utf8');
    while (Buffer.byteLength(text, 'utf8') > BUDGET.outputBytes) text = text.slice(1);
    return text;
  }
}

interface EnvironmentShellResult {
  outcome: 'succeeded' | 'failed' | 'unknown';
  message: string;
  processGroupAbsent: boolean;
}

function rejectedBeforeSpawn(message: string): EnvironmentShellResult {
  return { outcome: 'failed', message, processGroupAbsent: true };
}

/** Kill the owned process group even when the shell exits before its descendants. */
export async function runBoundedEnvironmentShell(options: {
  command: string;
  action: 'start' | 'stop' | 'nuke' | 'logs';
  cwd: string;
  env?: Record<string, string>;
  deadline: number;
  output?: EnvironmentOutput;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  cleanupMs?: number;
}): Promise<EnvironmentShellResult> {
  try {
    assertEnvCommandAllowed(options.command, options.action);
  } catch {
    return rejectedBeforeSpawn(`${options.action} command blocked by policy`);
  }
  if (Date.now() >= options.deadline)
    return {
      outcome: 'unknown',
      message: 'Command deadline expired before execution',
      processGroupAbsent: true,
    };
  if (process.platform === 'win32')
    return rejectedBeforeSpawn('Bounded environment process groups require a POSIX executor');
  if (!options.output && (!options.onStdout || !options.onStderr))
    return rejectedBeforeSpawn('Environment shell output capture is required');
  const spawnOptions = {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    shell: true,
    detached: true,
    stdio: 'pipe',
  } as const;
  let child: ChildProcess;
  try {
    child = spawn(options.command, spawnOptions);
  } catch (error) {
    // The native spawn syscall and Node's argument validation run before ownership.
    const failure = error instanceof Error ? (error as NodeJS.ErrnoException) : undefined;
    const validationErrors = ['ERR_INVALID_ARG_VALUE', 'ERR_INVALID_ARG_TYPE', 'ERR_OUT_OF_RANGE'];
    if (failure?.syscall !== 'spawn' && !validationErrors.includes(failure?.code ?? ''))
      throw error;
    return rejectedBeforeSpawn(`${options.action} command could not start`);
  }
  let cleanupFailed = false;
  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') cleanupFailed = true;
    }
  };
  const processGroupAbsent = () => {
    if (!child.pid) return true;
    try {
      process.kill(-child.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  };
  let timedOut = false;
  let interrupted = false;
  let timer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let complete: (result: EnvironmentShellResult) => void;
  let settling = false;
  const result = new Promise<EnvironmentShellResult>((resolve) => {
    complete = resolve;
  });
  const settle = (code: number | null, spawnError = false) => {
    if (settling) return;
    settling = true;
    if (timer) clearTimeout(timer);
    // Success means only the foreground command exited zero. Background work
    // is never hosted: terminate remaining descendants before reporting.
    signalGroup('SIGTERM');
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      signalGroup('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      complete({
        processGroupAbsent: processGroupAbsent(),
        outcome:
          timedOut || interrupted || cleanupFailed
            ? 'unknown'
            : code === 0 && !spawnError
              ? 'succeeded'
              : 'failed',
        message: cleanupFailed
          ? 'Owned process-group cleanup failed; remote outcome is unknown'
          : timedOut
            ? 'Command timed out; remote outcome is unknown'
            : interrupted
              ? 'Executor interrupted; remote outcome is unknown'
              : code === 0
                ? `${options.action} command exited successfully; remote resource state is not certified`
                : `${options.action} command ${spawnError ? 'could not start' : `exited with code ${code}`}`,
      });
    };
    killTimer = setTimeout(finish, options.cleanupMs ?? BUDGET.cleanupMs);
    if (processGroupAbsent()) child.once('close', finish);
  };
  const interrupt = () => {
    interrupted = true;
    settle(null);
  };
  process.once('SIGTERM', interrupt);
  process.once('SIGINT', interrupt);
  child.once('error', (error: NodeJS.ErrnoException) => {
    if (child.pid === undefined && error.syscall?.startsWith('spawn ') && !settling) {
      settling = true;
      complete(rejectedBeforeSpawn(`${options.action} command could not start`));
    } else {
      settle(null, true);
    }
  });
  child.once('exit', (code) => settle(code));
  timer = setTimeout(
    () => {
      timedOut = true;
      settle(null);
    },
    Math.max(1, options.deadline - Date.now())
  );
  try {
    child.stdin?.end();
    child.stdout?.on('data', (chunk: Buffer) =>
      options.onStdout ? options.onStdout(chunk) : options.output!.append(chunk)
    );
    child.stderr?.on('data', (chunk: Buffer) =>
      options.onStderr ? options.onStderr(chunk) : options.output!.append(chunk)
    );
    return await result;
  } finally {
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    process.removeListener('SIGTERM', interrupt);
    process.removeListener('SIGINT', interrupt);
  }
}
