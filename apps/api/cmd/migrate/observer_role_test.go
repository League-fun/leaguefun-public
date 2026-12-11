package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// The observer role reads production for health checks. A new table is
// classified when it lands: readable or secret. An unclassified table is
// invisible to the observer, which is safe but silently blinds the checks.
var (
	observerGrantLine  = regexp.MustCompile(`(?m)^GRANT SELECT ON (.+) TO lf_observer;$`)
	observerRevokeLine = regexp.MustCompile(`(?m)^REVOKE ALL ON (.+) FROM lf_observer;$`)
)

func observerTableList(t *testing.T, pattern *regexp.Regexp) []string {
	t.Helper()
	matches := pattern.FindAllStringSubmatch(postMigrateSQL, -1)
	if len(matches) != 1 {
		t.Fatalf("post_migrate.sql has %d lines matching %s, want 1", len(matches), pattern)
	}
	var tables []string
	for _, name := range strings.Split(matches[0][1], ",") {
		tables = append(tables, strings.TrimSpace(name))
	}
	return tables
}

func snapshotTables(t *testing.T) []string {
	t.Helper()
	_, sourceFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve test source path")
	}
	golden, err := os.ReadFile(filepath.Join(filepath.Dir(sourceFile), "..", "..", "db", "schema.snapshot.txt"))
	if err != nil {
		t.Fatalf("read schema snapshot golden: %v", err)
	}
	seen := map[string]bool{}
	inColumns := false
	for _, line := range strings.Split(string(golden), "\n") {
		if strings.HasPrefix(line, "=====") {
			inColumns = strings.Contains(line, "columns")
			continue
		}
		if table, _, found := strings.Cut(line, "."); inColumns && found {
			seen[table] = true
		}
	}
	tables := make([]string, 0, len(seen))
	for table := range seen {
		tables = append(tables, table)
	}
	slices.Sort(tables)
	return tables
}

func TestObserverGrantsClassifyEveryTable(t *testing.T) {
	readable := observerTableList(t, observerGrantLine)
	secret := observerTableList(t, observerRevokeLine)
	classified := map[string]string{}
	for _, table := range readable {
		classified[table] = "readable"
	}
	for _, table := range secret {
		if classified[table] != "" {
			t.Errorf("table %s is both readable and secret for lf_observer", table)
		}
		classified[table] = "secret"
	}
	tables := snapshotTables(t)
	if len(tables) == 0 {
		t.Fatal("schema snapshot lists no tables")
	}
	for _, table := range tables {
		if classified[table] == "" {
			t.Errorf("table %s is not classified for lf_observer: add it to the GRANT or the REVOKE line in post_migrate.sql", table)
		}
	}
	for table := range classified {
		if !slices.Contains(tables, table) {
			t.Errorf("post_migrate.sql classifies %s for lf_observer, but the schema has no such table", table)
		}
	}
}

