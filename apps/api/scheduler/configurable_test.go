package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/google/uuid"
)

// Every aspect of a scheduled league an operator can set, proven at the place
// it reaches the league row. The owner's original ask was "any aspect of a
// scheduled league (sponsorship, duration, round duration, announce time)", and
// a reviewer deferred the last one plus the coin pool as speculative.

func configJob(t *testing.T, apply func(*models.ScheduledJob)) models.ScheduledJob {
	t.Helper()
	anchor := time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC)
	interval := int64(36 * time.Hour)
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Config Probe", Enabled: true,
		Kind: models.KindInterval, AnchorAt: &anchor, IntervalNs: &interval,
		WaveKey: "config", WaveWindowNs: interval, NextIndex: 4,
		EnrollmentDurationNs: int64(12 * time.Hour),
		LeagueDurationNs:     int64(24 * time.Hour),
		RoundDurationNs:      int64(6 * time.Hour),
		EntryFeeCents:        500,
		LastFireAt:           &anchor,
	}
	apply(&job)
	return job
}

func configMint(job models.ScheduledJob) plannedMint {
	fire := schedule.WindowFor(job, job.AnchorAt.Add(time.Duration(*job.IntervalNs)))
	return plannedMint{job: job, fire: fire, index: job.NextIndex, coins: []models.CoinID{"btc"}}
}

// A gated or unlisted schedule can share the public wave key. Its league still
// gets no wave, so joining it cannot keep a streak.
func TestPendingLeague_GatedAndUnlistedOnASharedKeyHaveNoWave(t *testing.T) {
	guild := "123456789012345678"
	public := configMint(configJob(t, func(*models.ScheduledJob) {}))
	public.waveID = schedule.WaveID(public.job, public.fire.FireAt)
	if got := pendingLeagueFor(public, 0).WaveID; got == nil || *got != public.waveID {
		t.Fatalf("public league wave = %v, want %s", got, public.waveID)
	}
	for name, apply := range map[string]func(*models.ScheduledJob){
		"discord-gated": func(j *models.ScheduledJob) { j.DiscordGuildID = &guild },
		"unlisted":      func(j *models.ScheduledJob) { j.Unlisted = true },
	} {
		m := configMint(configJob(t, apply))
		m.waveID = public.waveID
		if got := pendingLeagueFor(m, 0).WaveID; got != nil {
			t.Errorf("%s league wave = %s, want nil", name, *got)
		}
	}
}

// ── the coin pool ───────────────────────────────────────────────────────────

// A job that names no pool shares the tick's single read; one that names a size
// gets its own, because two jobs asking for different pools cannot share it.
func TestCoinPool_AJobWithItsOwnSizeGetsItsOwnRead(t *testing.T) {
	s, _, job, due := engineFixture(t)
	if err := setJobColumns(t, s, job.ID, map[string]any{"coin_pool_size": 12}); err != nil {
		t.Fatalf("set coin_pool_size: %v", err)
	}

	var askedFor []int
	var sent []plannedMint
	deps := engineFor(s, due.Add(time.Minute), &sent)
	deps.coins = func(context.Context) ([]models.CoinID, error) {
		askedFor = append(askedFor, 0)
		return []models.CoinID{"default"}, nil
	}
	deps.coinsN = func(_ context.Context, n int) ([]models.CoinID, error) {
		askedFor = append(askedFor, n)
		return []models.CoinID{"sized"}, nil
	}

	if err := runScheduleEngine(context.Background(), deps); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 1 {
		t.Fatalf("sent %d mints, want 1", len(sent))
	}
	if len(askedFor) != 1 || askedFor[0] != 12 {
		t.Errorf("pool reads = %v, want exactly one read of 12", askedFor)
	}
	if len(sent[0].coins) != 1 || sent[0].coins[0] != "sized" {
		t.Errorf("minted over %v, want the job's own pool", sent[0].coins)
	}
}

// ── one-shot ────────────────────────────────────────────────────────────────

// An operator opening a single league gets one league, not a schedule. The job
// retires itself on the claim, so a slow mint cannot leave it to plan again.
func TestOneShot_RetiresItselfOnTheClaim(t *testing.T) {
	s, db, job, due := engineFixture(t)
	if err := setJobColumns(t, s, job.ID, map[string]any{"one_shot": true}); err != nil {
		t.Fatalf("set one_shot: %v", err)
	}

	var sent []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(time.Minute), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 1 {
		t.Fatalf("sent %d mints, want 1", len(sent))
	}

	var after models.ScheduledJob
	db.First(&after, "id = ?", job.ID)
	if after.Enabled {
		t.Error("a one-shot job stayed enabled after minting its league")
	}

	// And a second pass produces nothing, because it is no longer enabled.
	var again []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(2*time.Hour), &again)); err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if len(again) != 0 {
		t.Errorf("a retired one-shot job minted %d more leagues", len(again))
	}
}

