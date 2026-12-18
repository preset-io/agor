CREATE TABLE "branch_archive_receipts" (
  "tenant_id" text DEFAULT 'default' NOT NULL,
  "branch_id" varchar(36) NOT NULL,
  "request_id" text NOT NULL,
  "precondition_sha256" text NOT NULL,
  "requested_by" varchar(36) NOT NULL,
  "checkout_incarnation" text NOT NULL,
  "outcome" text NOT NULL,
  "operation_id" varchar(36),
  "finished_at" timestamp with time zone,
  "filesystem_status" text,
  "rejection_reason" text,
  "conflicting_operation_id" varchar(36),
  "conflicting_generation" integer,
  PRIMARY KEY ("branch_id", "request_id"),
  CONSTRAINT "branch_archive_receipts_tenant_branch_fk" FOREIGN KEY ("tenant_id", "branch_id") REFERENCES "branches" ("tenant_id", "branch_id") ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);
--> statement-breakpoint
CREATE INDEX "branch_archive_receipts_tenant_id_idx" ON "branch_archive_receipts" ("tenant_id");
--> statement-breakpoint
ALTER TABLE "branch_archive_receipts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "branch_archive_receipts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation_branch_archive_receipts" ON "branch_archive_receipts"
USING (COALESCE(current_setting('agor.system_scope', true), '') = '' AND "tenant_id" = NULLIF(current_setting('agor.tenant_id', true), ''))
WITH CHECK (COALESCE(current_setting('agor.system_scope', true), '') = '' AND "tenant_id" = NULLIF(current_setting('agor.tenant_id', true), ''));
