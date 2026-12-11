-- lf:migration safe
-- Add deployment identity without assigning ambiguous historical leagues.

CREATE TABLE IF NOT EXISTS chain_deployments (
    id TEXT PRIMARY KEY,
    family SMALLINT NOT NULL,
    network_identity BYTEA NOT NULL,
    execution_address BYTEA NOT NULL,
    configuration_address BYTEA,
    registry_key TEXT NOT NULL,
    manifest_path TEXT NOT NULL,
    evidence_kind TEXT NOT NULL,
    evidence_path TEXT,
    supersedes_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chain_deployments_addresses_check CHECK (
        (family = 1 AND octet_length(execution_address) = 20 AND execution_address <> decode(repeat('00', 20), 'hex') AND configuration_address IS NULL)
        OR
        (family = 2 AND octet_length(execution_address) = 32 AND execution_address <> decode(repeat('00', 32), 'hex') AND configuration_address IS NOT NULL AND octet_length(configuration_address) = 32 AND configuration_address <> decode(repeat('00', 32), 'hex'))
    )
);

CREATE TABLE IF NOT EXISTS user_chain_wallets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL,
    family SMALLINT NOT NULL,
    address_bytes BYTEA NOT NULL,
    provenance TEXT NOT NULL,
    ownership_verified_at TIMESTAMPTZ,
    first_observed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Keep these as indexes rather than column constraints. GORM reconciles named
-- uniqueIndex tags against indexes; a constraint-backed index makes a second
-- AutoMigrate try to drop a synthetic constraint name that never existed.
CREATE UNIQUE INDEX IF NOT EXISTS chain_deployments_registry_key_key
    ON chain_deployments (registry_key);
CREATE UNIQUE INDEX IF NOT EXISTS chain_deployments_identity_network_key
    ON chain_deployments (id, family, network_identity);
CREATE UNIQUE INDEX IF NOT EXISTS user_chain_wallets_user_family_address_key
    ON user_chain_wallets (user_id, family, address_bytes);

-- Identity and historical lineage are append-only. Provenance metadata can be
-- corrected without changing the deployment that financial rows identify.
CREATE OR REPLACE FUNCTION reject_chain_deployment_identity_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.family IS DISTINCT FROM OLD.family
       OR NEW.network_identity IS DISTINCT FROM OLD.network_identity
       OR NEW.execution_address IS DISTINCT FROM OLD.execution_address
       OR NEW.configuration_address IS DISTINCT FROM OLD.configuration_address
       OR NEW.supersedes_id IS DISTINCT FROM OLD.supersedes_id THEN
        RAISE EXCEPTION 'chain deployment identity and lineage are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS chain_deployments_identity_immutable ON chain_deployments;
CREATE TRIGGER chain_deployments_identity_immutable
BEFORE UPDATE OF id, family, network_identity, execution_address, configuration_address, supersedes_id
ON chain_deployments
FOR EACH ROW
EXECUTE FUNCTION reject_chain_deployment_identity_update();

CREATE TABLE IF NOT EXISTS deployment_cursors (
    deployment_id TEXT PRIMARY KEY,
    last_processed_height NUMERIC(20,0) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE leagues ADD COLUMN IF NOT EXISTS deployment_id TEXT;
ALTER TABLE leagues ADD COLUMN IF NOT EXISTS native_league_reference BYTEA;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS deployment_id TEXT;
ALTER TABLE pending_leagues ADD COLUMN IF NOT EXISTS native_league_reference BYTEA;

WITH observed_wallets AS (
    SELECT privy_user_id AS user_id, wallet_address, created_at AS observed_at
    FROM users
    WHERE wallet_address IS NOT NULL
    UNION ALL
    SELECT user_id, wallet_address, joined_at
    FROM league_participants
    UNION ALL
    SELECT user_id, wallet_address, created_at
    FROM pending_league_participants
    UNION ALL
    SELECT user_id, wallet_address, created_at
    FROM league_rewards
), canonical_wallets AS (
    SELECT user_id,
           decode(substr(lower(wallet_address), 3), 'hex') AS address_bytes,
           min(observed_at) AS first_observed_at
    FROM observed_wallets
    WHERE wallet_address ~* '^0x[0-9a-f]{40}$'
      AND lower(wallet_address) <> ('0x' || repeat('0', 40))
    GROUP BY user_id, lower(wallet_address)
)
INSERT INTO user_chain_wallets (user_id, family, address_bytes, provenance, ownership_verified_at, first_observed_at)
SELECT user_id, 1, address_bytes, 'legacy', NULL, first_observed_at
FROM canonical_wallets
ON CONFLICT (user_id, family, address_bytes) DO UPDATE
SET first_observed_at = LEAST(user_chain_wallets.first_observed_at, EXCLUDED.first_observed_at);
