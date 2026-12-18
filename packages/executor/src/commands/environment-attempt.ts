import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeEnvironmentLifecycleResult,
  type EnvironmentLifecycleResult,
} from '@agor/core/environment/lifecycle-result';
import {
  type BranchID,
  ENVIRONMENT_COMMAND_BUDGET,
  ENVIRONMENT_COMMAND_REPORT_SERVICE,
  type EnvironmentCommandReport,
} from '@agor/core/types';
import type { EnvironmentLifecyclePayload, ExecutorResult } from '../payload-types.js';
import { EnvironmentCommandOutputCapture } from './environment-command-output.js';
import { runBoundedEnvironmentShell } from './environment-shell.js';

/** A rejected report. `status` carries the daemon's HTTP status when it answered. */
export class EnvironmentReportError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'EnvironmentReportError';
  }
}

/**
 * The daemon's deliberate, deterministic report rejections: a malformed report
 * (400), a credential/scope refusal (403), or a superseded/expired attempt (409).
 * They are identical on every replica and never succeed on retry, so retrying only
 * storms the daemon (and an uncoded 5xx-looking rejection would page on-call).
 */
const TERMINAL_REPORT_STATUSES = new Set([400, 403, 409]);

/**
 * Retry everything except those terminal rejections: server (5xx) errors, 408/429,
 * an auth/route gap from a not-yet-ready replica during rollout (401/404), and
 * status-less network/timeout faults are all transient and worth a backed-off retry.
 */
export function isRetryableReportError(error: unknown): boolean {
  const status = error instanceof EnvironmentReportError ? error.status : undefined;
  if (typeof status === 'number') return !TERMINAL_REPORT_STATUSES.has(status);
  return true;
}

/** Why `deliverCompletionReport` stopped: accepted, authoritatively rejected, or out of time. */
export type ReportDeliveryOutcome = 'delivered' | 'rejected' | 'exhausted';

/**
 * Deliver the final result, retrying only transient failures with exponential
 * backoff until the deadline. Stops immediately on a terminal (4xx) rejection.
 * Returns `'delivered'` once a report is durably accepted, `'rejected'` when the
 * daemon authoritatively refuses it, or `'exhausted'` when the deadline passes
 * first — the last two are distinguished so the caller can report the real cause.
 */
export async function deliverCompletionReport(
  send: () => Promise<unknown>,
  resultDeadline: number,
  options: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<ReportDeliveryOutcome> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let backoffMs = 1000;
  while (now() < resultDeadline) {
    try {
      await send();
      return 'delivered';
    } catch (error) {
      if (!isRetryableReportError(error)) return 'rejected';
      const wait = Math.min(backoffMs, resultDeadline - now());
      if (wait <= 0) return 'exhausted';
      await sleep(wait);
      backoffMs = Math.min(backoffMs * 2, 30000);
    }
  }
  return 'exhausted';
}

/**
 * POST a report and resolve once the daemon has durably received it (any 2xx).
 * Each HTTP request authenticates independently and may reach any replica. The
 * acknowledgement body is not read here: a 2xx means the report was recorded, so
 * an unreadable body must never be mistaken for a delivery failure.
 */
