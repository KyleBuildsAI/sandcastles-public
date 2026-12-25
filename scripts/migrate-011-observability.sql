-- Migration 011: Observability tables
-- Phase 5a: Structured logging, failure analysis, weekly reports

-- 1. log_entries: structured log capture
CREATE TABLE IF NOT EXISTS log_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    level TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
    component TEXT NOT NULL,
    message TEXT NOT NULL,
    task_id UUID,
    subtask_id UUID,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_log_entries_created ON log_entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_log_entries_level ON log_entries(level);
CREATE INDEX IF NOT EXISTS idx_log_entries_component ON log_entries(component);
CREATE INDEX IF NOT EXISTS idx_log_entries_task ON log_entries(task_id);

-- 2. failure_analyses: Haiku root cause reports for failed tasks
CREATE TABLE IF NOT EXISTS failure_analyses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    what_happened TEXT NOT NULL,
    why TEXT NOT NULL,
    similar_failures INTEGER NOT NULL DEFAULT 0,
    recommendations TEXT[] DEFAULT '{}',
    severity TEXT NOT NULL DEFAULT 'medium'
        CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_failure_analyses_task ON failure_analyses(task_id);
CREATE INDEX IF NOT EXISTS idx_failure_analyses_created ON failure_analyses(created_at DESC);

-- 3. reports: weekly performance reports
CREATE TABLE IF NOT EXISTS reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_type TEXT NOT NULL DEFAULT 'weekly',
    period_start TIMESTAMPTZ NOT NULL,
    period_end TIMESTAMPTZ NOT NULL,
    summary TEXT NOT NULL,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reports_type ON reports(report_type);
CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at DESC);
