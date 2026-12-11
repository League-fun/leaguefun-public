#!/bin/sh
# Thorough #6 cutover battery: reconciliation (fresh==prod-after-deploy),
# idempotency, and constraint enforcement. Runs against scratch DBs only.
set -e
MAIN=/home/marco/Documents/projects/lockedin/backend
D="$MAIN/.planning/reviews/issue-6-gorm-automigrate"
DC="docker compose -f $MAIN/compose.yaml -f $MAIN/compose.local.yaml"
MIG=/tmp/migrate
cd "$MAIN"
PSQL() { $DC exec -T db psql -U root -d "$1" -v ON_ERROR_STOP=1; }
PSQLc() { $DC exec -T db psql -U root -d "$1" -tA -c "$2" 2>/dev/null; }
mk() { $DC exec -T db psql -U root -d root -c "DROP DATABASE IF EXISTS $1" >/dev/null 2>&1; $DC exec -T db psql -U root -d root -c "CREATE DATABASE $1" >/dev/null 2>&1; }
# catalog snapshot, EXCLUDING the schema_migrations ledger (infra, prod-only)
FULL() { local db=$1 out=$2; { $DC exec -T db psql -U root -d $db -At -c "SELECT c.relname||'.'||a.attname||'|'||format_type(a.atttypid,a.atttypmod)||'|'||a.attnotnull FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped AND c.relname<>'schema_migrations' ORDER BY 1;"; $DC exec -T db psql -U root -d $db -At -c "SELECT conrelid::regclass||' '||contype||' '||conname||' :: '||pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace AND conrelid::regclass::text<>'schema_migrations' ORDER BY 1;"; $DC exec -T db psql -U root -d $db -At -c "SELECT indexname||' :: '||indexdef FROM pg_indexes WHERE schemaname='public' AND tablename<>'schema_migrations' ORDER BY 1;"; } > "$out" 2>/dev/null; }

