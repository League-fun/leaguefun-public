-- lf:migration safe
-- A Base league records its Gateway settlement mode from create, so a join
-- routes by it. The post-migration hook classifies older Base rows.
ALTER TABLE leagues ADD COLUMN IF NOT EXISTS settlement_mode SMALLINT;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS settlement_mode SMALLINT;