// A one-shot whose window closed before a tick (a pause, or a scheduler that
// was down) retires on the skip. It must not mint one period after the time
// the operator set.
func TestOneShot_RetiresItselfOnASkip(t *testing.T) {
	s, db, job, due := engineFixture(t)
	if err := setJobColumns(t, s, job.ID, map[string]any{"one_shot": true}); err != nil {
		t.Fatalf("set one_shot: %v", err)
	}

	var sent []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(13*time.Hour), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	if len(sent) != 0 {
		t.Fatalf("a one-shot past its window minted %d leagues", len(sent))
	}
	if got := fireStatus(t, db, job.ID, due); got != models.FireSkipped {
		t.Errorf("fire status = %q, want %q", got, models.FireSkipped)
	}
	var after models.ScheduledJob
	db.First(&after, "id = ?", job.ID)
	if after.Enabled {
		t.Error("a one-shot job stayed enabled after its only fire was skipped")
	}

	var again []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(36*time.Hour+time.Minute), &again)); err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if len(again) != 0 {
		t.Errorf("a skipped one-shot minted %d leagues one period late", len(again))
	}
}

// A repeating job is untouched by the same code path.
func TestOneShot_ARepeatingJobStaysEnabled(t *testing.T) {
	s, db, job, due := engineFixture(t)

	var sent []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(time.Minute), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}
	var after models.ScheduledJob
	db.First(&after, "id = ?", job.ID)
	if !after.Enabled {
		t.Error("a repeating job was retired")
	}
}

// ── a failed fire is retried while its window is open ───────────────────────

// The design's own test table lists this, and it was not implemented: a mint
// that provably did not reach the chain settles as `failed`, which is terminal,
// so without a retry the league is simply lost. The realistic cause is a voucher
// nonce collision when two batches reach the signer at once — which is exactly
// what the wave-grouping e2e hit.
func TestRetry_AFailedFireMintsOnTheNextTick(t *testing.T) {
	s, db, job, due := engineFixture(t)

	// First tick: the mint fails the way a reverted broadcast does.
	var attempted []plannedMint
	failing := engineFor(s, due.Add(time.Minute), &attempted)
	failing.mint = func(_ context.Context, mints []plannedMint) error {
		attempted = append(attempted, mints...)
		for _, m := range mints {
			if err := s.ScheduledJobFire().SetOutcome(context.Background(),
				m.job.ID, m.fire.FireAt, models.FireFailed, "reverted", nil, nil); err != nil {
				return err
			}
		}
		return errors.New("execution reverted: InvalidNonce")
	}
	if err := runScheduleEngine(context.Background(), failing); err == nil {
		t.Fatal("the failing mint reported success")
	}
	if len(attempted) != 1 {
		t.Fatalf("first tick attempted %d mints, want 1", len(attempted))
	}
	if got := fireStatus(t, db, job.ID, due); got != models.FireFailed {
		t.Fatalf("fire status = %q, want failed", got)
	}

	// Second tick, still inside the enrollment window: it retries.
	var retried []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(2*time.Minute), &retried)); err != nil {
		t.Fatalf("retry tick: %v", err)
	}
	if len(retried) != 1 {
		t.Fatalf("retry tick sent %d mints, want 1", len(retried))
	}
	if !retried[0].fire.FireAt.Equal(due) {
		t.Errorf("retried %s, want the failed fire %s", retried[0].fire.FireAt, due)
	}
	// A fresh number, not the one the failed attempt consumed: reusing it would
	// collide with a name if that attempt had mined after all.
	if retried[0].index == attempted[0].index {
		t.Errorf("the retry reused #%d; a gap is the safe answer", retried[0].index)
	}
}

// Each retry takes a fresh display number, so a pass on which retryDue refuses
// the fire leaves it alone, and the next pass it allows retries it.
func TestRetry_ARefusedRetryLeavesTheFailedFire(t *testing.T) {
	s, db, job, due := engineFixture(t)

	failing := engineFor(s, due.Add(time.Minute), new([]plannedMint))
	failing.mint = func(_ context.Context, mints []plannedMint) error {
		for _, m := range mints {
			if err := s.ScheduledJobFire().SetOutcome(context.Background(),
				m.job.ID, m.fire.FireAt, models.FireFailed, "reverted", nil, nil); err != nil {
				return err
			}
		}
		return errors.New("execution reverted: InvalidNonce")
	}
	if err := runScheduleEngine(context.Background(), failing); err == nil {
		t.Fatal("the failing mint reported success")
	}

	var held []plannedMint
	closed := engineFor(s, due.Add(2*time.Minute), &held)
	closed.retryDue = func(uuid.UUID, time.Time) bool { return false }
	if err := runScheduleEngine(context.Background(), closed); err != nil {
		t.Fatalf("closed-gate tick: %v", err)
	}
	if len(held) != 0 {
		t.Fatalf("a closed retry gate still sent %d mints", len(held))
	}
	if got := fireStatus(t, db, job.ID, due); got != models.FireFailed {
		t.Fatalf("fire status = %q, want failed", got)
	}

	var retried []plannedMint
	open := engineFor(s, due.Add(time.Hour), &retried)
	open.retryDue = func(uuid.UUID, time.Time) bool { return true }
	if err := runScheduleEngine(context.Background(), open); err != nil {
		t.Fatalf("open-gate tick: %v", err)
	}
	if len(retried) != 1 || !retried[0].fire.FireAt.Equal(due) {
		t.Fatalf("open-gate tick sent %d mints, want the failed fire %s", len(retried), due)
	}
}

