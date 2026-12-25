-- 151: Deep Research attachments. The research box now matches the chat
-- composer (file attach, voice, slash), so a run can carry uploaded documents
-- as extra context. We store the attachment ids; the pipeline resolves their
-- extracted text at run time and feeds it to the planner and synthesizer.
ALTER TABLE deep_research_runs ADD COLUMN IF NOT EXISTS attachment_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
