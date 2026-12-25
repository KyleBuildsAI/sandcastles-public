-- SandCastles Migration 063 - DOWN.
-- Intentionally a no-op. Reverting per-agent step counts to their
-- pre-migration values would require knowing each agent's previous
-- value, which isn't recorded. The schema default (50) is preserved
-- regardless. If you need lower per-agent caps, edit those rows
-- explicitly via the Agents UI.
SELECT 1;
