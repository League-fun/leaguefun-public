package main

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// engineDeps is everything one schedule tick needs. Passing them keeps the
// engine free of package-level state, which is what made the wave planner hard
// to test.
type engineDeps struct {
	store store.Store
	now   func() time.Time
	// coins returns the pool a league is minted over. The engine calls it once
	// per tick, not once per job.
	coins func(ctx context.Context) ([]models.CoinID, error)
	// mint broadcasts the batch. It is a seam so the engine's decisions can be
	// tested without a signer; production passes the scheduleTiers path, whose
	// nonce sequencing and rollback are covered by their own tests.
	mint func(ctx context.Context, mints []plannedMint) error
	// coinsN reads a pool of an explicit size, for a job that names one.
	coinsN func(ctx context.Context, n int) ([]models.CoinID, error)
	// jobs is the set this pass plans. The league tick passes every enabled
	// job; the one-shot tick also picks up a retired one-shot job with a
	// failed fire to retry. One engine, two job sources — not two mint paths.
	jobs func(ctx context.Context) ([]models.ScheduledJob, error)
	// reportDue gates the coverage report. It goes to Sentry, and a per-minute
	// tick would repeat a standing condition 60 times an hour. nil reports on
	// every pass.
	reportDue func() bool
	// retryDue says whether a failed fire may be retried on this pass. Each
	// retry takes a fresh display number, so a per-minute retry of a
	// deterministic failure burns one a minute for the whole enrollment
	// window. nil retries on every pass.
	retryDue func(jobID uuid.UUID, fireAt time.Time) bool
}

// retryBackoff is a retryDue that spaces each fire's retries from 1 minute,
// doubling to at most 1 hour. A first retry comes quickly, for a nonce
// collision; a failure that repeats takes about one number an hour.
//
// It is in memory, so a restart retries once at once. Both runners share one,
// and mintBatchMu serializes the calls.
func retryBackoff(now func() time.Time) func(uuid.UUID, time.Time) bool {
	type key struct {
		job  uuid.UUID
		fire int64
	}
	type state struct {
		next  time.Time
		delay time.Duration
	}
	fires := map[key]state{}
	return func(job uuid.UUID, fireAt time.Time) bool {
		t := now()
		for k, st := range fires {
			// A listed failure is asked about on every pass, so an entry not
			// asked about for two hours past its due time is settled or closed.
			if t.Sub(st.next) > 2*time.Hour {
				delete(fires, k)
			}
		}
		k := key{job, fireAt.UnixNano()}
		st, seen := fires[k]
		if seen && t.Before(st.next) {
			return false
		}
		delay := time.Minute
		if seen {
			delay = min(2*st.delay, time.Hour)
		}
		fires[k] = state{next: t.Add(delay), delay: delay}
		return true
	}
}

// hourlyGate answers true at most once per period, for reportDue. Each runner
// owns its gate and calls it under mintBatchMu.
func hourlyGate(now func() time.Time, period time.Duration) func() bool {
	var last time.Time
	return func() bool {
		t := now()
		if !last.IsZero() && t.Sub(last) < period {
			return false
		}
		last = t
		return true
	}
}

// mintBatchMu serializes the engine's two entry points: the league tick and
// the one-shot tick.
//
// It covers PLAN AND MINT together, not just the broadcast. scheduleTiers reads
// the signer's EIP-712 voucher nonce once and drives it locally from there, and
// signerMu wraps only the CreateLeague call — so two batches in flight read the
// same nonce, sign against it, and the second reverts InvalidNonce. They also
// reserve the same allocable sponsor balance twice. Claiming is inside the lock
// too, because a batch that claims and then cannot mint has to settle its own
// fires rather than leave them for whoever wins the race.
//
// NOT a cross-process lock: `scheduler mintfire` runs as its own process, so an
// operator hand-minting during a tick is still two writers on one nonce. That
// needs a database advisory lock, and it is called out in the pull request
// rather than half-solved here.
var mintBatchMu sync.Mutex

