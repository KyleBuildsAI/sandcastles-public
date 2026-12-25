-- 154: Deep Thought v2 - minimum-time semantics, research tools, archive.
--
-- duration_minutes is now a MINIMUM, not a budget: the engine keeps
-- deliberating past it until a convergence verdict says the answer has
-- been earned, capped at 2x the minimum as a runaway-spend guard.
-- Sessions are archived (restorable), never deleted. use_tools lets the
-- deliberation research with read-only tools while it thinks;
-- stop_reason records why deliberation ended (converged,
-- finish_requested, time_cap_reached, stalled, cancelled).
ALTER TABLE deep_thought_sessions ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE deep_thought_sessions ADD COLUMN IF NOT EXISTS use_tools BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE deep_thought_sessions ADD COLUMN IF NOT EXISTS stop_reason TEXT;
