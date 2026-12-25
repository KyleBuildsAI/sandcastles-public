-- migrate-159-dead-letter: dead-letter queue for permanently-failed BullMQ jobs.
--
-- Every job that exhausts its retries (or stalls past the limit) is recorded
-- here with its full payload, error message, and stack, so a failure is never
-- lost in Redis. Rows are retryable from the dashboard: a retry re-enqueues the
-- original job with fresh attempts and flips status to 'retried'.

CREATE TABLE IF NOT EXISTS dead_letter (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  queue_name      TEXT NOT NULL,
  job_id          TEXT NOT NULL,
  job_name        TEXT NOT NULL,
  job_data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message   TEXT,
  error_stack     TEXT,
  attempts_made   INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 0,
  failure_kind    TEXT NOT NULL DEFAULT 'error',   -- 'error' | 'stalled'
  task_id         UUID,                            -- owning task (job.data.taskId), if any
  cid             TEXT,                            -- correlation id for cross-log tracing
  status          TEXT NOT NULL DEFAULT 'dead',    -- 'dead' | 'retried' | 'resolved'
  failed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  retried_at      TIMESTAMPTZ,
  retry_job_id    TEXT,
  resolved_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One live 'dead' row per (queue, job) so a duplicate failed event cannot
-- double-insert. A later retry that fails again gets a new job_id -> new row.
CREATE UNIQUE INDEX IF NOT EXISTS uq_dead_letter_live
  ON dead_letter (queue_name, job_id)
  WHERE status = 'dead';

CREATE INDEX IF NOT EXISTS idx_dead_letter_failed_at ON dead_letter (failed_at DESC);
CREATE INDEX IF NOT EXISTS idx_dead_letter_status ON dead_letter (status);
CREATE INDEX IF NOT EXISTS idx_dead_letter_task ON dead_letter (task_id);