// Once the window has closed the league is not worth minting, so the retry
// stops rather than opening one nobody can join.
func TestRetry_AFailedFireIsNotRetriedAfterItsWindowCloses(t *testing.T) {
	s, db, job, due := engineFixture(t)

	var sent []plannedMint
	failing := engineFor(s, due.Add(time.Minute), &sent)
	failing.mint = func(_ context.Context, mints []plannedMint) error {
		for _, m := range mints {
			_ = s.ScheduledJobFire().SetOutcome(context.Background(),
				m.job.ID, m.fire.FireAt, models.FireFailed, "reverted", nil, nil)
		}
		return errors.New("reverted")
	}
	_ = runScheduleEngine(context.Background(), failing)
	if got := fireStatus(t, db, job.ID, due); got != models.FireFailed {
		t.Fatalf("fire status = %q, want failed", got)
	}

	var late []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(20*time.Hour), &late)); err != nil {
		t.Fatalf("late tick: %v", err)
	}
	for _, m := range late {
		if m.fire.FireAt.Equal(due) {
			t.Error("a closed-window fire was retried; nobody could join that league")
		}
	}
}

// A plan that claims a fire and then fails must still hand back what it claimed.
//
// retryFailedFires claims each fire as it goes, and planOneJob keeps planning
// after it returns. An error in between used to discard everything already
// claimed — `return nil, err` in planOneJob, and a `continue` in
// runScheduleEngine that dropped the batch. `claimed` is the one status nothing
// settles later, so each of those was a lost league.
func TestRetry_APlanThatFailsMidwayStillHandsBackWhatItClaimed(t *testing.T) {
	s, db, job, due := engineFixture(t)

	// First tick on the fixture's own grid: claim the fire, fail the mint.
	var attempted []plannedMint
	failing := engineFor(s, due.Add(time.Minute), &attempted)
	failing.mint = func(_ context.Context, mints []plannedMint) error {
		attempted = append(attempted, mints...)
		for _, m := range mints {
			if err := s.ScheduledJobFire().SetOutcome(context.Background(),
				m.job.ID, m.fire.FireAt, models.FireFailed, "reverted", nil, nil); err != nil {
				return err
			}
		}
		return errors.New("execution reverted: InvalidNonce")
	}
	if err := runScheduleEngine(context.Background(), failing); err == nil {
		t.Fatal("the failing mint reported success")
	}
	if got := fireStatus(t, db, job.ID, due); got != models.FireFailed {
		t.Fatalf("fire status = %q, want failed", got)
	}

	// Shorten the cadence so ONE pass does both halves: retry the failed fire
	// (still inside its 12h enrollment window) and then plan a fresh one. The
	// job also takes its own coin pool size, so each half does its own read
	// rather than sharing the tick's slice — which is what lets the second read
	// fail on its own.
	hourly := int64(time.Hour)
	job.IntervalNs = &hourly
	job.CoinPoolSize = 25
	if err := s.ScheduledJob().Update(context.Background(), &job); err != nil {
		t.Fatalf("update job: %v", err)
	}

	var sent []plannedMint
	deps := engineFor(s, due.Add(time.Hour).Add(time.Minute), &sent)
	calls := 0
	deps.coinsN = func(context.Context, int) ([]models.CoinID, error) {
		calls++
		if calls >= 2 {
			return nil, errors.New("simulated CoinGecko failure on the second read")
		}
		return []models.CoinID{"btc", "eth"}, nil
	}
	_ = runScheduleEngine(context.Background(), deps)

	if calls < 2 {
		t.Fatalf("the pool was read %d time(s); the test needs the retry and the fresh plan", calls)
	}
	// The retry claimed the failed fire before the fresh plan failed. It has to
	// reach the mint, or nothing will ever settle that row.
	if len(sent) == 0 {
		t.Fatal("a plan that claimed a fire and then failed dropped it — that row is stranded `claimed`")
	}
	if !sent[0].fire.FireAt.Equal(due) {
		t.Errorf("carried %s, want the retried fire %s", sent[0].fire.FireAt, due)
	}
}

// A lead mints the league early, so it shows as upcoming. Every announcement
// says the league is joinable now, so the league carries no early announce
// time, and promoteLeague waits for EnrollmentStart (docs/DECISIONS.md,
// 2026-12-03).
func TestALeadLeagueCarriesNoEarlyAnnounceTime(t *testing.T) {
	m := configMint(configJob(t, func(j *models.ScheduledJob) {
		j.AnnounceLeadNs = int64(6 * time.Hour)
	}))
	if got := pendingLeagueFor(m, 0).AnnounceAt; got != nil {
		t.Fatalf("AnnounceAt = %s, want nil so the league is announced when enrollment opens", got)
	}
}
