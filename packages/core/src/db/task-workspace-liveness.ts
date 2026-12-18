import { NONTERMINAL_TASK_STATUSES, TaskStatus } from '@agor/core/types';
import { and, eq, gte, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm';
import type { Database } from './client';
import { isSQLiteDatabase, jsonExtract } from './database-wrapper';
import { tasks } from './schema';

export interface VerifiedExecutorAbsence {
  task_id: string;
  requested_at: string;
  recovery_revision: string;
  executor_connected_at: string | null;
  verified_at: string;
}

function timestampAsIso(db: Database, timestamp: SQL): SQL {
  return isSQLiteDatabase(db)
    ? sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${timestamp} / 1000.0, 'unixepoch')`
    : sql`to_char(${timestamp} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

/** A finished Task row alone does not prove its executor stopped writing. */
export function unsettledTaskWorkspaceProducer(db: Database, includeUnfinished = true): SQL {
  const field = (path: string) => jsonExtract(db, tasks.data, path);
  const requestedAt = field('termination_request.requested_at');
  const recoveryRevision = sql`coalesce(${field('termination_request.recovery_revision')}, ${requestedAt})`;
  const proof = field('verified_executor_absence');
  const proofConnection = field('verified_executor_absence.executor_connected_at');
  const hasProofConnection = isSQLiteDatabase(db)
    ? sql`json_type(${tasks.data}, '$.verified_executor_absence.executor_connected_at') is not null`
    : sql`(${tasks.data}->'verified_executor_absence') ? 'executor_connected_at'`;
  const currentConnection = timestampAsIso(db, sql`${tasks.executor_connected_at}`);
  const quiescedAt = field('termination_request.executor_quiesced_at');
  const sdkTermination = field('sdk_failure.termination');
  const verified = or(
    // Only an exact persisted proof can settle a row which has one. Legacy
    // completion markers must not override a mismatched execution identity.
    and(
      eq(field('verified_executor_absence.task_id'), tasks.task_id),
      eq(field('verified_executor_absence.requested_at'), requestedAt),
      eq(field('verified_executor_absence.recovery_revision'), recoveryRevision),
      hasProofConnection,
      sql`${proofConnection} is not distinct from ${currentConnection}`,
      isNotNull(field('verified_executor_absence.verified_at'))
    ),
    and(
      isNull(proof),
      or(
        eq(sdkTermination, 'verified'),
        // Historically, a task-scoped remote quiescence report recorded under
        // the stored request was the positive proof for a completed user Stop.
        and(
          eq(field('executor_mode'), 'templated'),
          eq(field('termination_request.cause'), 'user_stop'),
          eq(tasks.status, TaskStatus.STOPPED),
          isNull(sdkTermination),
          isNull(tasks.termination_coordination_token),
          gte(quiescedAt, requestedAt),
          gte(timestampAsIso(db, sql`${tasks.completed_at}`), quiescedAt)
        )
      )
    )
  );
  return or(
    includeUnfinished ? inArray(tasks.status, [...NONTERMINAL_TASK_STATUSES]) : undefined,
    isNotNull(tasks.termination_unverified_at),
    eq(sdkTermination, 'unverified'),
    and(
      or(isNotNull(field('termination_request')), isNotNull(proof)),
      sql`not coalesce(${verified}, false)`
    )
  )!;
}
