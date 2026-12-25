-- Add folder_path to projects so each project maps to a physical directory.
ALTER TABLE projects ADD COLUMN IF NOT EXISTS folder_path text;
