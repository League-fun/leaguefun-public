-- lf:migration safe
-- Record the tenant each account key was derived under, so a tenant change fails at startup.
ALTER TABLE card_accounts ADD COLUMN IF NOT EXISTS tenant_id TEXT;
