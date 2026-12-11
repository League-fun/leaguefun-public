package main

import (
	"context"
	"fmt"
	"log/slog"
	"math/big"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestLogLateWaveMints_OnlyBeyondGraceAndOncePerWave(t *testing.T) {
	now := time.Date(2026, 9, 28, 12, 0, 0, 0, time.UTC)
	late := schedule.PlannedFire{FireAt: now.Add(-badges.WaveCloseGrace - time.Minute)}
	boundary := schedule.PlannedFire{FireAt: now.Add(-badges.WaveCloseGrace)}
	lateJob := models.ScheduledJob{WaveKey: "late", WaveWindowNs: int64(24 * time.Hour), EntryFeeCents: 100}
	boundaryJob := models.ScheduledJob{WaveKey: "boundary", WaveWindowNs: int64(24 * time.Hour), EntryFeeCents: 100}
	excludedJob := models.ScheduledJob{
		WaveKey: "excluded", WaveWindowNs: int64(24 * time.Hour), ExcludeFromWaves: true,
	}
	lateWave := schedule.WaveID(lateJob, late.FireAt)
	boundaryWave := schedule.WaveID(boundaryJob, boundary.FireAt)
	excludedWave := schedule.WaveID(excludedJob, late.FireAt)
	logs := captureSchedulerLogs(t)

	logLateWaveMints([]plannedMint{
		{job: lateJob, waveID: lateWave, fire: late},
		{job: lateJob, waveID: lateWave, fire: late}, // fee tiers share a wave
		{job: boundaryJob, waveID: boundaryWave, fire: boundary},
		{job: excludedJob, waveID: excludedWave, fire: late},
	}, now)

	got := logs()
	if len(got) != 1 || got[0].level != slog.LevelError || !strings.Contains(got[0].msg, lateWave.String()) {
		t.Errorf("late-mint alerts = %+v; want one Error for the included late wave", got)
	}
}

// engineFixture gives each test its own database holding exactly one enabled
// job, whose next fire is already due.
func engineFixture(t *testing.T) (store.Store, *gorm.DB, models.ScheduledJob, time.Time) {
	t.Helper()
	// ListEnabled is global: the engine reads every enabled job in the database.
	// These tests therefore cannot share one with the other suites, or they see
	// each other's jobs and each other's mints.
	s, db := cloneScheduleDatabase(t, "sched_eng_")

	anchor := time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC)
	interval := int64(36 * time.Hour)
	job := models.ScheduledJob{
		DisplayName: "Engine Probe", Enabled: true,
		Kind: models.KindInterval, AnchorAt: &anchor, IntervalNs: &interval,
		WaveKey: "probe", WaveWindowNs: interval, NextIndex: 1,
		EnrollmentDurationNs: int64(12 * time.Hour),
		LeagueDurationNs:     int64(24 * time.Hour),
		RoundDurationNs:      int64(12 * time.Hour),
		EntryFeeCents:        500,
		LastFireAt:           &anchor,
		DeploymentID:         reviewedLocalDeployment,
	}
	if err := s.ScheduledJob().UpsertByName(t.Context(), &job); err != nil {
		t.Fatalf("UpsertByName: %v", err)
	}
	return s, db, job, anchor.Add(36 * time.Hour)
}

func engineFor(s store.Store, now time.Time, sent *[]plannedMint) engineDeps {
	return engineDeps{
		store: s,
		now:   func() time.Time { return now },
		coins: func(context.Context) ([]models.CoinID, error) { return []models.CoinID{"btc", "eth"}, nil },
		mint: func(_ context.Context, m []plannedMint) error {
			*sent = append(*sent, m...)
			return nil
		},
	}
}

func fireStatus(t *testing.T, db *gorm.DB, jobID uuid.UUID, at time.Time) string {
	t.Helper()
	var f models.ScheduledJobFire
	if err := db.First(&f, "job_id = ? AND fire_at = ?", jobID, at).Error; err != nil {
		t.Fatalf("fireStatus: %v", err)
	}
	return f.Status
}

func TestRunScheduleEngine_MintsTheDueFire(t *testing.T) {
	s, db, job, due := engineFixture(t)
	var sent []plannedMint

	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(time.Minute), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 1 {
		t.Fatalf("sent %d mints, want 1", len(sent))
	}
	if !sent[0].fire.FireAt.Equal(due) {
		t.Errorf("minted fire %s, want the due one %s", sent[0].fire.FireAt, due)
	}
	if sent[0].index != 1 {
		t.Errorf("display index = %d, want 1", sent[0].index)
	}
	if got := fireStatus(t, db, job.ID, due); got != models.FireClaimed {
		t.Errorf("fire status = %q, want claimed", got)
	}
}

