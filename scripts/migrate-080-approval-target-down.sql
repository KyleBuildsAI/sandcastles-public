-- Down for 080
DROP INDEX IF EXISTS idx_approvals_target;
ALTER TABLE approvals DROP CONSTRAINT IF EXISTS approvals_target_pair;
ALTER TABLE approvals DROP COLUMN IF EXISTS target_id;
ALTER TABLE approvals DROP COLUMN IF EXISTS target_kind;