// TestObserverRoleIsReadOnly proves the guard is privileges, not the
// session default: the observer turns read-only off and still cannot write.
func TestObserverRoleIsReadOnly(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	if err := postMigrate(database); err != nil {
		t.Fatalf("second post-migrate: %v", err)
	}

	assertObserverRepairsDrift(t, database)
	assertObserverCatalogPrivileges(t, database, observerTableList(t, observerGrantLine))

	observer := observerConnection(t, database)
	asObserver := func(t *testing.T, statement string) error {
		t.Helper()
		return observer.Transaction(func(tx *gorm.DB) error {
			if err := tx.Exec("SET LOCAL transaction_read_only = off").Error; err != nil {
				t.Fatalf("turn read-only off: %v", err)
			}
			return tx.Exec(statement).Error
		})
	}

	var readOnly string
	if err := observer.Raw("SHOW default_transaction_read_only").Scan(&readOnly).Error; err != nil {
		t.Fatalf("read the observer session default: %v", err)
	}
	if readOnly != "on" {
		t.Errorf("lf_observer default_transaction_read_only = %q, want on", readOnly)
	}

	for _, statement := range []string{
		"SELECT count(*) FROM leagues",
		"SELECT count(*) FROM users",
		"SELECT count(*) FROM contract_events",
		"SELECT count(*) FROM kpi_days",
	} {
		if err := asObserver(t, statement); err != nil {
			t.Errorf("lf_observer cannot run %q: %v", statement, err)
		}
	}
	for _, statement := range []string{
		"SELECT password_hash FROM admin_users",
		"SELECT token_hash FROM admin_sessions",
		"SELECT p256dh FROM push_subscriptions",
		"INSERT INTO scheduler_heartbeat (ticker_name) VALUES ('observer')",
		"UPDATE users SET xp = 0",
		// A queued request makes the reporter recompute days.
		"INSERT INTO kpi_recompute_requests (from_day, to_day, requested_by) VALUES (current_date, current_date, 'observer')",
		"DELETE FROM leagues",
		"TRUNCATE coin_snapshots",
		"CREATE TABLE observer_scratch (id int)",
		"SELECT lo_from_bytea(0, 'observer')",
		"SELECT lo_create(0)",
		"SET ROLE root",
	} {
		if err := asObserver(t, statement); err == nil {
			t.Errorf("lf_observer ran %q; want a permission error", statement)
		}
	}

	var attributes struct {
		Rolsuper      bool
		Rolcreaterole bool
		Rolcreatedb   bool
	}
	if err := database.Raw("SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = 'lf_observer'").Scan(&attributes).Error; err != nil {
		t.Fatalf("read lf_observer attributes: %v", err)
	}
	if attributes.Rolsuper || attributes.Rolcreaterole || attributes.Rolcreatedb {
		t.Errorf("lf_observer attributes = %+v, want none", attributes)
	}
}

// observerConnection logs in as lf_observer, as dev/deploy/lf-observe does.
// SET ROLE from a superuser session would prove less: PostgreSQL checks
// SET ROLE against the login user, so the session could become root again.
func observerConnection(t *testing.T, database *gorm.DB) *gorm.DB {
	t.Helper()
	var name string
	if err := database.Raw("SELECT current_database()").Scan(&name).Error; err != nil {
		t.Fatalf("read scratch database name: %v", err)
	}
	config, err := dsnWithDatabase(os.Getenv("TEST_MIGRATE_DSN"), name)
	if err != nil {
		t.Fatal(err)
	}
	// The signoff database uses password authentication and the boxes use
	// trust. A password set only for this test logs in on both.
	if err := database.Exec("ALTER ROLE lf_observer PASSWORD 'observer-test'").Error; err != nil {
		t.Fatalf("set the test password on lf_observer: %v", err)
	}
	t.Cleanup(func() {
		if err := database.Exec("ALTER ROLE lf_observer PASSWORD NULL").Error; err != nil {
			t.Errorf("clear the test password on lf_observer: %v", err)
		}
	})
	config.User = "lf_observer"
	config.Password = "observer-test"
	pool := stdlib.OpenDB(*config)
	t.Cleanup(func() {
		if err := pool.Close(); err != nil {
			t.Errorf("close lf_observer pool: %v", err)
		}
	})
	observer, err := gorm.Open(postgres.New(postgres.Config{Conn: pool}), &gorm.Config{})
	if err != nil {
		t.Fatal(fmt.Errorf("open lf_observer session: %w", err))
	}
	return observer
}