async function sendReport(
  payload: EnvironmentLifecyclePayload,
  data: EnvironmentCommandReport,
  deadline: number
): Promise<Response> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new EnvironmentReportError('Environment report deadline expired');
  const response = await fetch(
    `${payload.daemonUrl!.replace(/\/$/, '')}/${ENVIRONMENT_COMMAND_REPORT_SERVICE}`,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(5000, remaining)),
      headers: {
        Authorization: `Bearer ${payload.sessionToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    }
  );
  if (!response.ok) {
    // Release the keep-alive socket; the error body is not needed.
    await response.body?.cancel().catch(() => undefined);
    throw new EnvironmentReportError(
      `Environment report rejected (HTTP ${response.status})`,
      response.status
    );
  }
  return response;
}

type EnvironmentReportDeadlines = { command_deadline: string; result_deadline: string };

async function report(
  payload: EnvironmentLifecyclePayload,
  data: EnvironmentCommandReport,
  deadline: number
) {
  const response = await sendReport(payload, data, deadline);
  return response.json() as Promise<EnvironmentReportDeadlines>;
}

function reportContainment(
  payload: EnvironmentLifecyclePayload,
  scope: Pick<EnvironmentCommandReport, 'branch_id' | 'attempt_id' | 'action'>,
  resultDeadline: number
) {
  const deadline = resultDeadline + ENVIRONMENT_COMMAND_BUDGET.containmentReportMs;
  return deliverCompletionReport(async () => {
    const response = await sendReport(payload, { ...scope, kind: 'containment' }, deadline);
    await response.text().catch(() => undefined);
  }, deadline);
}

export async function handleEnvironmentAttempt(
  payload: EnvironmentLifecyclePayload
): Promise<ExecutorResult> {
  const attempt = payload.params.attempt;
  const action = payload.params.action;
  const scope = { branch_id: payload.params.branchId as BranchID, attempt_id: attempt.id, action };
  // Never run after a failed, duplicate, late, or unacknowledged claim.
  const claimResponse = await sendReport(
    payload,
    { ...scope, kind: 'claim' },
    Date.parse(attempt.claimDeadline)
  );
  const claimed = (await claimResponse.json().catch(() => undefined)) as
    | Partial<EnvironmentReportDeadlines>
    | undefined;
  const admittedDeadline = Date.parse(attempt.resultDeadline);
  const deadline = Math.min(
    Date.parse(claimed?.command_deadline ?? ''),
    Date.parse(attempt.commandDeadline)
  );
  const resultDeadline = Math.min(Date.parse(claimed?.result_deadline ?? ''), admittedDeadline);
  if (
    typeof claimed?.command_deadline !== 'string' ||
    typeof claimed?.result_deadline !== 'string' ||
    !Number.isFinite(deadline) ||
    !Number.isFinite(resultDeadline) ||
    resultDeadline < deadline
  ) {
    // A 2xx proves this exact claim was accepted. A missing HTTP acknowledgement
    // proves no such ownership and must stay outside this release path.
    if (Number.isFinite(admittedDeadline))
      await reportContainment(payload, scope, admittedDeadline);
    return {
      success: false,
      error: {
        code: 'ENVIRONMENT_CLAIM_ACK_INVALID',
        message: 'Environment command did not start because the claim acknowledgement was invalid',
      },
    };
  }
  const output = new EnvironmentCommandOutputCapture({
    parseEnvironmentResult: action === 'start',
  });
  let directory: string | undefined;
  let sequence = 0;
  let progress: Promise<unknown> | undefined;
  const progressTimer = setInterval(() => {
    if (progress) return;
    progress = report(
      payload,
      {
        ...scope,
        kind: 'output',
        sequence: ++sequence,
        output: output.text(),
        truncated: output.truncated,
      },
      resultDeadline
    )
      .catch(() => undefined)
      .finally(() => {
        progress = undefined;
      });
  }, 2000);
  let outcome: 'succeeded' | 'failed' | 'unknown' = 'failed';
  let workspaceQuiescent = true;
  let message = 'Command setup failed';
  let lifecycleResult: EnvironmentLifecycleResult | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'agor-environment-'));
    const resultFile = join(directory, 'result.json');
    // Once the runner can spawn, only its result can attest process-group absence.
    workspaceQuiescent = false;
    const result = await runBoundedEnvironmentShell({
      command: (action === 'start'
        ? payload.params.startCommand
        : action === 'stop'
          ? payload.params.stopCommand
          : payload.params.nukeCommand)!,
      action,
      cwd: payload.params.branchPath!,
      env: { ...payload.env, AGOR_ENVIRONMENT_RESULT_FILE: resultFile },
      deadline,
      onStdout: (chunk) => output.writeStdout(chunk),
      onStderr: (chunk) => output.writeStderr(chunk),
    });
    workspaceQuiescent = result.processGroupAbsent;
    outcome = workspaceQuiescent ? result.outcome : 'unknown';
    message = workspaceQuiescent
      ? result.message
      : 'Owned process-group absence could not be verified; remote outcome is unknown';
    let stdoutResult: EnvironmentLifecycleResult | undefined;
    try {
      stdoutResult = output.finish().environmentResult;
    } catch {
      if (outcome === 'succeeded') {
        outcome = 'unknown';
        message =
          'Command exited successfully but its stdout result was invalid; remote outcome is unknown';
      }
    }
    if (outcome === 'succeeded' && action === 'start') {
      try {
        const file = await open(
          resultFile,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 16384)
            throw new Error('Invalid environment result file');
          const buffer = Buffer.alloc(16385);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          if (bytesRead > 16384) throw new Error('Environment result file too large');
          const value = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
          if (stdoutResult) throw new Error('Multiple environment command results');
          // The exact same strict decoder is checked again at daemon admission.
          lifecycleResult = decodeEnvironmentLifecycleResult(value);
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          lifecycleResult = stdoutResult;
        } else {
          outcome = 'unknown';
          message =
            'Command exited successfully but its result file was invalid; remote outcome is unknown';
          lifecycleResult = undefined;
        }
      }
    }
  } catch {
    outcome = 'unknown';
    message = 'Command execution failed; remote outcome is unknown';
  } finally {
    clearInterval(progressTimer);
    await progress;
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
  const completion: EnvironmentCommandReport = {
    ...scope,
    kind: 'result',
    outcome,
    message,
    output: output.text(),
    truncated: output.truncated,
    ...(lifecycleResult ? { lifecycle_result: lifecycleResult } : {}),
  };
  // An unknown lifecycle result carries no workspace proof. Send observed
  // process-group absence without waiting for result retries to finish.
  const containment =
    workspaceQuiescent && outcome === 'unknown'
      ? reportContainment(payload, scope, resultDeadline)
      : undefined;
  // Retry only report delivery, never the command. First durable settlement wins.
  // A terminal 4xx (stale/expired/superseded attempt) stops at once; transient
  // failures back off instead of hammering the daemon once per second.
  const delivery = await deliverCompletionReport(async () => {
    // Any 2xx durably records the result; the ack body is irrelevant here, so an
    // unreadable body must not re-trigger retries. Drain it to release the socket.
    const response = await sendReport(payload, completion, resultDeadline);
    await response.text().catch(() => undefined);
  }, resultDeadline);
  await containment;
  if (delivery === 'delivered') return { success: outcome === 'succeeded' };
  // The command result may no longer be authoritative for display. Report exact
  // process containment separately so a lost result cannot fence deletion forever.
  if (workspaceQuiescent && !containment) await reportContainment(payload, scope, resultDeadline);
  return {
    success: false,
    error: {
      code: 'ENVIRONMENT_REPORT_LOST',
      message:
        delivery === 'rejected'
          ? 'Command result was rejected by the daemon (the attempt was superseded or expired); outcome will be reported as unknown. No retry.'
          : 'Command result could not be delivered before its deadline; outcome will be reported as unknown.',
    },
  };
}
