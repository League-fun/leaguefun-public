package schedule

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	dbfiles "github.com/League-fun/leaguefun/apps/api/db"
	"github.com/League-fun/leaguefun/apps/api/pkg/dbmigrate"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// What a real deploy does to a real box, end to end: 028 derives the jobs from
// the leagues that already exist, then the post-migrate hook seeds the ones an
// operator starts from. The two must compose rather than fight.
//
// The failure this guards is silent and total. `cmd/migrate/post_migrate.sql`
// runs on EVERY migrate and holds fixed anchors, counters and cadences. If its
// INSERTs were not `ON CONFLICT (display_name) DO NOTHING`, every deploy would
// reset the calendar of every live job to the seed's values — moving enrollment
// windows under players and restarting "#N" at 1 beside a league numbered 96.

// ledgerUpTo records every shipped migration except the ones named, so the
// runner sees a box that is current through 027 with 028 still pending. That is
// the state of the boxes this change deploys to.
func ledgerUpTo(t *testing.T, db *gorm.DB, except string) {
	t.Helper()
	all, err := dbmigrate.Load(dbfiles.Migrations)
	if err != nil {
		t.Fatalf("load migrations: %v", err)
	}
	if err := dbmigrate.EnsureLedger(db); err != nil {
		t.Fatalf("ensure ledger: %v", err)
	}
	for _, m := range all {
		if strings.HasPrefix(m.Version, except) {
			continue
		}
		if err := db.Exec(
			"INSERT INTO schema_migrations (version) VALUES (?) ON CONFLICT DO NOTHING",
			m.Version).Error; err != nil {
			t.Fatalf("record %s: %v", m.Version, err)
		}
	}
}