// assertObserverRepairsDrift gives lf_observer the attributes and settings of
// a role created by hand, then proves that the next migrate restores them.
func assertObserverRepairsDrift(t *testing.T, database *gorm.DB) {
	t.Helper()
	var name string
	if err := database.Raw("SELECT current_database()").Scan(&name).Error; err != nil {
		t.Fatalf("read scratch database name: %v", err)
	}
	for _, statement := range []string{
		"ALTER ROLE lf_observer NOLOGIN INHERIT CREATEDB CONNECTION LIMIT -1 PASSWORD 'drift'",
		"ALTER ROLE lf_observer RESET ALL",
		"ALTER ROLE lf_observer IN DATABASE " + pgx.Identifier{name}.Sanitize() + " SET default_transaction_read_only = off",
	} {
		if err := database.Exec(statement).Error; err != nil {
			t.Fatalf("drift lf_observer with %q: %v", statement, err)
		}
	}
	if err := postMigrate(database); err != nil {
		t.Fatalf("post-migrate after drift: %v", err)
	}

	var role struct {
		Rolcanlogin  bool
		Rolinherit   bool
		Rolcreatedb  bool
		Rolconnlimit int
		HasPassword  bool
	}
	if err := database.Raw("SELECT rolcanlogin, rolinherit, rolcreatedb, rolconnlimit, rolpassword IS NOT NULL AS has_password FROM pg_authid WHERE rolname = 'lf_observer'").Scan(&role).Error; err != nil {
		t.Fatalf("read lf_observer attributes: %v", err)
	}
	if !role.Rolcanlogin || role.Rolinherit || role.Rolcreatedb || role.Rolconnlimit != 3 || role.HasPassword {
		t.Errorf("lf_observer after repair = %+v, want login, noinherit, nocreatedb, limit 3, no password", role)
	}
	var settings []string
	if err := database.Raw("SELECT s.setdatabase::text || ':' || array_to_string(s.setconfig, ',') FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = 'lf_observer'").Scan(&settings).Error; err != nil {
		t.Fatalf("read lf_observer settings: %v", err)
	}
	if want := []string{"0:" + strings.Join(observerRoleSettings, ",")}; !slices.Equal(settings, want) {
		t.Errorf("lf_observer settings after repair = %v, want %v", settings, want)
	}
}

// observerRoleSettings is the role's session defaults, in the order that
// post_migrate.sql sets them.
var observerRoleSettings = []string{"default_transaction_read_only=on", "statement_timeout=15s"}

var (
	observerSettingsArray = regexp.MustCompile(`s\.setconfig <> ARRAY\[([^\]]*)\]`)
	observerSettingSet    = regexp.MustCompile(`ALTER ROLE lf_observer SET (\w+) = '?([^';]+)'?;`)
)

// The drift guard compares the role's settings as text. When it holds other
// values than the ALTER ROLE lines, every migrate run resets a correct role.
func TestObserverSettingsMatchTheDriftGuard(t *testing.T) {
	guard := observerSettingsArray.FindAllStringSubmatch(postMigrateSQL, -1)
	if len(guard) != 1 {
		t.Fatalf("post_migrate.sql has %d lf_observer settings guards, want 1", len(guard))
	}
	var fromGuard []string
	for _, item := range strings.Split(guard[0][1], ",") {
		fromGuard = append(fromGuard, strings.Trim(strings.TrimSpace(item), "'"))
	}
	var fromSet []string
	for _, match := range observerSettingSet.FindAllStringSubmatch(postMigrateSQL, -1) {
		fromSet = append(fromSet, match[1]+"="+match[2])
	}

	for name, got := range map[string][]string{
		"post_migrate.sql drift guard":    fromGuard,
		"post_migrate.sql ALTER ROLE SET": fromSet,
	} {
		if !slices.Equal(got, observerRoleSettings) {
			t.Errorf("%s = %v, want %v", name, got, observerRoleSettings)
		}
	}
}

// assertObserverCatalogPrivileges reads the privileges from the catalog, so a
// grant in a shape that the line regexes miss still fails.
func assertObserverCatalogPrivileges(t *testing.T, database *gorm.DB, readable []string) {
	t.Helper()
	var rows []struct {
		Relname  string
		CanRead  bool
		CanWrite bool
	}
	if err := database.Raw(`SELECT c.relname,
		has_table_privilege('lf_observer', c.oid, 'SELECT') AS can_read,
		has_table_privilege('lf_observer', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS can_write
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`).Scan(&rows).Error; err != nil {
		t.Fatalf("read lf_observer table privileges: %v", err)
	}
	if len(rows) == 0 {
		t.Fatal("the catalog lists no relations in public")
	}
	for _, row := range rows {
		if row.CanWrite {
			t.Errorf("lf_observer has a write privilege on %s", row.Relname)
		}
		if want := slices.Contains(readable, row.Relname); row.CanRead != want {
			t.Errorf("lf_observer SELECT on %s = %v, want %v", row.Relname, row.CanRead, want)
		}
	}
	var memberships int64
	if err := database.Raw("SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'lf_observer'").Scan(&memberships).Error; err != nil {
		t.Fatalf("read lf_observer memberships: %v", err)
	}
	if memberships != 0 {
		t.Errorf("lf_observer is a member of %d roles, want none", memberships)
	}
}