# replicate apply-migrations.sh logic (ledger + backfill<020 + apply pending) against $1
applyMigs() {
  local db=$1
  PSQLc $db "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());" >/dev/null
  if [ "$(PSQLc $db 'SELECT count(*) FROM schema_migrations;')" = "0" ]; then
    for m in db/migrations/*.sql; do v=$(basename "$m" .sql); case "$v" in 0[01][0-9]_*) PSQLc $db "INSERT INTO schema_migrations(version) VALUES ('$v') ON CONFLICT DO NOTHING;" >/dev/null;; esac; done
  fi
  for m in db/migrations/*.sql; do
    v=$(basename "$m" .sql)
    if [ "$(PSQLc $db "SELECT count(*) FROM schema_migrations WHERE version='$v';")" = "0" ]; then
      PSQL $db < "$m" >/tmp/mig.log 2>&1 || { echo "    MIGRATION FAILED: $v"; tail -3 /tmp/mig.log; return 1; }
      PSQLc $db "INSERT INTO schema_migrations(version) VALUES ('$v');" >/dev/null
    fi
  done
}

DSN() { echo "host=127.0.0.1 port=5432 user=root dbname=$1 sslmode=disable"; }

echo "########## TEST 1: cutover reconciliation (prod + ledgered migrations + AutoMigrate == fresh) ##########"
mk cutover; PSQL cutover < $D/prod_schema.sql >/dev/null 2>&1
applyMigs cutover
$MIG --dsn "$(DSN cutover)" >/tmp/c.log 2>&1 && echo "cutover migrate OK" || { echo "cutover migrate FAILED"; tail -8 /tmp/c.log; }
mk fresh; $MIG --dsn "$(DSN fresh)" >/dev/null 2>&1
FULL cutover $D/B_cutover.txt; FULL fresh $D/B_fresh.txt
echo "RECONCILIATION DIFF (cutover < vs fresh >) — must be 0:"
diff $D/B_cutover.txt $D/B_fresh.txt && echo "  ✓ IDENTICAL" || echo "  ^ DIFFERENCES ABOVE"

echo "########## TEST 2: idempotency (re-run ledgered migrations + AutoMigrate on cutover) ##########"
applyMigs cutover && echo "  2nd applyMigs OK (no re-run of historical)"
$MIG --dsn "$(DSN cutover)" >/tmp/c2.log 2>&1 && echo "  2nd migrate OK" || { echo "  2nd migrate FAILED"; tail -5 /tmp/c2.log; }
FULL cutover $D/B_cutover2.txt
echo "  schema changed by 2nd run (must be 0): $(diff $D/B_cutover.txt $D/B_cutover2.txt | grep -cE '^[<>]')"

echo "########## TEST 3: constraint ENFORCEMENT (on fresh AutoMigrate DB) ##########"
# expect_fail: a statement that MUST be rejected
ef() { if PSQLc fresh "$2" >/dev/null 2>&1; then echo "  ✗ NOT ENFORCED: $1"; else echo "  ✓ rejected: $1"; fi; }
ok() { if PSQLc fresh "$2" >/dev/null 2>&1; then echo "  ✓ accepted: $1"; else echo "  ✗ valid insert REJECTED: $1"; fi; }
ok  "valid user" "INSERT INTO users(privy_user_id,username) VALUES('u1','alice');"
ef  "xp < 0 (users_xp_nonneg)" "INSERT INTO users(privy_user_id,username,xp) VALUES('u2','b',-1);"
ef  "bad badge_tier enum" "INSERT INTO users(privy_user_id,username,claimed_badge) VALUES('u3','c','platinum');"
ok  "valid scheduled league" "INSERT INTO leagues(id,name,league_type,entry_fee,supported_coins,enrollment_start,enrollment_end,start_time,end_time) VALUES('11111111-1111-1111-1111-111111111111','L1','scheduled',0,'{btc}','2026-01-01','2026-01-02','2026-01-03','2026-01-04');"
ef  "duplicate league name (leagues_name_key)" "INSERT INTO leagues(id,name,league_type,entry_fee,supported_coins,enrollment_start,enrollment_end,start_time,end_time) VALUES('22222222-2222-2222-2222-222222222222','L1','scheduled',0,'{btc}','2026-01-01','2026-01-02','2026-01-03','2026-01-04');"
ef  "bad time order (leagues_check)" "INSERT INTO leagues(id,name,league_type,entry_fee,supported_coins,enrollment_start,enrollment_end,start_time,end_time) VALUES('33333333-3333-3333-3333-333333333333','L2','scheduled',0,'{btc}','2026-02-04','2026-02-03','2026-02-02','2026-02-01');"
ef  "custom league bad entry_code (leagues_entry_code_format)" "INSERT INTO leagues(id,name,league_type,entry_code,entry_fee,supported_coins,enrollment_start,enrollment_end,start_time,end_time) VALUES('44444444-4444-4444-4444-444444444444','L3','custom','bad!!',0,'{btc}','2026-01-01','2026-01-02','2026-01-03','2026-01-04');"
ef  "FK: participant -> nonexistent league" "INSERT INTO league_participants(league_id,user_id,captain,players,wallet_address) VALUES('99999999-9999-9999-9999-999999999999','u1','btc','{a,b,c,d}','0xabc');"
ef  "empty wallet_address (chk_lp_wallet_address_not_empty)" "INSERT INTO league_participants(league_id,user_id,captain,players,wallet_address) VALUES('11111111-1111-1111-1111-111111111111','u1','btc','{a,b,c,d}','');"
ok  "valid participant" "INSERT INTO league_participants(league_id,user_id,captain,players,wallet_address) VALUES('11111111-1111-1111-1111-111111111111','u1','btc','{a,b,c,d}','0xabc');"
ok  "contract_event row" "INSERT INTO contract_events(block_number,tx_hash,log_index,event_name,payload) VALUES(1,'0xdead',0,'X','{}');"
ef  "duplicate (tx_hash,log_index) inbox" "INSERT INTO contract_events(block_number,tx_hash,log_index,event_name,payload) VALUES(2,'0xdead',0,'Y','{}');"

mk cutover >/dev/null 2>&1; mk fresh >/dev/null 2>&1
$DC exec -T db psql -U root -d root -c "DROP DATABASE IF EXISTS cutover" >/dev/null 2>&1
$DC exec -T db psql -U root -d root -c "DROP DATABASE IF EXISTS fresh" >/dev/null 2>&1
echo "########## battery done ##########"