func runCmdMigrate(t *testing.T, dsn string) {
	t.Helper()
	// The seeds name the Base deployment, which only config.yaml names: here the
	// reviewed local-evm Gateway.
	config := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(config, []byte("contract:\n  gateway_contract_address: \"0xa51c1fc2f0d1a1b8494ed1fe312d7c3a78ed91c0\"\n  gateway_chain_id: \"31337\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "run", "../../cmd/migrate", "--dsn", dsn)
	cmd.Env = append(os.Environ(), "APP_CONFIG_PATH="+config)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("cmd/migrate: %v\n%s", err, out)
	}
}

// The ordering the seed was never exercised in: 028 recorded as applied without
// having run.
//
// That is not hypothetical. 028 has two RAISE EXCEPTION paths — a box with
// fewer than two waves of history, and one with no league carrying two rounds —
// and `migrate --baseline` is this repository's own tool for a migration that
// cannot run. Take that path and the seed is the only thing that inserts a job.
//
// A literal `next_index = 1` was correct in every tested ordering and wrong in
// this one: the counter would restart at 1 on a box holding #95, the engine
// would burn a number per tick against ExistsByName, and for every N where only
// the legacy '26 name exists it would mint a real duplicate on chain. That is
// issue #217 again, through the door its own fix opened.
func TestDeploy_TheSeedReadsTheCounterOutOfTheDataToo(t *testing.T) {
	db, dsn := censusScratch(t, true)
	// Every migration recorded, 028 included, so it is skipped rather than run.
	ledgerUpTo(t, db, "none_")

	runCmdMigrate(t, dsn)

	// The census's own maxima, read the way SeedNextIndex reads them.
	for _, name := range []string{"Degen Summer", "Moonshot League", "Send It Season", "Free Money"} {
		want, err := maxIndexInCensus(db, name)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		job := jobByName(t, db, name)
		if job.CreatedBy != "seed" {
			t.Fatalf("%s did not come from the seed; this test asserts the seed's own path", name)
		}
		if job.NextIndex != want+1 {
			t.Errorf("%s seeded next_index = %d, want %d — a league numbered #%d already exists",
				name, job.NextIndex, want+1, want)
		}
	}

	// Flash League has no history at all, so 1 is the right answer for it.
	if got := jobByName(t, db, "Flash League").NextIndex; got != 1 {
		t.Errorf("Flash League seeded next_index = %d, want 1 — it has no rows", got)
	}
}

// maxIndexInCensus is the largest "#N" across both name prefixes, which is what
// SeedNextIndex and 028 both read.
func maxIndexInCensus(db *gorm.DB, displayName string) (int, error) {
	var max int
	err := db.Raw(`
		SELECT coalesce(max(CAST(substring(n.name FROM '#([0-9]+)$') AS integer)), 0)
		  FROM (SELECT name FROM leagues         WHERE league_type = 'scheduled'
		        UNION ALL
		        SELECT name FROM pending_leagues WHERE league_type = 'scheduled') n
		 WHERE n.name LIKE ? OR n.name LIKE ?`,
		displayName+" - #%", displayName+" '26 - #%").Scan(&max).Error
	return max, err
}

func TestDeploy_TheSeedNeverOverwritesWhatTheDataDerived(t *testing.T) {
	db, dsn := censusScratch(t, true)
	ledgerUpTo(t, db, "028_")

	var wavesBefore, leaguesBefore int64
	db.Raw(`SELECT count(DISTINCT wave_id) FROM leagues WHERE wave_id IS NOT NULL`).Scan(&wavesBefore)
	db.Model(&models.League{}).Where("league_type = 'scheduled'").Count(&leaguesBefore)

	runCmdMigrate(t, dsn)

	// 1. The census names keep the calendar 028 read out of their own rows.
	//    date_trunc('day', now()) is the seed's anchor; a derived one never is.
	for _, name := range []string{"Degen Summer", "Moonshot League", "Send It Season", "Free Money"} {
		job := jobByName(t, db, name)
		if job.AnchorAt == nil {
			t.Fatalf("%s has no anchor", name)
		}
		if job.CreatedBy == "seed" {
			t.Errorf("%s came from the seed; the derivation should have inserted it first", name)
		}
		if job.NextIndex <= 1 {
			t.Errorf("%s next_index = %d — the seed's 1 overwrote the derived counter",
				name, job.NextIndex)
		}
		if job.AnchorAt.Hour() == 0 && job.AnchorAt.Minute() == 0 && job.AnchorAt.Second() == 0 {
			t.Errorf("%s anchors at midnight, which is the seed's date_trunc, not the data's", name)
		}
	}

	// 2. A name with no history still arrives, so an operator has the row.
	flash := jobByName(t, db, "Flash League")
	if flash.Enabled {
		t.Error("Flash League arrived enabled; nothing implements it yet")
	}
	if flash.WaveKey == "default" {
		t.Error("Flash League shares the 108-hour jobs' wave key; its own period would " +
			"collide on bucket numbers and group leagues that share no wave")
	}
	// It is the one seeded CRON schedule, which is what the register says cron
	// exists for (docs/DECISIONS.md 2026-09-09 #3). Seeded as an interval, no
	// database would hold a cron job and the dialect would be exercised only by
	// unit tests.
	if flash.Kind != models.KindCron {
		t.Errorf("Flash League is kind %q; the short format is why cron exists", flash.Kind)
	}
	if flash.CronExpr == nil {
		t.Fatal("a cron job with no expression")
	}
	if _, err := ValidateCron(*flash.CronExpr, "UTC"); err != nil {
		t.Errorf("the seeded expression %q does not parse: %v", *flash.CronExpr, err)
	}
	// The CHECK refuses a cron job that also carries interval columns, so this
	// is belt and braces — but a seed that set them would fail the deploy, not
	// a test, and that is the wrong place to find out.
	if flash.AnchorAt != nil || flash.IntervalNs != nil {
		t.Error("the cron seed carries interval columns")
	}

	// 3. The sponsored one is present and dormant, however it got here.
	if free := jobByName(t, db, "Free Money"); free.Enabled {
		t.Error("Free Money arrived enabled; it draws a treasury seed every wave")
	}

	// 4. The streak is untouched. 028 reads wave_id and never writes it, so the
	//    grouping every existing streak was computed from has to survive.
	var wavesAfter, leaguesAfter int64
	db.Raw(`SELECT count(DISTINCT wave_id) FROM leagues WHERE wave_id IS NOT NULL`).Scan(&wavesAfter)
	db.Model(&models.League{}).Where("league_type = 'scheduled'").Count(&leaguesAfter)
	if wavesAfter != wavesBefore {
		t.Errorf("waves went from %d to %d; the migration regrouped history", wavesBefore, wavesAfter)
	}
	if leaguesAfter != leaguesBefore {
		t.Errorf("scheduled leagues went from %d to %d", leaguesBefore, leaguesAfter)
	}

	// 5. History is inside the guard: every fire the backfill wrote is minted,
	//    so a replay finds a row and stops.
	var unguarded int64
	db.Raw(`SELECT count(*) FROM leagues l
	         WHERE l.league_type = 'scheduled' AND l.schedule_job_id IS NOT NULL
	           AND NOT EXISTS (SELECT 1 FROM scheduled_job_fires f
	                            WHERE f.job_id = l.schedule_job_id
	                              AND f.fire_at = l.scheduled_fire_at)`).Scan(&unguarded)
	if unguarded != 0 {
		t.Errorf("%d stamped leagues have no fire row", unguarded)
	}
}

// A deploy runs cmd/migrate every time. The second pass must change nothing —
// not the ledger, not the jobs, and above all not a live job's calendar.
func TestDeploy_ASecondMigrateChangesNothing(t *testing.T) {
	db, dsn := censusScratch(t, true)
	ledgerUpTo(t, db, "028_")
	runCmdMigrate(t, dsn)

	before := jobByName(t, db, "Degen Summer")
	jobs, fires := countJobs(t, db), countFires(t, db)

	runCmdMigrate(t, dsn)

	after := jobByName(t, db, "Degen Summer")
	if !after.AnchorAt.Equal(*before.AnchorAt) {
		t.Errorf("anchor moved from %s to %s on a re-run", before.AnchorAt, after.AnchorAt)
	}
	if after.NextIndex != before.NextIndex {
		t.Errorf("next_index moved from %d to %d on a re-run", before.NextIndex, after.NextIndex)
	}
	if j, f := countJobs(t, db), countFires(t, db); j != jobs || f != fires {
		t.Errorf("a second migrate moved (jobs, fires) from (%d, %d) to (%d, %d)", jobs, fires, j, f)
	}
}

// The state a production box reaches after this deploy, which is the parity the
// owner asked for: the three paid slots run, Free Money and Flash League do not.
//
// The migration writes it. There is no boot-time reconcile to run first, and
// that is the point (owner, 2026-09-11): a function that rewrote `enabled` on
// every scheduler start was a second writer fighting the operator — it silently
// paused a schedule enabled in the panel, and a whole column existed to defend
// against it.
//
// The test box runs a fourth league, Free Money. An operator turns that on in
// the panel, once, and nothing undoes it.
func TestDeploy_ProductionBootLeavesTheThreePaidSlotsRunning(t *testing.T) {
	db, dsn := censusScratch(t, true)
	ledgerUpTo(t, db, "028_")
	runCmdMigrate(t, dsn)

	want := map[string]bool{
		"Degen Summer":    true,
		"Moonshot League": true,
		"Send It Season":  true,
		"Free Money":      false,
		"Flash League":    false,
	}
	state := map[bool]string{true: "running", false: "paused"}
	for name, running := range want {
		job := jobByName(t, db, name)
		if job.Enabled != running {
			t.Errorf("%s is %s, want %s", name, state[job.Enabled], state[running])
		}
	}

	// And a name the configuration never carried stays paused rather than
	// coming up because it happens to have history.
	if lagged := jobByName(t, db, "Telegram Smoke Test"); lagged.Enabled {
		t.Error("Telegram Smoke Test is running; only the configured leagues start enabled")
	}
}

// A fresh database holds no league, so the seed is the whole calendar. Its
// first fire must be the anchor: a cursor on the anchor opens nothing for one
// whole 108-hour period.
func TestDeploy_AFreshDatabaseFiresEachSeededScheduleAtItsAnchor(t *testing.T) {
	src := os.Getenv("TEST_SCHEDULE_DSN")
	if src == "" {
		t.Skip("TEST_SCHEDULE_DSN not set")
	}
	name := "sched_fresh_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	admin, err := gorm.Open(postgres.Open(src), &gorm.Config{})
	if err != nil {
		t.Fatalf("open source: %v", err)
	}
	if err := admin.Exec("CREATE DATABASE " + name).Error; err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	t.Cleanup(func() {
		admin.Exec("DROP DATABASE IF EXISTS " + name + " WITH (FORCE)")
		if sqlDB, _ := admin.DB(); sqlDB != nil {
			_ = sqlDB.Close()
		}
	})
	dst := replaceDBName(src, name)

	runCmdMigrate(t, dst)

	db, err := gorm.Open(postgres.Open(dst), &gorm.Config{})
	if err != nil {
		t.Fatalf("open fresh: %v", err)
	}
	for _, display := range []string{"Degen Summer", "Moonshot League", "Send It Season", "Free Money"} {
		job := jobByName(t, db, display)
		if job.CreatedBy != "seed" || job.LastFireAt == nil {
			t.Fatalf("%s did not come from the seed with a cursor", display)
		}
		first, ok, err := NextFire(job, *job.LastFireAt)
		if err != nil || !ok {
			t.Fatalf("%s: NextFire = %v, %v", display, ok, err)
		}
		if !first.Equal(*job.AnchorAt) {
			t.Errorf("%s first fires at %s, want its anchor %s", display, first, job.AnchorAt)
		}
	}
}
