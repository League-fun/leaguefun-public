package schedule

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	dbfiles "github.com/League-fun/leaguefun/apps/api/db"
	"github.com/League-fun/leaguefun/apps/api/pkg/dbmigrate"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// The migration is global: it derives a job for every scheduled league in the
// database and stamps all of them. That cannot run against the database the
// other integration suites share, so these tests get one of their own.
//
// The scratch database is built by cloning the migrated schema, then dropping
// the objects this migration is supposed to create. What the tests then execute
// is the shipped file, byte for byte, with its own BEGIN and COMMIT — which is
// the only way TestMigration_IsAtomic can mean anything.
func migrationDB(t *testing.T) (*gorm.DB, string) {
	t.Helper()
	return censusScratch(t, true)
}

// censusScratch builds a scratch database holding the census.
//
// rollBack chooses which of the two real orders it reproduces. Both happen:
//
//   - true  — the deploy. cmd/migrate applies the numbered files BEFORE
//     AutoMigrate, so 028 arrives at a schema that does not yet hold what it
//     creates. The rollback below is what reproduces that.
//   - false — a schema AutoMigrate has already built from the models: a box
//     that adopted the ledger after the fact, or a developer who ran migrate
//     twice. 028 has to do its work second, over objects it did not create.
func censusScratch(t *testing.T, rollBack bool) (*gorm.DB, string) {
	t.Helper()
	src := os.Getenv("TEST_SCHEDULE_DSN")
	if src == "" {
		t.Skip("TEST_SCHEDULE_DSN not set")
	}
	if _, err := exec.LookPath("pg_dump"); err != nil {
		t.Skip("pg_dump not on PATH; run this in the tools container")
	}

	name := "sched_mig_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	admin, err := gorm.Open(postgres.Open(src), &gorm.Config{})
	if err != nil {
		t.Fatalf("open source: %v", err)
	}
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

	dst := replaceDBName(src, name)
	dump := exec.Command("bash", "-c",
		fmt.Sprintf("set -o pipefail; pg_dump --schema-only --no-owner --no-privileges %q | psql -q %q", src, dst))
	if out, err := dump.CombinedOutput(); err != nil {
		t.Fatalf("clone schema: %v\n%s", err, out)
	}

	db, err := gorm.Open(postgres.Open(dst), &gorm.Config{})
	if err != nil {
		t.Fatalf("open scratch: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("open scratch pool: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	// Roll the schema back to the state apply-migrations.sh leaves.
	rollback := []string{
		"DROP TABLE IF EXISTS scheduled_job_fires",
		"DROP TABLE IF EXISTS scheduled_jobs",
		"ALTER TABLE leagues DROP COLUMN IF EXISTS schedule_job_id",
		"ALTER TABLE leagues DROP COLUMN IF EXISTS scheduled_fire_at",
		"ALTER TABLE leagues DROP COLUMN IF EXISTS hidden",
		"ALTER TABLE pending_leagues DROP COLUMN IF EXISTS schedule_job_id",
		"ALTER TABLE pending_leagues DROP COLUMN IF EXISTS scheduled_fire_at",
		"ALTER TABLE pending_leagues DROP COLUMN IF EXISTS hidden",
	}
	// The census stands for leagues older than their deployment column, which
	// cmd/migrate names only after the seeds; the schema-only clone has no
	// deployment row to name.
	if err := db.Exec("ALTER TABLE leagues ALTER COLUMN deployment_id DROP NOT NULL").Error; err != nil {
		t.Fatalf("relax leagues.deployment_id: %v", err)
	}
	if rollBack {
		for _, stmt := range rollback {
			if err := db.Exec(stmt).Error; err != nil {
				t.Fatalf("%s: %v", stmt, err)
			}
		}
	} else {
		// 028 predates scheduled_jobs.deployment_id and writes none, so the
		// schema it runs against holds the column nullable. cmd/migrate names
		// the deployment before AutoMigrate requires it.
		if err := db.Exec("ALTER TABLE scheduled_jobs ALTER COLUMN deployment_id DROP NOT NULL").Error; err != nil {
			t.Fatalf("relax scheduled_jobs.deployment_id: %v", err)
		}
	}

	sql, err := os.ReadFile("testdata/census.sql")
	if err != nil {
		t.Fatalf("read census: %v", err)
	}
	seeded := strings.ReplaceAll(string(sql), "{{SUFFIX}}", "")
	seeded = strings.ReplaceAll(seeded, "{{CIDBASE}}", "0")
	seeded = strings.ReplaceAll(seeded, "{{DEPLOYMENT}}", "NULL")
	if err := db.Exec(seeded).Error; err != nil {
		t.Fatalf("load census: %v", err)
	}
	return db, dst
}

// replaceDBName points a DSN at another database on the same server.
//
// Both libpq forms are handled, because both are in use: dev/ci-local.sh passes
// the keyword form that config.Database.DSN() builds, and a developer usually
// exports the URL form. Reading only the URL form left the keyword one naming a
// bare database and psql fell back to the local unix socket, which fails with
// "is the server running locally" and names nothing about the DSN.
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

// migrationSQL returns 028 as the BINARY ships it, not as the file reads.
//
// Going through dbmigrate.Load is what makes these tests fail when the class
// header is missing or the file stops being embedded, instead of passing on a
// copy no deploy would ever run.
func migrationSQL(t *testing.T) string {
	t.Helper()
	all, err := dbmigrate.Load(dbfiles.Migrations)
	if err != nil {
		t.Fatalf("load the embedded migrations: %v", err)
	}
	for _, m := range all {
		if strings.HasPrefix(m.Version, "028_") {
			return m.SQL
		}
	}
	t.Fatal("028 is not among the embedded migrations")
	return ""
}

// runMigration applies 028 the way a deploy does: one transaction around the
// whole file, opened by the caller rather than by the file. pkg/dbmigrate.Run
// commits the ledger row inside that same transaction.
func runMigration(t *testing.T, db *gorm.DB) {
	t.Helper()
	if err := db.Transaction(func(tx *gorm.DB) error {
		return tx.Exec(migrationSQL(t)).Error
	}); err != nil {
		t.Fatalf("run migration: %v", err)
	}
}

// errInjected aborts the transaction after 028 has run every statement.
var errInjected = errors.New("injected: fail after the migration, before commit")

// runMigrationWithInjectedFailure runs the whole file and then fails the
// transaction it runs in. Postgres gives transactional DDL, so nothing the file
// did may survive — and because pkg/dbmigrate writes the ledger row inside this
// same transaction, a rollback here also un-records the migration.
func runMigrationWithInjectedFailure(t *testing.T, db *gorm.DB) error {
	t.Helper()
	sql := migrationSQL(t)
	return db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec(sql).Error; err != nil {
			return err
		}
		return errInjected
	})
}

