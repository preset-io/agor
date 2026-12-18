CREATE TABLE "branch_archive_receipts" (
  "branch_id" text NOT NULL REFERENCES "branches"("branch_id") ON DELETE CASCADE,
  "request_id" text NOT NULL,
  "precondition_sha256" text NOT NULL,
  "requested_by" text NOT NULL,
  "checkout_incarnation" text NOT NULL,
  "outcome" text NOT NULL,
  "operation_id" text,
  "finished_at" integer,
  "filesystem_status" text,
  "rejection_reason" text,
  "conflicting_operation_id" text,
  "conflicting_generation" integer,
  PRIMARY KEY ("branch_id", "request_id")
);
