#!/bin/sh
# Drift harness: build schema_ref from canonical schema.sql, am_test from
# cmd/migrate, then diff columns(format_type)/constraints/indexes.
set -e
MAIN=/home/marco/Documents/projects/lockedin/backend
WT=/home/marco/Documents/projects/lockedin/wt/issue-6
D="$MAIN/.planning/reviews/issue-6-gorm-automigrate"
DC="docker compose -f $MAIN/compose.yaml -f $MAIN/compose.local.yaml"
cd "$MAIN"

COLS="SELECT c.relname||'.'||a.attname||' | '||format_type(a.atttypid,a.atttypmod)||' | '||(CASE WHEN a.attnotnull THEN 'NOTNULL' ELSE 'null' END)||' | '||COALESCE(pg_get_expr(d.adbin,d.adrelid),'-') FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE n.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY 1;"
CONS="SELECT conrelid::regclass||' '||contype||' '||conname||' :: '||pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1;"
IDX="SELECT tablename||' '||indexname||' :: '||indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1;"

for db in schema_ref am_test; do
  $DC exec -T db psql -U root -d root -c "DROP DATABASE IF EXISTS $db" >/dev/null 2>&1 || true
  $DC exec -T db psql -U root -d root -c "CREATE DATABASE $db" >/dev/null 2>&1
done
$DC exec -T db psql -U root -d schema_ref -v ON_ERROR_STOP=1 < db/schema.sql > /tmp/ref_load.log 2>&1 || { echo "SCHEMA_REF LOAD FAILED"; tail -8 /tmp/ref_load.log; exit 1; }
"$WT/migrate" --dsn "host=127.0.0.1 port=5432 user=root dbname=am_test sslmode=disable" > /tmp/am_migrate.log 2>&1 || { echo "MIGRATE FAILED"; tail -12 /tmp/am_migrate.log; exit 1; }

for db in schema_ref am_test; do
  $DC exec -T db psql -U root -d $db -At -c "$COLS" > "$D/v_cols_$db.txt" 2>/dev/null
  $DC exec -T db psql -U root -d $db -At -c "$CONS" > "$D/v_cons_$db.txt" 2>/dev/null
  $DC exec -T db psql -U root -d $db -At -c "$IDX"  > "$D/v_idx_$db.txt"  2>/dev/null
done

echo "###### COLUMN DIFF (< canonical / > automigrate) ######"; diff "$D/v_cols_schema_ref.txt" "$D/v_cols_am_test.txt" || true
echo "###### CONSTRAINT DIFF ######"; diff "$D/v_cons_schema_ref.txt" "$D/v_cons_am_test.txt" || true
echo "###### INDEX DIFF ######"; diff "$D/v_idx_schema_ref.txt" "$D/v_idx_am_test.txt" || true
echo "###### SUMMARY ######"
echo "cols diff lines: $(diff "$D/v_cols_schema_ref.txt" "$D/v_cols_am_test.txt" | grep -cE '^[<>]')"
echo "cons diff lines: $(diff "$D/v_cons_schema_ref.txt" "$D/v_cons_am_test.txt" | grep -cE '^[<>]')"
echo "idx  diff lines: $(diff "$D/v_idx_schema_ref.txt" "$D/v_idx_am_test.txt" | grep -cE '^[<>]')"
