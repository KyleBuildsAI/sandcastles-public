-- SandCastles Migration 063: bump every seeded agent's max_iterations
-- to a baseline of 50.
--
-- The schema-level DEFAULT was already 50 (migrate-025-agents.sql), but
-- 18 of the seeded template agents shipped with lower per-agent values
-- (15-40). The v1.5 product spec asks for a uniform 50-step default
-- across all default agents so a brand-new run has enough headroom for
-- the new clarification gate + assumption pauses without hitting the
-- step cap mid-research.
--
-- Only bumps rows currently below 50 - agents the user has already
-- raised above 50 are left alone.

UPDATE agents
SET    max_iterations = 50,
       updated_at     = NOW()
WHERE  max_iterations < 50;
