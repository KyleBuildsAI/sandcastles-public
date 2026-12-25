-- SandCastles Migration 120: keep the original resume file, not just its text.
--
-- Headhunter previously stored only the extracted plain text of the resume
-- (used for scoring). To view the resume as its real document - a Word file
-- rendered inline, or a PDF in the built-in viewer - and to edit it later, we
-- keep the original bytes plus its mime type.
--
--   resume_file        - the original uploaded bytes (PDF/DOCX/TXT). NULL when
--                        the resume was pasted as text rather than uploaded.
--   resume_mime        - mime type, so the viewer knows how to render it.
--   resume_uploaded_at - when the file was last uploaded.

ALTER TABLE headhunter_config
  ADD COLUMN IF NOT EXISTS resume_file bytea,
  ADD COLUMN IF NOT EXISTS resume_mime text,
  ADD COLUMN IF NOT EXISTS resume_uploaded_at timestamptz;

COMMENT ON COLUMN headhunter_config.resume_file IS
  'Original uploaded resume bytes (PDF/DOCX/TXT); NULL if resume was pasted as text.';