// runScheduleEngine reads every enabled job and mints at most one league for
// each.
//
// It reads the table on every tick and holds no cache, so an operator edit takes
// effect on the next tick with no reload path that can fail silently. That is
// the whole reload mechanism; see the design, section 5.8.
//
// **What it returns is what the liveness monitor should fail on: a mint that did
// not settle.** A per-job PLANNING error — a cron expression an operator typoed,
// a coin read that failed for one job — is logged (and so reaches Sentry through
// the slog handler) and left out of the return value, because every other job in
// the same tick still minted. Joining them would fail the monitor and skip the
// heartbeat while the loop is turning perfectly well, and an operator probe
// reads that as a wedged scheduler.
func runScheduleEngine(ctx context.Context, deps engineDeps) error {
	list := deps.jobs
	if list == nil {
		list = deps.store.ScheduledJob().ListEnabled
	}
	jobs, err := list(ctx)
	if err != nil {
		return fmt.Errorf("schedule tick: list jobs: %w", err)
	}
	if len(jobs) == 0 {
		return nil
	}

	if deps.reportDue == nil || deps.reportDue() {
		if warnings, cerr := schedule.AnalyzeCoverage(jobs, deps.now(), 7*24*time.Hour); cerr == nil {
			logCoverageWarnings(ctx, warnings)
		}
	}

	var (
		batch []plannedMint
		pool  []models.CoinID
	)
	for _, job := range jobs {
		mints, jerr := planOneJob(ctx, deps, job, &pool)
		// The batch is taken whether or not the job errored. planOneJob can fail
		// AFTER claiming — a retry pass that claimed two fires and then lost the
		// coin read on the third — and `claimed` is the one status nothing
		// settles later. Carrying them into the batch is what gives them an
		// outcome: createOneTier settles each one, and a batch-level abort
		// settles them through releaseUnattempted.
		batch = append(batch, mints...)
		if jerr != nil {
			// One bad job must not stop the others: a typo in one expression
			// would otherwise pause every league on the platform.
			logErrorf("ERROR: schedule tick: job %q: %v\n", job.DisplayName, jerr)
			continue
		}
	}

	if len(batch) > 0 {
		logLateWaveMints(batch, deps.now())
		// One nonce sequence for the whole tick, not one per job: the signer's
		// EIP-712 nonce is per address, and scheduleTiers reads it once and
		// drives it locally from there.
		if merr := deps.mint(ctx, batch); merr != nil {
			return merr
		}
	}
	return nil
}

// logLateWaveMints reports claimed fires that are still unconfirmed beyond the
// grace measured from their own scheduled fire. In a contiguous slot schedule,
// that fire is the prior slot's enrollment end; other schedules can differ.
// This signal does not infer the actual wave gap from league rows. Group by
// wave so fee tiers produce one Error-level alert, with a stable message on
// retries for the same wave.
func logLateWaveMints(batch []plannedMint, now time.Time) {
	reported := make(map[uuid.UUID]bool)
	for _, mint := range batch {
		waveID := mint.wave()
		if waveID == nil || reported[*waveID] || now.Sub(mint.fire.FireAt) <= badges.WaveCloseGrace {
			continue
		}
		reported[*waveID] = true
		logErrorf("WARN: wave %s has an unconfirmed scheduled league more than %s after its planned fire; inspect scheduler fires and pending leagues",
			*waveID, badges.WaveCloseGrace)
	}
}

// planOneJob decides one job's work and returns the mints it claimed.
// logCoverageWarnings reports each distinct coverage problem once per tick.
//
// AnalyzeCoverage walks a 7-day horizon and names every boundary, so one pair
// of jobs that overlap produces one warning per fire — measured at over 400
// lines in a single tick on a stack carrying hourly jobs. The pair and the
// kind ARE the fact; the first window and a count are what an operator needs
// to find it.
//
// This is a permanent, by-design condition (coverage.go's own header: "read a
// gap as a configuration choice, not as a missing guard"), so it is logged at
// Info rather than through logErrorf — the generic slog forwarder only
// reports Error and above, and this is deliberately not an error. Sentry
// still hears about it, through an explicit call fingerprinted on the kind
// and the job pair alone: the rolling 7-day window means the first window and
// the trailing count both drift day to day even though the underlying pair
// never stops overlapping, and grouping on the raw message text (as the
// generic forwarder would) minted a new issue every time either one moved —
// measured as a fresh Sentry issue roughly once a day for a condition that
// will never resolve. The log line repeats on each hourly report (reportDue);
// Sentry gets each condition once a day, at warning level (dailyWarnings).
func logCoverageWarnings(ctx context.Context, warnings []schedule.CoverageWarning) {
	type key struct{ kind, jobs string }
	count := map[key]int{}
	first := map[key]schedule.CoverageWarning{}
	var order []key

	for _, w := range warnings {
		k := key{w.Kind, strings.Join(w.Jobs, " + ")}
		if _, seen := first[k]; !seen {
			first[k] = w
			order = append(order, k)
		}
		count[k]++
	}

	for _, k := range order {
		w := first[k]
		repeat := ""
		if count[k] > 1 {
			repeat = fmt.Sprintf(", and %d more times in the next 7 days", count[k]-1)
		}
		msg := fmt.Sprintf("WARN: enrollment %s between %s and %s (%v)%s",
			w.Kind, w.From.Format(time.RFC3339), w.Until.Format(time.RFC3339), w.Jobs, repeat)
		logf("%s", msg)
		dailyWarnings.Warn(ctx, msg,
			[]string{"schedule-coverage", k.kind, k.jobs},
			map[string]string{"logger": "schedule-coverage"})
	}
}

