import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type {
  BranchArchivePrecondition,
  BranchArchiveReceipt,
  BranchID,
  UserID,
  UUID,
} from '../../types';
import { BRANCH_ARCHIVE_PRECONDITION_VERSION } from '../../types/branch-cleanup';
import type { Database } from '../client';
import { insert, select, update } from '../database-wrapper';
import { branchArchiveReceipts, type branches } from '../schema';
import { RepositoryError } from './base';

type BranchRow = typeof branches.$inferSelect;
type ReceiptRow = typeof branchArchiveReceipts.$inferSelect;

export function archiveCheckoutIncarnation(
  row: BranchRow,
  repoPath: string | null | undefined
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        row.branch_id,
        row.repo_id,
        row.created_at.toISOString(),
        row.data.path,
        row.storage_mode,
        row.data.provisioning_attempt_id ?? null,
        repoPath ?? null,
      ])
    )
    .digest('hex');
}

/** Call under the Branch lock when deciding whether to admit or settle a request. */
export class BranchArchiveReceiptRepository {
  constructor(private readonly db: Database) {}

  private key(branchId: string, requestId: string) {
    return and(
      eq(branchArchiveReceipts.branch_id, branchId),
      eq(branchArchiveReceipts.request_id, requestId)
    );
  }

  find(branchId: string, requestId: string): Promise<ReceiptRow | null> {
    return select(this.db).from(branchArchiveReceipts).where(this.key(branchId, requestId)).one();
  }

  async record(
    branchId: BranchID,
    actor: UserID,
    precondition: BranchArchivePrecondition,
    incarnation: string,
    details: Pick<ReceiptRow, 'outcome'> &
      Partial<
        Pick<
          ReceiptRow,
          | 'operation_id'
          | 'rejection_reason'
          | 'conflicting_operation_id'
          | 'conflicting_generation'
        >
      >
  ) {
    await insert(this.db, branchArchiveReceipts)
      .values({
        branch_id: branchId,
        request_id: precondition.requestId,
        precondition_sha256: precondition.preconditionSha256,
        requested_by: actor,
        checkout_incarnation: incarnation,
        ...details,
      })
      .run();
  }

  async settle(
    branchId: BranchID,
    operationId: UUID,
    requestId: string,
    preconditionSha256: string,
    outcome: 'succeeded' | 'failed' | 'unknown',
    at: Date
  ) {
    const receipt = await this.find(branchId, requestId);
    if (
      !receipt ||
      receipt.operation_id !== operationId ||
      receipt.precondition_sha256 !== preconditionSha256 ||
      !['admitted', 'unknown'].includes(receipt.outcome)
    ) {
      throw new RepositoryError('Checked archive receipt no longer matches its operation');
    }
    await update(this.db, branchArchiveReceipts)
      .set({
        outcome,
        finished_at: outcome === 'unknown' ? null : at,
        filesystem_status: outcome === 'succeeded' ? 'deleted' : null,
      })
      .where(this.key(branchId, requestId))
      .run();
  }

  project(
    receipt: ReceiptRow,
    current: BranchRow,
    currentIncarnation: string
  ): BranchArchiveReceipt {
    return {
      contract_version: BRANCH_ARCHIVE_PRECONDITION_VERSION,
      branch_id: receipt.branch_id as BranchID,
      request_id: receipt.request_id,
      precondition_sha256: receipt.precondition_sha256,
      requested_by: receipt.requested_by as UserID,
      checkout_incarnation: receipt.checkout_incarnation,
      current_checkout_incarnation: currentIncarnation,
      current_filesystem_status: current.filesystem_status,
      current_archived: current.archived,
      outcome: receipt.outcome,
      operation_id: (receipt.operation_id ?? undefined) as UUID | undefined,
      finished_at: receipt.finished_at?.toISOString(),
      filesystem_status: receipt.filesystem_status ?? undefined,
      rejection_reason: receipt.rejection_reason ?? undefined,
      conflicting_operation_id: (receipt.conflicting_operation_id ?? undefined) as UUID | undefined,
      conflicting_generation: receipt.conflicting_generation ?? undefined,
    };
  }
}
