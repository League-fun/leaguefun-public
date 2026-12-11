-- lf:migration destructive
-- 023_unique_constraints_to_indexes.sql
--
-- Issue #6 (GORM-as-source-of-truth cutover). GORM manages single-column
-- uniqueness as a unique INDEX (via `uniqueIndex:<name>` struct tags), not a
-- table CONSTRAINT. The live schema declared these four as UNIQUE CONSTRAINTS
-- (Postgres auto-named *_key). On a DB that still has them as constraints,
-- AutoMigrate tries to DROP the column's unique constraint (it sees the model
-- field is not `unique`), which would either fail or strip uniqueness.
--
-- Convert each constraint to an identically-named unique index so cmd/migrate's
-- AutoMigrate is a clean no-op. Functionally identical (a unique index enforces
-- the same guarantee; none of these columns are FK targets). Idempotent: only
-- converts while the object is still a constraint.
--
-- This is a DESTRUCTIVE/transform change (the class db/migrations/ is retained
-- for), and must run BEFORE cmd/migrate on the existing prod DB.

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'leagues_name_key' AND contype = 'u') THEN
        ALTER TABLE leagues DROP CONSTRAINT leagues_name_key;
        CREATE UNIQUE INDEX leagues_name_key ON leagues (name);
    END IF;

    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pending_leagues_name_key' AND contype = 'u') THEN
        ALTER TABLE pending_leagues DROP CONSTRAINT pending_leagues_name_key;
        CREATE UNIQUE INDEX pending_leagues_name_key ON pending_leagues (name);
    END IF;

    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vouchers_digest_key' AND contype = 'u') THEN
        ALTER TABLE vouchers DROP CONSTRAINT vouchers_digest_key;
        CREATE UNIQUE INDEX vouchers_digest_key ON vouchers (digest);
    END IF;

    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pro_purchases_tx_hash_key' AND contype = 'u') THEN
        ALTER TABLE pro_purchases DROP CONSTRAINT pro_purchases_tx_hash_key;
        CREATE UNIQUE INDEX pro_purchases_tx_hash_key ON pro_purchases (tx_hash);
    END IF;
END $$;
