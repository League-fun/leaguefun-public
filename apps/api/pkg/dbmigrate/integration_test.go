package dbmigrate

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// scratch gives each test its own database on the server TEST_MIGRATE_DSN
// names. The runner reads and writes a ledger and real tables, so the states it
// distinguishes — fresh, adopted, ledgered — cannot be faked in memory.
func scratch(t *testing.T) *gorm.DB {
	t.Helper()
	src := os.Getenv("TEST_MIGRATE_DSN")
	if src == "" {
		t.Skip("TEST_MIGRATE_DSN not set")
	}
	admin, err := gorm.Open(postgres.Open(src), &gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open source: %v", err)
	}
	name := "dbmig_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	if err := admin.Exec("CREATE DATABASE " + name).Error; err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	t.Cleanup(func() {
		sqlDB, _ := admin.DB()
		admin.Exec("DROP DATABASE IF EXISTS " + name + " WITH (FORCE)")
		if sqlDB != nil {
			_ = sqlDB.Close()
		}
	})
	db, err := gorm.Open(postgres.Open(replaceDBName(src, name)),
		&gorm.Config{Logger: logger.Default.LogMode(logger.Silent)})
	if err != nil {
		t.Fatalf("open scratch: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("open scratch pool: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	return db
}

// replaceDBName points a DSN at another database on the same server. Both libpq
// forms are in use: dev/ci-local.sh passes the keyword form that
// config.Database.DSN() builds, and a developer usually exports the URL form.
func replaceDBName(dsn, name string) string {
	if !strings.Contains(dsn, "://") {
		out := []string{}
		for _, kv := range strings.Fields(dsn) {
			if strings.HasPrefix(kv, "dbname=") {
				continue
			}
			out = append(out, kv)
		}
		return strings.Join(append(out, "dbname="+name), " ")
	}
	i := strings.LastIndex(dsn, "/")
	rest := dsn[i+1:]
	if q := strings.Index(rest, "?"); q >= 0 {
		return dsn[:i+1] + name + rest[q:]
	}
	return dsn[:i+1] + name
}

// probe is a two-migration set: one safe, one that rewrites existing rows.
func probe() fstest.MapFS {
	return fstest.MapFS{
		"migrations/001_make_marker.sql": &fstest.MapFile{Data: []byte(
			"-- lf:migration safe\nCREATE TABLE IF NOT EXISTS marker (n int);\nINSERT INTO marker VALUES (1);")},
		"migrations/002_rewrite_rows.sql": &fstest.MapFile{Data: []byte(
			"-- lf:migration destructive\nUPDATE marker SET n = 99;")},
	}
}

func loadProbe(t *testing.T) []Migration {
	t.Helper()
	all, err := Load(probe())
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	return all
}

func ledger(t *testing.T, db *gorm.DB) []string {
	t.Helper()
	var out []string
	if err := db.Raw("SELECT version FROM schema_migrations ORDER BY version").Scan(&out).Error; err != nil {
		t.Fatalf("read ledger: %v", err)
	}
	return out
}

// A fresh database has nothing to preserve, and no numbered migration can run
// before the tables exist — they all ALTER what AutoMigrate creates. So it
// baselines itself and applies nothing.
func TestRun_AFreshDatabaseBaselinesAndAppliesNothing(t *testing.T) {
	db := scratch(t)

	res, err := Run(db, loadProbe(t), Options{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Applied) != 0 {
		t.Errorf("applied %v on a fresh database", res.Applied)
	}
	if got := ledger(t, db); len(got) != 2 {
		t.Errorf("ledger = %v, want both migrations recorded", got)
	}
	var n int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'marker'").Scan(&n)
	if n != 0 {
		t.Error("a fresh database ran a migration; AutoMigrate builds the schema instead")
	}
}

// The case that matters. Production carries 020 through 025 in its schema and
// has no ledger, and a replayed transform rewrites live rows. Inferring a baseline
// there is the failure this refuses.
func TestRun_AnAdoptedDatabaseRefusesUntilBaselined(t *testing.T) {
	db := scratch(t)
	if err := db.Exec("CREATE TABLE users (id int)").Error; err != nil {
		t.Fatalf("seed: %v", err)
	}

	_, err := Run(db, loadProbe(t), Options{})
	if err == nil {
		t.Fatal("Run applied migrations to a database somebody had already migrated by hand")
	}
	if !strings.Contains(err.Error(), "--baseline") {
		t.Errorf("the error does not say how to fix it: %v", err)
	}
	var n int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'marker'").Scan(&n)
	if n != 0 {
		t.Error("it ran a migration before refusing")
	}
}

func TestBaseline_RecordsWithoutRunning(t *testing.T) {
	db := scratch(t)
	all := loadProbe(t)

	recorded, err := Baseline(db, all, "001")
	if err != nil {
		t.Fatalf("Baseline: %v", err)
	}
	if len(recorded) != 1 || recorded[0] != "001_make_marker" {
		t.Fatalf("recorded %v, want only 001_make_marker", recorded)
	}
	var n int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'marker'").Scan(&n)
	if n != 0 {
		t.Error("Baseline executed a migration; it must only record")
	}
}

// Once baselined, the deploy applies what is above the line and nothing below.
func TestRun_AppliesOnlyWhatIsAboveTheBaseline(t *testing.T) {
	db := scratch(t)
	all := loadProbe(t)
	if _, err := Baseline(db, all, "001"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}
	if err := db.Exec("CREATE TABLE marker (n int)").Error; err != nil {
		t.Fatalf("seed: %v", err)
	}
	db.Exec("INSERT INTO marker VALUES (1)")

	var n int
	res, err := Run(db, all, Options{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Applied) != 1 || res.Applied[0] != "002_rewrite_rows" {
		t.Fatalf("applied %v, want only 002_rewrite_rows", res.Applied)
	}
	db.Raw("SELECT n FROM marker").Scan(&n)
	if n != 99 {
		t.Errorf("marker = %d, want 99", n)
	}
}

// The ledger is what makes it exactly once. A second deploy is a no-op even
// though the migration itself would happily run again.
func TestRun_IsExactlyOnceAcrossDeploys(t *testing.T) {
	db := scratch(t)
	all := loadProbe(t)
	if _, err := Baseline(db, all, "001"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}
	db.Exec("CREATE TABLE marker (n int)")
	db.Exec("INSERT INTO marker VALUES (1)")
	if _, err := Run(db, all, Options{}); err != nil {
		t.Fatalf("first run: %v", err)
	}
	db.Exec("UPDATE marker SET n = 7")

	res, err := Run(db, all, Options{})
	if err != nil {
		t.Fatalf("second run: %v", err)
	}
	if len(res.Applied) != 0 {
		t.Fatalf("a second deploy re-applied %v", res.Applied)
	}
	var n int
	db.Raw("SELECT n FROM marker").Scan(&n)
	if n != 7 {
		t.Errorf("marker = %d, want 7: the migration ran a second time", n)
	}
}

// A failing migration must leave neither its change nor a ledger row claiming
// it happened. Postgres gives transactional DDL, which is what makes this hold
// for schema statements too.
func TestRun_AFailureLeavesNoLedgerRowAndNoChange(t *testing.T) {
	db := scratch(t)
	bad := fstest.MapFS{
		// A baselined migration, so the ledger is not empty and Run does not
		// take the adopted-database refusal instead of the path under test.
		"migrations/000_baselined.sql": &fstest.MapFile{Data: []byte("-- lf:migration safe")},
		"migrations/001_ok.sql": &fstest.MapFile{Data: []byte(
			"-- lf:migration safe\nCREATE TABLE IF NOT EXISTS marker (n int);")},
		"migrations/002_broken.sql": &fstest.MapFile{Data: []byte(
			"-- lf:migration safe\nCREATE TABLE later (n int);\nSELECT 1/0;")},
	}
	all, err := Load(bad)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if _, err := Baseline(db, all, "000"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}
	db.Exec("CREATE TABLE users (id int)")

	if _, err := Run(db, all, Options{}); err == nil {
		t.Fatal("Run reported success on a migration that divides by zero")
	}
	got := ledger(t, db)
	for _, v := range got {
		if v == "002_broken" {
			t.Fatalf("the ledger claims 002_broken applied: %v", got)
		}
	}
	if len(got) != 2 {
		t.Errorf("ledger = %v, want the baselined one and the one that succeeded", got)
	}
	var n int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'later'").Scan(&n)
	if n != 0 {
		t.Error("the failed migration left its table behind")
	}
}

func TestBaseline_IsIdempotent(t *testing.T) {
	db := scratch(t)
	all := loadProbe(t)
	if _, err := Baseline(db, all, "002"); err != nil {
		t.Fatalf("first: %v", err)
	}
	again, err := Baseline(db, all, "002")
	if err != nil {
		t.Fatalf("second: %v", err)
	}
	if len(again) != 0 {
		t.Errorf("a second baseline recorded %v", again)
	}
	if got := ledger(t, db); len(got) != 2 {
		t.Errorf("ledger = %v, want 2 rows", got)
	}
}

func TestRun_ReportsThePendingRangeWhenItRefuses(t *testing.T) {
	db := scratch(t)
	db.Exec("CREATE TABLE users (id int)")
	_, err := Run(db, loadProbe(t), Options{})
	if err == nil {
		t.Fatal("expected a refusal")
	}
	for _, want := range []string{"001_make_marker", "002_rewrite_rows"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("the refusal does not name %s: %v", want, err)
		}
	}
}

// Most real migrations are several statements in one file, and they used to be
// fed to psql, which speaks the simple protocol. Run applies them inside a
// transaction through gorm, so this asserts that path carries a whole file
// rather than only its first command.
func TestRun_AppliesAMultiStatementFileWhole(t *testing.T) {
	db := scratch(t)
	multi := fstest.MapFS{
		"migrations/000_baselined.sql": &fstest.MapFile{Data: []byte("-- lf:migration safe")},
		"migrations/001_two_statements.sql": &fstest.MapFile{Data: []byte(
			"-- lf:migration safe\nCREATE TABLE pair (n int);\nCREATE INDEX pair_n ON pair (n);")},
	}
	all, err := Load(multi)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if _, err := Baseline(db, all, "000"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}
	db.Exec("CREATE TABLE users (id int)")

	res, err := Run(db, all, Options{})
	if err != nil {
		t.Fatalf("Run refused a multi-statement file: %v", err)
	}
	if len(res.Applied) != 1 {
		t.Fatalf("applied %v, want 001_two_statements", res.Applied)
	}
	var tbl, idx int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'pair'").Scan(&tbl)
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'pair_n'").Scan(&idx)
	if tbl != 1 || idx != 1 {
		t.Errorf("table=%d index=%d; both statements of the file must have run", tbl, idx)
	}
}

// 027 is the migration that still has work to do on the test box: ALTER TABLE
// then an UPDATE. Drive the real file against a database shaped like that box.
func TestRun_AppliesTheRealMigration027(t *testing.T) {
	db := scratch(t)
	all, err := Load(shippedForTest(t))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	// The columns 027 reads, as AutoMigrate leaves them.
	db.Exec(`CREATE TABLE users (
		privy_user_id text PRIMARY KEY, claimed_badge text, pro_via_purchase boolean)`)
	db.Exec(`CREATE TABLE pro_purchases (user_id text)`)
	if err := db.Exec(`CREATE TABLE referral_credits (amount_usdt bigint NOT NULL)`).Error; err != nil {
		t.Fatal(err)
	}
	db.Exec(`INSERT INTO users VALUES ('bought', 'pro', false), ('never', 'pro', false)`)
	tablesPendingMigrationsTouch(db)
	db.Exec(`INSERT INTO pro_purchases VALUES ('bought')`)
	if _, err := Baseline(db, all, "026"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}

	res, err := Run(db, all, Options{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Applied) == 0 || res.Applied[0] != "027_add_pro_via_purchase" {
		t.Fatalf("applied %v, want 027_add_pro_via_purchase first", res.Applied)
	}
	var bought, never bool
	db.Raw("SELECT pro_via_purchase FROM users WHERE privy_user_id = 'bought'").Scan(&bought)
	db.Raw("SELECT pro_via_purchase FROM users WHERE privy_user_id = 'never'").Scan(&never)
	if !bought {
		t.Error("027 did not flag the user who has a pro_purchases row")
	}
	if never {
		t.Error("027 flagged a user with no purchase")
	}
}

// tablesPendingMigrationsTouch gives a scratch database the tables every real
// box has and some pending migration needs.
//
// These fixtures model a BOX, and a box with a users table has had a leagues
// table since migration 003. They stubbed only what the newest migration read,
// which held while that was 027 and 027 touches users alone. 028 alters leagues,
// so the stub was a fixture gap rather than a migration that assumes too much:
// on a genuinely empty database dbmigrate baselines and runs no numbered file at
// all, so there is no real state in which 028 meets a missing leagues table.
//
// Only the columns the shipped migrations read outside their own guards.
func tablesPendingMigrationsTouch(db *gorm.DB) {
	db.Exec(`CREATE TABLE leagues (
		id uuid PRIMARY KEY, name text, league_type text,
		sponsor_amount_usdt integer NOT NULL DEFAULT 0,
		enrollment_start timestamptz)`)
	db.Exec(`CREATE TABLE pending_leagues (name text, league_type text)`)
	// 030 indexes it. A box with a users table has had coin_snapshots since
	// the scheduler's first tick, for the same reason the leagues stub above
	// was a fixture gap rather than a migration assuming too much.
	db.Exec(`CREATE TABLE coin_snapshots (
		coin_id text NOT NULL, coin_value double precision, time timestamptz NOT NULL)`)
	// 031 reads every wallet a box has observed; main's models carry these
	// columns, so AutoMigrate has created them on any box that reaches 031.
	db.Exec(`ALTER TABLE users
		ADD COLUMN IF NOT EXISTS privy_user_id text,
		ADD COLUMN IF NOT EXISTS wallet_address text,
		ADD COLUMN IF NOT EXISTS created_at timestamptz`)
	// 058 references users(privy_user_id). It is the primary key on every
	// real box, so the stub needs a unique key on it too.
	db.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS users_privy_user_id_stub ON users (privy_user_id)`)
	db.Exec(`CREATE TABLE league_participants (
		league_id uuid NOT NULL, user_id text NOT NULL,
		wallet_address text NOT NULL, joined_at timestamptz NOT NULL)`)
	db.Exec(`CREATE TABLE pending_league_participants (
		league_id uuid NOT NULL, user_id text NOT NULL,
		wallet_address text NOT NULL, created_at timestamptz NOT NULL)`)
	db.Exec(`CREATE TABLE league_rewards (
		user_id text NOT NULL, wallet_address text NOT NULL, created_at timestamptz NOT NULL)`)
	// 038 and 041 add a column to each; main's models create them.
	db.Exec(`CREATE TABLE IF NOT EXISTS referral_claims (id bigint)`)
	db.Exec(`CREATE TABLE IF NOT EXISTS pending_pro_purchases (user_id text)`)
	db.Exec(`CREATE TABLE IF NOT EXISTS pro_purchases (user_id text)`)
}

func TestBaseline_RefusesAPrefixNoMigrationHas(t *testing.T) {
	db := scratch(t)
	_, err := Baseline(db, loadProbe(t), "999")
	if err == nil {
		t.Fatal("Baseline accepted a prefix no migration carries")
	}
	if !strings.Contains(err.Error(), "001") {
		t.Errorf("the error does not list the known prefixes: %v", err)
	}
}

// The only path that writes the ledger with no human in the loop. A database
// holding application tables under any name must not reach it.
func TestRun_ADatabaseWithAnyApplicationTableIsNotFresh(t *testing.T) {
	db := scratch(t)
	// Deliberately not `users`: the earlier version named one sentinel table and
	// treated everything else as an empty database.
	if err := db.Exec("CREATE TABLE leagues (id int)").Error; err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := Run(db, loadProbe(t), Options{}); err == nil {
		t.Fatal("a database with an application table was baselined unattended")
	}
}

// The ledger itself must not make a fresh database look adopted: EnsureLedger
// creates it before the check runs.
func TestRun_TheLedgerAloneStillCountsAsFresh(t *testing.T) {
	db := scratch(t)
	if err := EnsureLedger(db); err != nil {
		t.Fatalf("EnsureLedger: %v", err)
	}
	res, err := Run(db, loadProbe(t), Options{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Baselined) == 0 {
		t.Error("a database holding only the ledger was not treated as fresh")
	}
}

// 025 is the other multi-statement file with work left to do: CREATE TABLE then
// CREATE INDEX. It needs no pre-existing tables, so drive the real thing. Only
// 025 is handed to Run — 026 and 027 read columns AutoMigrate owns, and this
// test is about whether a whole file reaches the server.
func TestRun_AppliesTheRealMigration025(t *testing.T) {
	db := scratch(t)
	all, err := Load(shippedForTest(t))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	db.Exec("CREATE TABLE users (id int)")
	if _, err := Baseline(db, all, "024"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}

	var only []Migration
	for _, m := range all {
		if m.Version == "025_add_admin_audit_log" {
			only = append(only, m)
		}
	}
	if len(only) != 1 {
		t.Fatalf("found %d copies of 025", len(only))
	}
	if only[0].Class != ClassSafe {
		t.Fatalf("025 is %q; this test asserts the unattended path", only[0].Class)
	}

	// A safe file applies on an ordinary deploy.
	res, err := Run(db, only, Options{})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Applied) != 1 {
		t.Fatalf("applied %v, want 025_add_admin_audit_log", res.Applied)
	}
	var tbl, idx int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'admin_audit_log'").Scan(&tbl)
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = 'idx_admin_audit_log_created_at'").Scan(&idx)
	if tbl != 1 || idx != 1 {
		t.Errorf("table=%d index=%d; both statements of 025 must have run", tbl, idx)
	}
}

// A destructive migration applies on an ordinary deploy. The class is a label a
// reviewer reads and a deploy log names, not a gate — the approval happened when
// the migration was reviewed and merged, and the thing that keeps a file from
// running is the ledger, or Baseline for a database adopting one.
func TestRun_ADestructiveMigrationAppliesAndIsReported(t *testing.T) {
	db := scratch(t)
	all := loadProbe(t)
	if _, err := Baseline(db, all, "001"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}
	db.Exec("CREATE TABLE marker (n int)")
	db.Exec("INSERT INTO marker VALUES (1)")

	var lines []string
	res, err := Run(db, all, Options{Logf: func(f string, a ...any) {
		lines = append(lines, fmt.Sprintf(f, a...))
	}})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if len(res.Applied) != 1 || res.Applied[0] != "002_rewrite_rows" {
		t.Fatalf("applied %v, want 002_rewrite_rows", res.Applied)
	}
	var n int
	db.Raw("SELECT n FROM marker").Scan(&n)
	if n != 99 {
		t.Errorf("marker = %d, want 99: the destructive migration did not run", n)
	}
	var named bool
	for _, l := range lines {
		if strings.Contains(l, "002_rewrite_rows") && strings.Contains(l, "destructive") {
			named = true
		}
	}
	if !named {
		t.Errorf("the deploy log does not name what it did to the data: %v", lines)
	}
}

// The hazard this file's retirement closes. The test box's ledger stops at 024,
// so Run does NOT take the adopted-database branch: 025, 026 and 027 are simply
// pending and apply on the first deploy of a new image. `--baseline` ships in
// that same image and lf-deploy runs migrate inside the same `compose up`, so
// there is no moment at which an operator could record a skip first. If 026
// still carried its UPDATE, that deploy would stamp every NULL onboarded_at —
// 44 of 49 users on test when this was measured.
func TestRun_ATestBoxShapedLedgerDoesNotTouchOnboardedAt(t *testing.T) {
	db := scratch(t)
	all, err := Load(shippedForTest(t))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	db.Exec(`CREATE TABLE users (
		privy_user_id text PRIMARY KEY, claimed_badge text,
		pro_via_purchase boolean, onboarded_at timestamptz, created_at timestamptz)`)
	db.Exec(`CREATE TABLE pro_purchases (user_id text)`)
	if err := db.Exec(`CREATE TABLE referral_credits (amount_usdt bigint NOT NULL)`).Error; err != nil {
		t.Fatal(err)
	}
	db.Exec(`INSERT INTO users VALUES ('never_onboarded', null, false, null, now())`)
	tablesPendingMigrationsTouch(db)
	// Exactly the test box: recorded through 024, nothing after it.
	if _, err := Baseline(db, all, "024"); err != nil {
		t.Fatalf("Baseline: %v", err)
	}

	if _, err := Run(db, all, Options{}); err != nil {
		t.Fatalf("Run: %v", err)
	}

	// A count, not a scan into *time.Time: gorm does not round-trip NULL into a
	// pointer, so that reads back as the zero time and the assertion lies.
	var stamped int64
	db.Raw("SELECT count(*) FROM users WHERE onboarded_at IS NOT NULL").Scan(&stamped)
	if stamped != 0 {
		t.Fatalf("a deploy stamped onboarded_at on %d user(s) who have never seen the carousel", stamped)
	}
	// Every pending file applied, 025 to 027 among them. A COUNT would name a
	// moment in time and fail on the next migration anybody adds; what this
	// test is about is that the three the test box was missing all ran.
	var applied []string
	db.Raw("SELECT version FROM schema_migrations WHERE version >= '025' ORDER BY version").Scan(&applied)
	for _, want := range []string{"025_add_admin_audit_log", "026_backfill_onboarded_at", "027_add_pro_via_purchase", "029_add_referral_gross_fee"} {
		if !slices.Contains(applied, want) {
			t.Errorf("ledger recorded %v, missing %s", applied, want)
		}
	}
}

func TestRun_Migration029PreservesCreditsAndIsIdempotent(t *testing.T) {
	db := scratch(t)
	all, err := Load(shippedForTest(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Exec(`CREATE TABLE users (id int);
 CREATE TABLE referral_credits (amount_usdt bigint NOT NULL);
 INSERT INTO referral_credits VALUES (27550000);`).Error; err != nil {
		t.Fatal(err)
	}
	tablesPendingMigrationsTouch(db)
	// A baseline at 028 records the table 028 creates.
	db.Exec(`CREATE TABLE scheduled_jobs (id bigint)`)
	if _, err := Baseline(db, all, "028"); err != nil {
		t.Fatal(err)
	}
	result, err := Run(db, all, Options{})
	if err != nil {
		t.Fatal(err)
	}
	// First applied, not the only one: a count names a moment in time and fails
	// on the next migration anybody adds. What this test is about is 029.
	if len(result.Applied) == 0 || result.Applied[0] != "029_add_referral_gross_fee" {
		t.Fatalf("applied %v, want 029_add_referral_gross_fee first", result.Applied)
	}
	var row struct {
		AmountUSDT int64  `gorm:"column:amount_usdt"`
		GrossFee   *int64 `gorm:"column:gross_fee"`
	}
	if err := db.Table("referral_credits").Take(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.AmountUSDT != 27550000 || row.GrossFee != nil {
		t.Fatalf("credit changed: %+v", row)
	}
	result, err = Run(db, all, Options{})
	if err != nil || len(result.Applied) != 0 {
		t.Fatalf("replay: applied=%v err=%v", result.Applied, err)
	}
}
