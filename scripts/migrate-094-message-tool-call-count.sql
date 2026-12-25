-- 094: tool_call_count on messages.
--
-- The chat context-health ring's tool-density signal currently uses
-- a code-block heuristic (assistant turn contains ``` → assume tool
-- output). That false-positives on code samples and false-negatives
-- on tools that return prose. Persisting the real count from the
-- LLM helper closes the gap.
--
-- DEFAULT 0 means existing rows read as "no tools used", which the
-- signal correctly interprets as low-density. The heuristic stays
-- in place as a fallback so historical conversations that ran
-- before the column existed don't flip green overnight just because
-- their counts are 0.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS tool_call_count INTEGER NOT NULL DEFAULT 0;
