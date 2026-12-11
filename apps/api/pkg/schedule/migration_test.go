package schedule

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The migration must recover the configuration the old engine ran from, out of
// the data alone. The census carries the test server's own values: 12h
// enrollment, 24h leagues, a 36h period and 12h rounds.
func TestMigration_DerivesTheConfigurationFromTheData(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	job := jobByName(t, db, "Degen Summer")
	if got := time.Duration(job.EnrollmentDurationNs); got != censusEnrollment {
		t.Errorf("enrollment = %s, want %s", got, censusEnrollment)
	}
	if got := time.Duration(job.LeagueDurationNs); got != censusLeague {
		t.Errorf("league = %s, want %s", got, censusLeague)
	}
	if got := time.Duration(job.RoundDurationNs); got != censusRoundDuration {
		t.Errorf("round = %s, want %s", got, censusRoundDuration)
	}
	if job.Kind != models.KindInterval {
		t.Errorf("kind = %q, want interval", job.Kind)
	}
	// Degen Summer is one of production's three live slots, so it arrives
	// running. The migration writes that once; nothing rewrites it at boot.
	if !job.Enabled {
		t.Error("Degen Summer arrived paused; it is one of production's live slots")
	}
	if job.LastFireAt == nil || job.AnchorAt == nil || !job.LastFireAt.Equal(*job.AnchorAt) {
		t.Errorf("cursor = %v, want this job's own anchor %v", job.LastFireAt, job.AnchorAt)
	}
}

// The stagger arrived partway through, so an average or an oldest-first read
// gives a cadence that no longer runs.
func TestMigration_PeriodIsTheMostRecentGap(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	if got := time.Duration(*jobByName(t, db, "Degen Summer").IntervalNs); got != censusPeriod {
		t.Fatalf("period = %s, want the newest wave gap %s", got, censusPeriod)
	}
}

// A name that stops before the newest wave still needs a job, or its history
// resolves to nothing and the unique index cannot guard it. Telegram Smoke Test
// tops out at #92 while the newest wave is #95.
func TestMigration_DerivesAJobForALaggedName(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	if got := jobByName(t, db, "Telegram Smoke Test").NextIndex; got != 93 {
		t.Fatalf("next_index = %d, want 93: a single-prefix read gives 1", got)
	}
}

func TestMigration_SeedsEveryCounterFromBothPrefixes(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	for _, tc := range []struct {
		base string
		want int
	}{
		{"Degen Summer", 96},
		{"Moonshot League", 96},
		{"Send It Season", 96},
		{"Free Money", 95},
		{"Telegram Smoke Test", 93},
	} {
		if got := jobByName(t, db, tc.base).NextIndex; got != tc.want {
			t.Errorf("%s next_index = %d, want %d", tc.base, got, tc.want)
		}
	}
}

// Wave 93 holds the same fire twice, under both name shapes, because it was
// minted twice. leagues_schedule_fire_key is unique, so exactly one row is
// stamped: the original, chosen by the lowest on-chain id. The duplicate stays
// unstamped because it should never have existed.
func TestMigration_StampsOneLeaguePerFireAndWritesItsFireRow(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	legacy := migLeagueByName(t, db, "Degen Summer"+legacySeasonToken+" - #93")
	renamed := migLeagueByName(t, db, "Degen Summer - #93")

	stamped, duplicate := legacy, renamed
	if legacy.ScheduleJobID == nil {
		stamped, duplicate = renamed, legacy
	}
	if stamped.ScheduleJobID == nil {
		t.Fatal("neither #93 row was stamped")
	}
	if duplicate.ScheduleJobID != nil {
		t.Error("both #93 rows were stamped; the unique index would have refused that")
	}
	if stamped.ScheduledFireAt == nil || !stamped.ScheduledFireAt.Equal(stamped.EnrollmentStart) {
		t.Errorf("fire time = %v, want its enrollment_start", stamped.ScheduledFireAt)
	}
	if got := fireStatusFor(t, db, *stamped.ScheduleJobID, stamped.EnrollmentStart); got != models.FireMinted {
		t.Errorf("fire status = %q, want minted", got)
	}
}

