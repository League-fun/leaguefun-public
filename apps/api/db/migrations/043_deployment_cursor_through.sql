-- lf:migration safe
-- The chain time through which a deployment's reader has applied every event.
-- The API reads it to decide that an expired join voucher never landed.
ALTER TABLE deployment_cursors ADD COLUMN IF NOT EXISTS processed_through TIMESTAMPTZ;