// A fire that is already recorded cannot be claimed again, whatever the league
// is called. This is the path a rewound cursor takes.
func TestRunScheduleEngine_ARecordedFireIsNeverSentTwice(t *testing.T) {
	s, db, job, due := engineFixture(t)
	var sent []plannedMint
	now := due.Add(time.Minute)

	for range 3 {
		// Rewind the cursor the way a restored backup would.
		db.Model(&models.ScheduledJob{}).Where("id = ?", job.ID).
			Update("last_fire_at", due.Add(-36*time.Hour))
		if err := runScheduleEngine(context.Background(), engineFor(s, now, &sent)); err != nil {
			t.Fatalf("runScheduleEngine: %v", err)
		}
	}
	if len(sent) != 1 {
		t.Fatalf("three ticks over one fire sent %d mints, want 1", len(sent))
	}
}

// A fire whose enrollment window closed is recorded and skipped, and the cursor
// still advances: parking it would re-plan the same fire every tick.
func TestRunScheduleEngine_AClosedWindowSkipsAndAdvances(t *testing.T) {
	s, db, job, due := engineFixture(t)
	var sent []plannedMint

	// Well past this fire's 12-hour window, but before the next fire.
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(20*time.Hour), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 0 {
		t.Fatalf("minted %d leagues nobody can join", len(sent))
	}
	if got := fireStatus(t, db, job.ID, due); got != models.FireSkipped {
		t.Errorf("status = %q, want skipped", got)
	}
	var after models.ScheduledJob
	db.First(&after, "id = ?", job.ID)
	if after.LastFireAt == nil || !after.LastFireAt.Equal(due) {
		t.Errorf("cursor = %v, want it advanced past %s", after.LastFireAt, due)
	}
	if after.NextIndex != 1 {
		t.Errorf("next_index = %d, want 1: a skip must not consume a display number", after.NextIndex)
	}
}

// A disabled job is not in ListEnabled, so it produces nothing at all.
func TestRunScheduleEngine_ADisabledJobProducesNothing(t *testing.T) {
	s, db, job, due := engineFixture(t)
	db.Model(&models.ScheduledJob{}).Where("id = ?", job.ID).Update("enabled", false)

	var sent []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(time.Minute), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 0 {
		t.Fatalf("a disabled job produced %d mints", len(sent))
	}
}

// replaceDBName points a DSN at another database on the same server. It mirrors
// the rule in pkg/schedule/migrationenv_test.go, which cannot be imported: both
// files are test scaffolding in package main and package schedule.
//
// Both libpq forms are handled, because both are in use: dev/ci-local.sh passes
// the keyword form that config.Database.DSN() builds, and a developer usually
// exports the URL form. Reading only the URL form left the keyword one naming a
// bare database and psql fell back to the local unix socket.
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

// setJobColumns writes columns the repository deliberately does not expose to
// an ordinary caller, so a test can put a job in a state the admin form would.
func setJobColumns(t *testing.T, s store.Store, id uuid.UUID, cols map[string]any) error {
	t.Helper()
	job, err := s.ScheduledJob().GetByID(t.Context(), id)
	if err != nil {
		return err
	}
	if v, ok := cols["coin_pool_size"].(int); ok {
		job.CoinPoolSize = v
	}
	if v, ok := cols["one_shot"].(bool); ok {
		job.OneShot = v
	}
	if v, ok := cols["announce_lead_ns"].(int64); ok {
		job.AnnounceLeadNs = v
	}
	return s.ScheduledJob().Update(t.Context(), job)
}

// cloneScheduleDatabase gives a test its own copy of the TEST_SCHEDULE_DSN
// schema, so rows it writes cannot meet another suite's.
func cloneScheduleDatabase(t *testing.T, prefix string) (store.Store, *gorm.DB) {
	t.Helper()
	src := os.Getenv("TEST_SCHEDULE_DSN")
	if src == "" {
		t.Skip("TEST_SCHEDULE_DSN not set")
	}
	if _, err := exec.LookPath("pg_dump"); err != nil {
		t.Skip("pg_dump not on PATH; run this in the tools container")
	}
	name := prefix + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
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
	clone := exec.Command("bash", "-c",
		fmt.Sprintf("set -o pipefail; pg_dump --schema-only --no-owner --no-privileges %q | psql -q %q", src, dst))
	if out, cerr := clone.CombinedOutput(); cerr != nil {
		t.Fatalf("clone schema: %v: %s", cerr, out)
	}
	s, err := gormstore.NewStore(dst)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dst), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	// The clone holds the schema only, so the deployment a schedule names is
	// registered here.
	base, err := chainidentity.EVMRegistration(big.NewInt(31337), common.HexToAddress("0xa51c1fc2f0d1a1b8494ed1fe312d7c3a78ed91c0").Bytes())
	if err != nil || string(base.Identity.ID) != reviewedLocalDeployment {
		t.Fatalf("local deployment = %s, %v", base.Identity.ID, err)
	}
	if err := registerForTest(t, s, base); err != nil {
		t.Fatalf("register local deployment: %v", err)
	}
	return s, db
}