func planOneJob(ctx context.Context, deps engineDeps, job models.ScheduledJob, pool *[]models.CoinID) ([]plannedMint, error) {
	// A fire that failed on chain is retried first, while its enrollment window
	// is still open.
	//
	// createOneTier settles a provably-unsent mint as `failed`, which is
	// terminal — so without this the league is simply lost, and the WARN saying
	// it is "retried while enrollment is open" is true of the wave planner and
	// false of the engine. The realistic cause is a voucher nonce collision when
	// two batches reach the signer at once, and the answer to that is the next
	// tick, not a person.
	// `retries` is returned on the error path too: retryFailedFires claims each
	// fire as it goes, so an error on the third one leaves the first two
	// `claimed` and nothing else will ever settle them.
	retries, rerr := retryFailedFires(ctx, deps, job, pool)
	if rerr != nil {
		return retries, rerr
	}

	// A disabled job retries what it already claimed and plans nothing new.
	// The league tick only ever lists enabled jobs, so this is the one-shot
	// tick's rule: it deliberately picks up a job that retired itself on the
	// claim and then failed to mint.
	if !job.Enabled {
		return retries, nil
	}

	decision, err := schedule.PlanFire(job, deps.now())
	if err != nil {
		return retries, err
	}
	for _, at := range decision.Superseded {
		if _, _, _, rerr := deps.store.ScheduledJob().ClaimFire(ctx, job.ID, job.LastFireAt, at,
			models.FireSkipped, "superseded by a later fire of the same job"); rerr != nil {
			return retries, fmt.Errorf("record superseded %s: %w", at, rerr)
		}
		at := at
		job.LastFireAt = &at
	}
	if decision.Skip != nil {
		_, _, _, serr := deps.store.ScheduledJob().ClaimFire(ctx, job.ID, job.LastFireAt,
			decision.Skip.FireAt, models.FireSkipped, decision.SkipReason)
		if serr != nil || !job.OneShot {
			return retries, serr
		}
		// A one-shot's single fire is gone. Left enabled, it would mint one
		// period later, at a time no operator chose.
		if derr := deps.store.ScheduledJob().SetEnabled(ctx, job.ID, false); derr != nil {
			return retries, fmt.Errorf("retire skipped one-shot %s: %w", job.DisplayName, derr)
		}
		return retries, nil
	}
	if decision.Mint == nil {
		return retries, nil
	}

	fire := *decision.Mint

	// Before the claim, deliberately. ClaimFire writes `claimed` and moves the
	// cursor, and `claimed` is the one status nothing settles later — so a coin
	// read that fails after it strands the fire permanently. Read first and a
	// failure is a tick that did nothing.
	coins, perr := poolFor(ctx, deps, job, pool)
	if perr != nil {
		return retries, perr
	}

	row, index, claimed, err := deps.store.ScheduledJob().ClaimFire(ctx, job.ID, job.LastFireAt,
		fire.FireAt, models.FireClaimed, "")
	if err != nil {
		// This claim wrote nothing, but the retry pass above already claimed
		// its own fires. They go back with the error.
		return retries, fmt.Errorf("claim %s: %w", fire.FireAt, err)
	}
	if row == nil {
		return retries, nil // another process holds the cursor
	}
	if !claimed {
		// Somebody already decided this fire — the history backfill, an earlier
		// tick, or a mint still in flight. This is the path a rewound cursor
		// takes, and sending here would be exactly the duplicate of issue #217.
		//
		// The status is not enough to tell: an in-flight `claimed` row reads
		// identically to the one this call would have written.
		return retries, nil
	}
	// A one-shot job has done the single thing it exists for. Disabling it
	// HERE, on the claim rather than after the broadcast, is deliberate: the
	// fire row already refuses a replay, and a job left enabled through a
	// slow mint would plan its next fire on the following tick.
	//
	// A failed mint then leaves a disabled job, so ListOneShotDue takes the
	// jobs with an open failed fire as well as the enabled ones, and the guard
	// above keeps a disabled job from planning anything new.
	minted := append(retries, plannedMint{
		job:    job,
		fire:   fire,
		index:  index,
		waveID: schedule.WaveID(job, fire.FireAt),
		coins:  coins,
	})
	if job.OneShot {
		if derr := deps.store.ScheduledJob().SetEnabled(ctx, job.ID, false); derr != nil {
			// The fire above is already claimed, so it goes back with the error
			// even though the job could not be retired. A job left enabled plans
			// again next tick and the fire row refuses the replay; a dropped
			// claim is a league nothing can recover.
			return minted, fmt.Errorf("retire one-shot %s: %w", job.DisplayName, derr)
		}
	}
	return minted, nil
}

