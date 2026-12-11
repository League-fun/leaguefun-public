-- lf:migration destructive
-- Migration: activate contract_events as the chain-event idempotency inbox
-- Date: 2026-06-05
-- Relates: Tier 2 bulletproofing F-1/F-2 (transactional exactly-once event ingestion).
--
-- contract_events has existed in schema.sql since the early gateway work but had
-- no production writer — a dormant table with exactly the shape we need for an
-- event inbox: a UNIQUE(tx_hash, log_index) key over every on-chain log. The
-- scheduler's money handlers now insert a marker row here (ON CONFLICT DO
-- NOTHING) in the SAME transaction as their core financial writes, so a replayed
-- WS/catch-up delivery is detected and skipped — true exactly-once instead of
-- "idempotent, replayed at least once".
--
-- This migration is defensive: it (re)creates the table and the unique key for
-- any deployed database that was initialised from a schema.sql predating
-- contract_events. Fresh databases already have it; every statement is
-- idempotent, so applying this on a DB that already has the table is a no-op.

BEGIN;

CREATE TABLE IF NOT EXISTS contract_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    block_number BIGINT NOT NULL,
    tx_hash TEXT NOT NULL,
    log_index INT NOT NULL,
    event_name TEXT NOT NULL,
    payload JSONB NOT NULL,
    observed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(tx_hash, log_index)
);

-- Backstop in case an older table existed without the composite unique key the
-- inbox relies on (ON CONFLICT (tx_hash, log_index)). Named so re-runs are no-ops.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'contract_events'::regclass
          AND contype = 'u'
          AND conkey = ARRAY[
              (SELECT attnum FROM pg_attribute WHERE attrelid = 'contract_events'::regclass AND attname = 'tx_hash'),
              (SELECT attnum FROM pg_attribute WHERE attrelid = 'contract_events'::regclass AND attname = 'log_index')
          ]::smallint[]
    ) THEN
        ALTER TABLE contract_events
            ADD CONSTRAINT contract_events_tx_hash_log_index_key UNIQUE (tx_hash, log_index);
    END IF;
END $$;

COMMENT ON TABLE contract_events IS
    'Chain-event idempotency inbox: one marker row per processed on-chain log, keyed UNIQUE(tx_hash, log_index). Written by the scheduler money handlers inside their core transaction for exactly-once ingestion (F-1/F-2).';

COMMIT;

-- Reversal (emergency only — drops the exactly-once ledger, reverting to
-- replay-based idempotency):
--   ALTER TABLE contract_events DROP CONSTRAINT IF EXISTS contract_events_tx_hash_log_index_key;