func jobByName(t *testing.T, db *gorm.DB, name string) models.ScheduledJob {
	t.Helper()
	var j models.ScheduledJob
	if err := db.First(&j, "display_name = ?", name).Error; err != nil {
		t.Fatalf("jobByName(%q): %v", name, err)
	}
	return j
}

func migLeagueByName(t *testing.T, db *gorm.DB, name string) models.League {
	t.Helper()
	var l models.League
	if err := db.First(&l, "name = ?", name).Error; err != nil {
		t.Fatalf("leagueByName(%q): %v", name, err)
	}
	return l
}

func fireStatusFor(t *testing.T, db *gorm.DB, jobID uuid.UUID, at time.Time) string {
	t.Helper()
	var f models.ScheduledJobFire
	if err := db.First(&f, "job_id = ? AND fire_at = ?", jobID, at).Error; err != nil {
		t.Fatalf("fireStatusFor: %v", err)
	}
	return f.Status
}

func countJobs(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	db.Model(&models.ScheduledJob{}).Count(&n)
	return n
}

func countFires(t *testing.T, db *gorm.DB) int64 {
	t.Helper()
	var n int64
	db.Model(&models.ScheduledJobFire{}).Count(&n)
	return n
}

func tableExists(t *testing.T, db *gorm.DB, name string) bool {
	t.Helper()
	var n int64
	db.Raw("SELECT count(*) FROM pg_class WHERE relname = ? AND relkind = 'r'", name).Scan(&n)
	return n > 0
}
