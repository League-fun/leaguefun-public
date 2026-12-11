-- Schema-drift snapshot query (issue #207).
--
-- Single source of truth for the golden schema snapshot: this exact query is
-- run by BOTH db/regen-schema-snapshot.sh (to (re)generate db/schema.snapshot.txt)
-- and the `schema-drift` CI job (to diff the live-migrated schema against the
-- committed golden). It captures the structural schema of the `public` schema
-- via pg_catalog — columns (with rendered types + NOT NULL), constraints
-- (pg_get_constraintdef), and indexes (indexdef).
--
-- Determinism (why no pg_dump normalization is needed):
--   * catalog rendering is stable for a fixed Postgres MAJOR version
--     (CI + compose both pin one tag — rendering shifts across majors),
--   * every query ORDER BYs by name,
--   * the `schema_migrations` ledger is excluded (prod-only infra, absent on a
--     fresh AutoMigrate DB),
--   * no volatile values (timestamps, oids, row counts) are selected.
--
-- Run with: psql -At -f db/schema-snapshot.sql   (the -At flag is required —
-- unaligned, tuples-only — so the output is a stable line-per-object stream).

\echo ===== columns (table.column|type|notnull) =====
SELECT c.relname || '.' || a.attname || '|' || format_type(a.atttypid, a.atttypmod) || '|' || a.attnotnull
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND a.attnum > 0
  AND NOT a.attisdropped
  AND c.relname <> 'schema_migrations'
ORDER BY 1;

\echo ===== constraints (table contype conname :: def) =====
-- docs/DECISIONS.md 2026-11-06: this file stays identical on 14 and 18. The
-- columns section already records NOT NULL, so contype 'n' rows are left out.
SELECT conrelid::regclass || ' ' || contype::text || ' ' || conname || ' :: ' || pg_get_constraintdef(oid)
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace
  AND conrelid::regclass::text <> 'schema_migrations'
  AND contype <> 'n'
ORDER BY 1;

\echo ===== indexes (indexname :: def) =====
SELECT indexname || ' :: ' || indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename <> 'schema_migrations'
ORDER BY 1;
