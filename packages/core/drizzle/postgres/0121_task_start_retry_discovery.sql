-- Recovery intent is written with FAILED, before any process-local backoff.
-- Only routing refs leave this SELECT-only system capability. Hydration and
-- re-admission must re-enter the originating tenant's scope.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
CREATE INDEX "tasks_start_retry_scan_idx"
  ON "tasks" ("tenant_id", "session_id", "created_at")
  WHERE "status" = 'failed'
    AND "data"->'metadata'->>'startup_retry_pending' = 'true'
    AND COALESCE("data"->'metadata'->>'startup_retry_settled', 'false') = 'false';
--> statement-breakpoint
DROP POLICY IF EXISTS "task_queue_discovery" ON "tasks";
--> statement-breakpoint
CREATE POLICY "task_queue_discovery" ON "tasks"
  FOR SELECT
  USING (
    current_setting('agor.system_scope', true) = 'task_queue_discovery'
    AND (
      "status" = 'queued'
      OR (
        "status" = 'failed'
        AND "data"->'metadata'->>'startup_retry_pending' = 'true'
        AND COALESCE("data"->'metadata'->>'startup_retry_settled', 'false') = 'false'
      )
    )
  );
