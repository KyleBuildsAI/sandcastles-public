-- 092: Per-model context-health threshold overrides.
--
-- The chat header's context-rot ring uses default green/yellow/red
-- thresholds (25/60/100). Some models genuinely degrade earlier or
-- later than the default - e.g. a model with strong long-context
-- recall can stay green to 50% of its window, while a model with
-- known mid-context drift should flip yellow at 15%.
--
-- Overrides are stored as a JSONB blob with optional green/yellow/red
-- numeric fields; missing keys fall back to the defaults at render
-- time. NULL means "use defaults" for the whole model.

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS context_health_overrides JSONB;