// reviewedLocalDeployment is the local-evm row post_migrate.sql writes on every
// migrated database, so a test schedule can name a registered deployment.
const reviewedLocalDeployment = "lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96"

func registerForTest(t *testing.T, s store.Store, registration chainidentity.Registration) error {
	t.Helper()
	registrar, ok := s.(interface {
		RegisterChainDeployment(ctx context.Context, registration chainidentity.Registration) error
	})
	if !ok {
		t.Fatal("the gorm store registers no chain deployment")
	}
	return registrar.RegisterChainDeployment(t.Context(), registration)
}

func TestHourlyGate_OncePerPeriod(t *testing.T) {
	now := time.Date(2026, 11, 3, 14, 0, 0, 0, time.UTC)
	due := hourlyGate(func() time.Time { return now }, time.Hour)

	if !due() {
		t.Fatal("first pass must report")
	}
	for _, step := range []time.Duration{time.Minute, 59 * time.Minute} {
		now = time.Date(2026, 11, 3, 14, 0, 0, 0, time.UTC).Add(step)
		if due() {
			t.Fatalf("reported again %s after the last report", step)
		}
	}
	now = time.Date(2026, 11, 3, 15, 0, 0, 0, time.UTC)
	if !due() {
		t.Fatal("a pass one period after the last report must report")
	}
}

// The league tick runs every minute and reports once an hour, so a pass that
// does not report must still mint.
func TestRunScheduleEngine_APassWithoutReportsStillMints(t *testing.T) {
	s, _, _, due := engineFixture(t)
	var sent []plannedMint
	deps := engineFor(s, due.Add(time.Minute), &sent)
	asked := 0
	deps.reportDue = func() bool { asked++; return false }

	if err := runScheduleEngine(context.Background(), deps); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 1 {
		t.Fatalf("sent %d mints, want 1", len(sent))
	}
	if asked != 1 {
		t.Errorf("reportDue asked %d times in one pass, want 1", asked)
	}
}

func TestRetryBackoff_DoublesPerFireUpToAnHour(t *testing.T) {
	start := time.Date(2026, 11, 3, 14, 0, 0, 0, time.UTC)
	now := start
	due := retryBackoff(func() time.Time { return now })
	job, fire := uuid.New(), start.Add(-time.Hour)

	at := func(d time.Duration) bool { now = start.Add(d); return due(job, fire) }
	if !at(0) {
		t.Fatal("the first retry of a fire must go at once")
	}
	if at(30 * time.Second) {
		t.Fatal("retried again inside the first minute")
	}
	if !at(time.Minute) {
		t.Fatal("the second retry must go a minute after the first")
	}
	if at(2*time.Minute) || !at(3*time.Minute) {
		t.Fatal("the third retry must wait two minutes")
	}
	if !due(uuid.New(), fire) {
		t.Fatal("another job's fire must not wait on this one's backoff")
	}

	// Far past the doubling, the gap stays at an hour.
	for range 20 {
		now = now.Add(time.Hour)
		if !due(job, fire) {
			t.Fatalf("a retry an hour after the last was refused at %s", now)
		}
	}
	now = now.Add(59 * time.Minute)
	if due(job, fire) {
		t.Fatal("at the one-hour cap, a retry went 59 minutes after the last")
	}
}

// Enrollment has no upper bound, so a fire older than a week can still be
// open, and it must back off like any other.
func TestRetryBackoff_AnOldFireStillBacksOff(t *testing.T) {
	now := time.Date(2026, 11, 3, 14, 0, 0, 0, time.UTC)
	due := retryBackoff(func() time.Time { return now })
	job, fire := uuid.New(), now.Add(-8*24*time.Hour)

	if !due(job, fire) {
		t.Fatal("the first retry of an old fire must go at once")
	}
	now = now.Add(30 * time.Second)
	if due(job, fire) {
		t.Fatal("an old fire was retried again inside the first minute")
	}
}
