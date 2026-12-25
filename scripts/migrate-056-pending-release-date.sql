-- SandCastles Migration 056: pending_models.proposed_release_date.
--
-- The OpenRouter catalog response includes a `created` Unix epoch
-- per model - the release date as published by OR. Capturing it
-- at staging time lets the dashboard show a release date on
-- pending rows (so the operator can prioritize newer entries) and
-- carries through to model_registry.release_date when approved.

ALTER TABLE pending_models
  ADD COLUMN IF NOT EXISTS proposed_release_date DATE;