// retryFailedFires re-claims this job's failed fires whose enrollment window
// is still open, and returns them as mints.
//
// It reuses ClaimForManualMint, which is the one operation that converts a
// non-terminal row into a claim: it refuses a `minted` row and an in-flight
// `claimed` one, which is exactly the guard a retry needs. The retry takes a
// FRESH number rather than the one the failed attempt consumed — a gap in #N
// is a run count skipping a value, while reusing it would collide with a name
// if that attempt turned out to have mined after all.
func retryFailedFires(
	ctx context.Context,
	deps engineDeps,
	job models.ScheduledJob,
	pool *[]models.CoinID,
) ([]plannedMint, error) {
	enrollment := time.Duration(job.EnrollmentDurationNs)
	fires, err := deps.store.ScheduledJob().ListOpenFailures(ctx, job.ID, deps.now(), enrollment)
	if err != nil {
		return nil, fmt.Errorf("list open failures: %w", err)
	}

	var out []plannedMint
	for _, f := range fires {
		if f.Status != models.FireFailed {
			// A `claimed` row is a mint that may still be on the wire. Waiting
			// is the only safe answer; the next tick asks again.
			continue
		}
		// The pool first, for the reason planOneJob reads it first: a failure
		// after ClaimForManualMint would put the row back to `claimed` with
		// nothing able to settle it.
		coins, perr := poolFor(ctx, deps, job, pool)
		if perr != nil {
			return out, perr
		}
		// After the pool read, so a failed read does not count as an attempt.
		if deps.retryDue != nil && !deps.retryDue(job.ID, f.FireAt) {
			continue
		}
		index, cerr := deps.store.ScheduledJob().ClaimForManualMint(ctx, job.ID, f.FireAt)
		if cerr != nil {
			// Somebody else took it between the list and the claim. Not an error
			// for this tick: the row is no longer ours to retry.
			logErrorf("WARN: retry %s at %s: %v\n", job.DisplayName, f.FireAt.Format(time.RFC3339), cerr)
			continue
		}
		out = append(out, plannedMint{
			job:    job,
			fire:   schedule.WindowFor(job, f.FireAt),
			index:  index,
			waveID: schedule.WaveID(job, f.FireAt),
			coins:  coins,
		})
	}
	return out, nil
}

// poolFor answers which coins this job mints over.
//
// The shared pool is the tick's single read, reused by every job that does not
// name a size. A job that names one gets its own, because two jobs asking for
// different pools cannot share a fetch.
func poolFor(
	ctx context.Context,
	deps engineDeps,
	job models.ScheduledJob,
	pool *[]models.CoinID,
) ([]models.CoinID, error) {
	if job.CoinPoolSize > 0 {
		sized, err := deps.coinsN(ctx, job.CoinPoolSize)
		if err != nil {
			return nil, fmt.Errorf("coin pool of %d: %w", job.CoinPoolSize, err)
		}
		return sized, nil
	}
	if *pool == nil {
		defaults, err := deps.coins(ctx)
		if err != nil {
			return nil, fmt.Errorf("coin pool: %w", err)
		}
		*pool = defaults
	}
	return *pool, nil
}