// A name that carries no wave number resolves to no job. Nothing produces its
// fire times, so nothing can collide with it.
func TestMigration_LeavesUnresolvableNamesAlone(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	var unstamped int64
	db.Model(&models.League{}).
		Where("name LIKE ? AND schedule_job_id IS NULL", "Scheduled League%").
		Count(&unstamped)
	if unstamped != 46 {
		t.Fatalf("%d date-suffixed rows left unstamped, want 46", unstamped)
	}
}

// Either the whole model exists and history is stamped, or none of it does.
// This is the property the single-release cutover rests on.
func TestMigration_IsAtomic(t *testing.T) {
	db, _ := migrationDB(t)
	if err := runMigrationWithInjectedFailure(t, db); err == nil {
		t.Fatal("the injected failure did not abort the migration")
	}
	if tableExists(t, db, "scheduled_jobs") {
		t.Fatal("scheduled_jobs survived a failed run; the runner's transaction did not roll it back")
	}
	var stamped int64
	db.Model(&models.League{}).Where("schedule_job_id IS NOT NULL").Count(&stamped)
	if stamped != 0 {
		t.Fatalf("%d leagues stayed stamped after a failed run", stamped)
	}
}

func TestMigration_IsIdempotent(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)
	jobs, fires := countJobs(t, db), countFires(t, db)

	runMigration(t, db)
	if j, f := countJobs(t, db), countFires(t, db); j != jobs || f != fires {
		t.Fatalf("re-running changed counts from (%d,%d) to (%d,%d)", jobs, fires, j, f)
	}
}

// Nothing to derive from is not an error: a fresh CI or dev database has no
// scheduled leagues, and creating the structure is the correct result.
func TestMigration_OnAnEmptyDatabaseCreatesTheStructureOnly(t *testing.T) {
	db, _ := migrationDB(t)
	if err := db.Exec("DELETE FROM matches").Error; err != nil {
		t.Fatalf("clear matches: %v", err)
	}
	if err := db.Exec("DELETE FROM leagues").Error; err != nil {
		t.Fatalf("clear leagues: %v", err)
	}

	runMigration(t, db)

	if !tableExists(t, db, "scheduled_jobs") {
		t.Fatal("the structure was not created")
	}
	if n := countJobs(t, db); n != 0 {
		t.Fatalf("derived %d jobs from an empty database", n)
	}
}

// 028 is order-independent, and both orders are real.
//
// cmd/migrate runs the numbered files BEFORE AutoMigrate, so on a box the
// tables in this migration do not exist yet and it creates them. But a box
// that adopted the ledger late, or a developer who ran AutoMigrate first,
// reaches 028 with every table, column, constraint and index already built
// from the models. Every CREATE and ALTER here is IF NOT EXISTS for that
// reason, and this test is what keeps it true. The sibling above covers the
// order a deploy takes.
func TestMigration_BackfillsAfterAutoMigrateHasAlreadyBuiltTheSchema(t *testing.T) {
	db, _ := censusScratch(t, false)

	if !tableExists(t, db, "scheduled_jobs") {
		t.Fatal("the fixture did not reproduce the deploy: scheduled_jobs is absent")
	}
	if countJobs(t, db) != 0 {
		t.Fatal("the fixture already holds jobs; this test would prove nothing")
	}

	runMigration(t, db)

	if got := countJobs(t, db); got == 0 {
		t.Error("028 derived no job over a schema AutoMigrate had already built")
	}
	if got := countFires(t, db); got == 0 {
		t.Error("028 wrote no fire row, so history is unguarded")
	}
	var stamped int64
	db.Model(&models.League{}).Where("schedule_job_id IS NOT NULL").Count(&stamped)
	if stamped == 0 {
		t.Error("028 stamped no league")
	}
}

// And it is still idempotent in that order: the operator may re-run
// apply-migrations.sh, and the second pass must not promote a league the first
// pass declined into a unique-index violation.
func TestMigration_IsIdempotentAfterAutoMigrateToo(t *testing.T) {
	db, _ := censusScratch(t, false)
	runMigration(t, db)
	jobs, fires := countJobs(t, db), countFires(t, db)

	runMigration(t, db)

	if countJobs(t, db) != jobs || countFires(t, db) != fires {
		t.Errorf("a second pass moved (jobs, fires) from (%d, %d) to (%d, %d)",
			jobs, fires, countJobs(t, db), countFires(t, db))
	}
}
