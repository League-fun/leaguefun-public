package schedule

import (
	"fmt"
	"math/rand/v2"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// The census reproduces the test server's own cadence: 12-hour enrollment,
// 24-hour leagues, three stagger slots and therefore a 36-hour wave period.
const (
	censusEnrollment    = 12 * time.Hour
	censusLeague        = 24 * time.Hour
	censusPeriod        = 36 * time.Hour
	censusRoundDuration = 12 * time.Hour
	// censusDeployment is the reviewed local Base row post_migrate.sql writes
	// into every migrated database.
	censusDeployment = "'lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96'"
)

// censusStore loads testdata/census.sql into the throwaway database
// dev/ci-local.sh migrates, and returns a store plus the per-run name suffix.
//
// Every row it writes carries that suffix and it deletes only its own rows.
// Four other integration suites share this database and packages run in
// parallel, so a fixture that truncated a table would break them at random.
func censusStore(t *testing.T) (store.Store, string) {
	t.Helper()
	dsn := os.Getenv("TEST_SCHEDULE_DSN")
	if dsn == "" {
		t.Skip("TEST_SCHEDULE_DSN not set")
	}
	s, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	// store.Store exposes no DB accessor, so raw SQL opens its own handle, the
	// way pkg/store/gorm/telegram_integration_test.go does.
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}

	suffix := "-" + uuid.NewString()[:8]
	// Chain ids are offset per run too: contract_league_id carries a partial
	// UNIQUE index, and this database already holds rows from the local stack
	// and from whatever else is running in parallel.
	cidBase := 1_000_000 + rand.Int64N(9_000_000)*100
	sql, err := os.ReadFile("testdata/census.sql")
	if err != nil {
		t.Fatalf("read census: %v", err)
	}
	// Fires first: they carry a foreign key onto the job, so deleting the job
	// first fails and leaves this run's rows in a database the other suites read
	// globally.
	t.Cleanup(func() {
		db.Exec("DELETE FROM scheduled_job_fires WHERE job_id IN "+
			"(SELECT id FROM scheduled_jobs WHERE display_name LIKE ?)", "%"+suffix+"%")
		db.Exec("DELETE FROM leagues WHERE name LIKE ?", "%"+suffix+"%")
		db.Exec("DELETE FROM scheduled_jobs WHERE display_name LIKE ?", "%"+suffix+"%")
	})
	seeded := strings.ReplaceAll(string(sql), "{{SUFFIX}}", suffix)
	seeded = strings.ReplaceAll(seeded, "{{CIDBASE}}", strconv.FormatInt(cidBase, 10))
	seeded = strings.ReplaceAll(seeded, "{{DEPLOYMENT}}", censusDeployment)
	if err := db.Exec(seeded).Error; err != nil {
		t.Fatalf("load census: %v", err)
	}
	return s, suffix
}

// censusDB opens a second handle for the assertions that need raw SQL.
func censusDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(postgres.Open(os.Getenv("TEST_SCHEDULE_DSN")), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	return db
}

// scheduledNames returns every scheduled league name this run inserted.
func scheduledNames(t *testing.T, suffix string) []string {
	t.Helper()
	var names []string
	if err := censusDB(t).Model(&models.League{}).
		Where("league_type = ? AND name LIKE ?", "scheduled", "%"+suffix+"%").
		Order("name").Pluck("name", &names).Error; err != nil {
		t.Fatalf("scheduledNames: %v", err)
	}
	return names
}

// leagueByName returns one league, failing when the fixture does not hold it.
func leagueByName(t *testing.T, name string) models.League {
	t.Helper()
	var l models.League
	if err := censusDB(t).First(&l, "name = ?", name).Error; err != nil {
		t.Fatalf("leagueByName(%q): %v", name, err)
	}
	return l
}

// censusJob builds the job the migration would derive for one display name,
// anchored on that name's own latest fire.
func censusJob(t *testing.T, s store.Store, suffix, base string) models.ScheduledJob {
	t.Helper()
	display := base + suffix
	var latest models.League
	if err := censusDB(t).
		Where("league_type = ? AND (name LIKE ? OR name LIKE ?)", "scheduled",
			display+" - #%", display+legacySeasonToken+" - #%").
		Order("enrollment_start DESC").First(&latest).Error; err != nil {
		t.Fatalf("censusJob(%q): %v", display, err)
	}
	next, err := SeedNextIndex(t.Context(), s, display)
	if err != nil {
		t.Fatalf("SeedNextIndex(%q): %v", display, err)
	}
	anchor := latest.EnrollmentStart
	interval := int64(censusPeriod)
	return models.ScheduledJob{
		ID:                   uuid.New(),
		DisplayName:          display,
		Enabled:              true,
		Kind:                 models.KindInterval,
		AnchorAt:             &anchor,
		IntervalNs:           &interval,
		WaveKey:              "default",
		WaveWindowNs:         int64(censusPeriod),
		NextIndex:            next,
		EnrollmentDurationNs: int64(censusEnrollment),
		LeagueDurationNs:     int64(censusLeague),
		RoundDurationNs:      int64(censusRoundDuration),
		EntryFeeCents:        int(latest.EntryFee),
		LastFireAt:           &anchor,
		DeploymentID:         "lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96",
	}
}

// legacyName renders the name the pre-refactor engine would have built.
func legacyName(display string, index int) string {
	return fmt.Sprintf("%s - #%d", display, index)
}

// persistCensusJob writes the derived job so a fire can reference it: the fire
// table carries a foreign key onto scheduled_jobs.
func persistCensusJob(t *testing.T, s store.Store, suffix, base string) models.ScheduledJob {
	t.Helper()
	job := censusJob(t, s, suffix, base)
	if err := s.ScheduledJob().UpsertByName(t.Context(), &job); err != nil {
		t.Fatalf("UpsertByName(%q): %v", job.DisplayName, err)
	}
	return job
}
