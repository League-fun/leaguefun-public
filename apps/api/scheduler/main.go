package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/invites"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/push"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/telegram"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/crypto"
)

// monitorSlug maps a tick name to the Sentry cron monitor it checks in to. Tick
// names are snake_case ("snapshot_cleanup") and monitor slugs are kebab-case
// with a service prefix ("scheduler-snapshot-cleanup"), so deriving one from the
// other here keeps them from drifting: a new tick gets a monitor, and a typo can
// only live on this line. deploy/sentry/provision.sh provisions the matching
// monitors and its MONITORS table carries these exact slugs.
func monitorSlug(name string) string {
	return "scheduler-" + strings.ReplaceAll(name, "_", "-")
}

// dailyWarnings sends a warning that a tick repeats while its condition lasts.
var dailyWarnings = &errtrack.Throttle{Every: 24 * time.Hour}

// tracked brackets a ticker's work with a structured "tick" logger and records a
// scheduler_heartbeat row on success. The heartbeat is the liveness signal an
// operator probe reads to detect a wedged loop, so a panic propagates rather than
// writing one. last_processed_block stays nil: the time-based tickers have no
// chain cursor, and only the sync loop sets it.
func tracked(s store.Store, name string, work func()) func() {
	return trackedErr(s, name, func() error {
		work()
		return nil
	})
}

// trackedErr is tracked for a job that reports a failed run by returning an
// error, so that its cron monitor records the run as failed.
//
// A returned error still writes the heartbeat. The operator probe
// (db/ops/heartbeat_alert.sql) asks only whether the loop still ticks. A job
// that returned an error did tick, and its cron monitor reports the failure.
// The league tick differs: it skips its heartbeat on a failed run.
func trackedErr(s store.Store, name string, work func() error) func() {
	return func() {
		log := slog.With("tick", name)
		start := time.Now()
		log.Info("tick start")
		// The cron check-in wraps the work only, not the heartbeat write below: a
		// job that did its work and then failed to record a heartbeat has not
		// failed as a job, and reporting it as one pages for a database blip.
		// The job logs its own error, so this wrapper does not log it again.
		_ = errtrack.MonitorRunErr(monitorSlug(name), work)
		log.Info("tick done", "duration_ms", time.Since(start).Milliseconds())
		if err := s.SchedulerHeartbeat().Upsert(context.Background(), name, nil); err != nil {
			log.Error("heartbeat upsert failed", "err", err)
		}
	}
}

// recordSyncHeartbeat upserts the chain-sync loop's heartbeat row, carrying the
// ingestion cursor as last_processed_block so the operator probe can detect a
// stalled cursor by timestamp. Best-effort: a read or upsert failure is logged.
func recordSyncHeartbeat(ctx context.Context, s store.Store) {
	log := slog.With("tick", "sync")
	st, err := s.ChainSyncState().Get(ctx)
	if err != nil {
		log.Error("heartbeat: read chain sync state failed", "err", err)
		return
	}
	lpb := st.LastProcessedBlock
	if err := s.SchedulerHeartbeat().Upsert(ctx, "sync", &lpb); err != nil {
		log.Error("heartbeat upsert failed", "err", err)
	}
}

// guardedRunner returns a trigger that launches work in a background goroutine
// and skips, logging skipMsg, while a previous launch is still running. That
// bounds the work to one concurrent run, so a slow run cannot stack on a tick.
//
// drain is the graceful-shutdown seam. It blocks until it acquires the busy
// token, which proves no run is in flight, or until ctx expires. On success it
// never releases the token, so every later trigger() skips and no new run can
// start. It returns false when ctx fires first, meaning a run is still in flight
// past the shutdown budget.
//
// The work fn keeps context.Background(): draining stops scheduling new work and
// never cancels an in-flight Distribute and WaitMined.
func guardedRunner(skipMsg string, work func()) (trigger func(), drain func(ctx context.Context) bool) {
	busy := make(chan struct{}, 1)
	trigger = func() {
		select {
		case busy <- struct{}{}:
			go func() {
				defer func() { <-busy }()
				// main's defers never recover a goroutine panic, and one takes the
				// process down, so every launched goroutine reports and re-panics.
				defer errtrack.RecoverRepanic()
				work()
			}()
		default:
			logln(skipMsg)
		}
	}
	drain = func(ctx context.Context) bool {
		select {
		case busy <- struct{}{}:
			// The token is held, so no run is in flight, and never releasing it
			// blocks every future trigger() from starting one.
			return true
		case <-ctx.Done():
			// The shutdown budget ran out while a run is still in flight.
			return false
		}
	}
	return trigger, drain
}

// The check intervals of the two ticks that mint scheduled leagues. The
// scheduler-league and scheduler-one-shot rows in deploy/sentry/provision.sh
// must match them; TestMintMonitorsMatchTheirTickers fails when they differ.
const (
	leagueTickInterval  = time.Minute
	oneShotTickInterval = time.Minute
)

func routines(ctx context.Context, s store.Store, cgClient *coingecko.Client, gwClient *gateway.Client, auth *bind.TransactOpts, vs *gateway.VoucherService, voucherValidity time.Duration, confirmations uint64, walletCore *walletresolve.Core, walletResolutionDryRun bool, signerRunway signerhealth.Thresholds, repostPoll *repostPoller, sharedFunders map[string]bool) {
	logln("Scheduler started, running initial check")

	utcNow := func() time.Time { return time.Now().UTC() }
	// The engine's context is not cancelled by a shutdown signal. A cancelled
	// context fails the writes that settle a claimed fire, and `claimed` is the
	// one status nothing retries. The drain waits for the run up to its shared
	// budget, and a run still minting after that is cut off by the exit.
	mintCtx := context.WithoutCancel(ctx)

	// Not wrapped in tracked: this tick surfaces its own error, and a failed run
	// checks in as failed and writes no heartbeat.
	leagueReportDue := hourlyGate(utcNow, time.Hour)
	// One backoff for both runners: an enabled one-shot job is on both lists.
	retryDue := retryBackoff(utcNow)
	runLeagueTick := func() {
		log := slog.With("tick", "league")
		start := time.Now()
		log.Info("tick start")
		// Which leagues open is `scheduled_jobs.enabled`, so a paused platform is
		// a table with nothing enabled. The loop still runs and still heartbeats
		// either way, because liveness means the loop is turning, not that a
		// league was created.
		//
		// MonitorRunErr, not MonitorRun: this tick reports failure by returning an
		// error rather than by panicking, and a failed run must check in as failed.
		if err := errtrack.MonitorRunErr(monitorSlug("league"), func() error {
			// Blocking, not TryLock: this is the authoritative calendar, and
			// waiting out a one-shot batch costs seconds.
			mintBatchMu.Lock()
			defer mintBatchMu.Unlock()
			// A run that queued on the lock behind a shutdown starts nothing:
			// mintCtx would let it claim and broadcast past the drain budget.
			if ctx.Err() != nil {
				return nil
			}
			return runScheduleEngine(mintCtx, engineDeps{
				store:     s,
				now:       utcNow,
				reportDue: leagueReportDue,
				retryDue:  retryDue,
				coins:     func(context.Context) ([]models.CoinID, error) { return cgClient.GetTopCoinIDsCached(CoinsCount) },
				coinsN: func(_ context.Context, n int) ([]models.CoinID, error) {
					return cgClient.GetTopCoinIDsCached(n)
				},
				mint: func(mctx context.Context, mints []plannedMint) error {
					return mintScheduled(mctx, s, baseMinter(s, vs, auth, gwClient), solanaChains, mints)
				},
			})
		}); err != nil {
			log.Error("error checking leagues", "err", err)
			return // no heartbeat on failure, so a wedged league tick stays detectable
		}
		log.Info("tick done", "duration_ms", time.Since(start).Milliseconds())
		if err := s.SchedulerHeartbeat().Upsert(context.Background(), "league", nil); err != nil {
			log.Error("heartbeat upsert failed", "err", err)
		}
	}

	// The league tick lists enabled jobs only. This pass also retries a failed
	// fire of a one-shot job that retired itself on the claim. Same engine, same
	// claim, same voucher and nonce path — only the job list differs.
	oneShotReportDue := hourlyGate(utcNow, time.Hour)
	runOneShotTick := func() {
		// Lock, not TryLock: both ticks fire on the same minute, so a TryLock
		// can lose to the league tick on every pass and never run.
		mintBatchMu.Lock()
		defer mintBatchMu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if err := runScheduleEngine(mintCtx, engineDeps{
			store:     s,
			now:       utcNow,
			reportDue: oneShotReportDue,
			retryDue:  retryDue,
			jobs:      s.ScheduledJob().ListOneShotDue,
			coins: func(context.Context) ([]models.CoinID, error) {
				return cgClient.GetTopCoinIDsCached(CoinsCount)
			},
			coinsN: func(_ context.Context, n int) ([]models.CoinID, error) {
				return cgClient.GetTopCoinIDsCached(n)
			},
			mint: func(mctx context.Context, mints []plannedMint) error {
				return mintScheduled(mctx, s, baseMinter(s, vs, auth, gwClient), solanaChains, mints)
			},
		}); err != nil {
			logErrorf("ERROR: one-shot schedule tick: %v", err)
		}
	}

	runLeagueTick()

	logln("Initial check done, from now on checking every minute...")
	leagueTicker := time.NewTicker(leagueTickInterval)
	defer leagueTicker.Stop()
	// Guarded rather than inline on the select loop: a mint batch waits on the
	// chain, and inline it would hold the boundary, completion and payout ticks.
	runLeagueGuarded, drainLeague := guardedRunner(
		"League: previous run still in progress; skipping this tick",
		runLeagueTick)

	// The query is one indexed read over a table that holds a handful of rows.
	oneShotTicker := time.NewTicker(oneShotTickInterval)
	defer oneShotTicker.Stop()

	runOneShotGuarded, drainOneShot := guardedRunner(
		"One-shot: previous run still in progress; skipping this tick",
		tracked(s, "one_shot", runOneShotTick))

	// Boundary ticker: a minute bounds how stale a round's or a league's
	// closing price can be (boundary.go).
	boundaryTicker := time.NewTicker(1 * time.Minute)
	defer boundaryTicker.Stop()
	runBoundaryGuarded, drainBoundary := guardedRunner(
		"Boundary: previous run still in progress; skipping this tick",
		tracked(s, "boundary", func() { runBoundaryTick(s, cgClient) }))

	// Snapshot ticker. Bounded to one concurrent run: a slow snapshot must not
	// stack on an in-flight one, which also bounds matchmakeAll inside
	// snapshotActiveLeagues to one execution.
	snapshotTicker := time.NewTicker(10 * time.Minute)
	defer snapshotTicker.Stop()
	runSnapshot, drainSnapshot := guardedRunner("Snapshot: previous run still in progress; skipping this tick",
		tracked(s, "snapshot", func() {
			snapshotActiveLeagues(s, cgClient, func() ([]models.CoinID, error) {
				return cgClient.GetTopCoinIDsCached(CoinsCount)
			})
		}))
	runSnapshot() // initial

	// Completion ticker — leaderboards for ended leagues. Bounded to one
	// concurrent run: buildLeaderboards, distributeLeague and WaitMined are a
	// synchronous on-chain round trip that can exceed the tick, and two goroutines
	// contend on signerMu and can both pass the rewards-existence check before
	// either inserts.
	completionTicker := time.NewTicker(cadence.Completion)
	defer completionTicker.Stop()
	runCompletion, drainCompletion := guardedRunner("Completion: previous buildLeaderboards still in progress; skipping this tick",
		tracked(s, "completion", func() { buildLeaderboards(s, gwClient, auth) }))
	runCompletion() // initial

	// Reconciliation ticker — re-derives prize_pool and claimable state from chain
	// and alerts on drift. It is the periodic backstop to the confirmation gate,
	// which blocks shallow-reorg commits at ingestion only. Startup runs
	// reconcilePrizePools once before sync resumes; this is the ongoing pass plus
	// the claimable check. One eth_call per ongoing or legacy league and per owed
	// wallet, so it is bounded to one concurrent run.
	//
	// checkSolvency shares the tick as the aggregate, alert-only backstop to
	// reconciliation's per-item checks: it asserts read-only that the gateway's
	// on-chain balance covers every active prizepool, owed claimable and the
	// referral pool, at one block pinned at confirmation depth. It runs after
	// runReconciliation so a fresh prize_pool backfill is in place.
	//
	// reconcileReferralMirror compares the mirrored pending referral balances
	// with the chain's referral pool. It reports for itself and returns nothing,
	// so it cannot change the solvency result of the run.
	reconcileTicker := time.NewTicker(30 * time.Minute)
	defer reconcileTicker.Stop()
	runReconcile, drainReconcile := guardedRunner("Reconcile: previous run still in progress; skipping this tick",
		trackedErr(s, "reconcile", func() error {
			bg := context.Background()
			runReconciliation(bg, s, gwClient)
			err := checkSolvency(bg, s, solvencyDepsFrom(gwClient, confirmations))
			reconcileReferralMirror(bg, s, gwClient, confirmations)
			return err
		}))

	// There is no referral-pool shortfall monitor, and adding one is wrong twice
	// over. applyLeague carves the referral share out of the ownerFee and reserves
	// it atomically, so `_referralPool == sum(_referralClaimable[*])` holds at
	// every state transition and claimReferral() cannot be underfunded. The
	// contract's `invariant_referralPoolCoversClaimable` Foundry test covers that,
	// and the referralShortfall/totalReferralOutstanding selectors a monitor would
	// call revert on the deployed contract.

	// Pending-cleanup ticker — TTL sweep for pending rows whose voucher expired
	// without an on-chain confirmation. PRO purchases deliberately stay out:
	// their transactions have no deadline, so age cannot prove they will not land.
	cleanupTicker := time.NewTicker(15 * time.Minute)
	defer cleanupTicker.Stop()
	runCleanup, drainCleanup := guardedRunner("Cleanup: previous run still in progress; skipping this tick",
		tracked(s, "cleanup", func() { runPendingCleanup(s, voucherValidity) }))
	runCleanup() // initial

	// Snapshot cleanup ticker — purges coin_snapshots rows no league's scoring can
	// read again, which bounds snapshot growth. Bounded to one concurrent run: a
	// large backlog DELETE can exceed the tick.
	snapshotCleanupTicker := time.NewTicker(snapshotCleanupInterval)
	defer snapshotCleanupTicker.Stop()
	runSnapshotCleanupGuarded, drainSnapshotCleanup := guardedRunner("Snapshot cleanup: previous run still in progress; skipping this tick",
		tracked(s, "snapshot_cleanup", func() { runSnapshotCleanup(s) }))
	runSnapshotCleanupGuarded() // initial

	// Streak-reminder ticker — warns players about to lose a streak by sitting out
	// the wave that closes within the hour.
	//
	// The window sets the cadence, not the work: the warning is only worth sending
	// inside a one-hour band, so the tick must be short enough that a scheduler
	// restart cannot step over the whole band. Re-running inside the band is free,
	// because the notification is unique per (user, wave) in the database and every
	// pass after the first sends nothing. See EmitStreakAtRisk.
	streakReminderTicker := time.NewTicker(5 * time.Minute)
	defer streakReminderTicker.Stop()
	runStreakReminderGuarded, drainStreakReminder := guardedRunner("Streak reminder: previous run still in progress; skipping this tick",
		tracked(s, "streak_reminder", func() {
			runStreakReminders(context.Background(), s, time.Now())
		}))

	// Paid-league bar ticker. A milestone becomes due only when a league
	// finalizes, and the completion tick runs every few minutes, so this one
	// matches it. A run that fails is caught up by the next.
	xpBarTicker := time.NewTicker(5 * time.Minute)
	defer xpBarTicker.Stop()
	runXPBarGuarded, drainXPBar := guardedRunner("XP bar: previous run still in progress; skipping this tick",
		trackedErr(s, "xp_bar", func() error {
			return runXPBar(context.Background(), s, time.Now())
		}))

	// Invite XP ticker (docs/DECISIONS.md, 2026-11-21). It pays the welcome XP
	// and runs the funding check apart from any request, as the bar does.
	inviteXPTicker := time.NewTicker(inviteXPInterval)
	defer inviteXPTicker.Stop()
	runInviteXPGuarded, drainInviteXP := guardedRunner("Invite XP: previous run still in progress; skipping this tick",
		trackedErr(s, "invite_xp", func() error {
			return runInviteXP(context.Background(), s, sharedFunders, time.Now())
		}))

	// Bot join ticker (docs/DECISIONS.md, 2026-12-03). It writes each planned
	// bot join when its time comes, so bots join through the enrollment window
	// as real players do.
	botJoinTicker := time.NewTicker(botJoinInterval)
	defer botJoinTicker.Stop()
	runBotJoinsGuarded, drainBotJoins := guardedRunner("Bot joins: previous run still in progress; skipping this tick",
		trackedErr(s, "bot_joins", func() error {
			return runBotJoins(context.Background(), s, time.Now())
		}))

	// Repost poll ticker. It runs only where twitterapi_io_api_key is set, as
	// the X follow gate does. An admin can still set the post by hand.
	var runRepostPollGuarded func()
	var drainRepostPoll func(context.Context) bool
	var repostPollTick <-chan time.Time
	if repostPoll != nil {
		repostPollTicker := time.NewTicker(repostPollInterval)
		defer repostPollTicker.Stop()
		runRepostPollGuarded, drainRepostPoll = guardedRunner("Repost poll: previous run still in progress; skipping this tick",
			trackedErr(s, "repost_poll", func() error {
				return repostPoll.run(context.Background(), s)
			}))
		runRepostPollGuarded() // initial
		repostPollTick = repostPollTicker.C
	}

	// Announce-open-leagues ticker — the deferred half of announcePublishedLeague,
	// which tells the fleet once a scheduled league's enrollment window opens. Same
	// shape as the streak reminder: it re-evaluates a condition every pass rather
	// than reacting to an event, and MarkAnnouncedIfNull makes every pass after the
	// first a no-op. See runAnnounceOpenLeagues.
	announceOpenLeaguesTicker := time.NewTicker(5 * time.Minute)
	defer announceOpenLeaguesTicker.Stop()
	runAnnounceOpenLeaguesGuarded, drainAnnounceOpenLeagues := guardedRunner("Announce open leagues: previous run still in progress; skipping this tick",
		tracked(s, "announce_open_leagues", func() {
			runAnnounceOpenLeagues(context.Background(), s)
		}))

	// Global rank snapshot ticker (docs/DECISIONS.md #61 C1). It asks hourly and
	// acts daily; see ranksnapshot.go for why those are two numbers. The work is
	// one UPDATE, but a slow database must not let two whole-table passes overlap.
	rankSnapshotTicker := time.NewTicker(rankSnapshotTick)
	defer rankSnapshotTicker.Stop()
	runRankSnapshotGuarded, drainRankSnapshot := guardedRunner("Global rank snapshot: previous run still in progress; skipping this tick",
		tracked(s, "rank_snapshot", func() { runGlobalRankSnapshot(s) }))
	runRankSnapshotGuarded() // initial — seeds the table on a fresh database

	// Wallet resolution backfill ticker — resolves users who registered but never
	// returned, so a missing wallet is not permanent. Bounded to one concurrent
	// run: 50 sequential Privy calls can exceed a tick under a slow Privy, and
	// stacked runs multiply the outbound call rate. Skipped when Privy is
	// unconfigured; the ERROR at boot is the signal.
	var runWalletResolutionGuarded func()
	var drainWalletResolution func(context.Context) bool
	var walletResolutionTick <-chan time.Time
	if walletCore != nil {
		walletResolutionTicker := time.NewTicker(1 * time.Hour)
		defer walletResolutionTicker.Stop()
		runWalletResolutionGuarded, drainWalletResolution = guardedRunner("Wallet resolution: previous run still in progress; skipping this tick",
			tracked(s, "wallet_resolution", func() { runWalletResolutionBackfill(s, walletCore, walletResolutionDryRun) }))
		runWalletResolutionGuarded() // initial
		walletResolutionTick = walletResolutionTicker.C
	}

	// Signer health ticker. An empty signer stops every create and payout at
	// once, so its runway is checked and alerted on (issue #244). Skipped
	// with no signer: nothing would spend.
	//
	// The same pass checks that USDC has not blacklisted the fee recipient
	// (issue #304). Both checks run on every pass, so one failed read does not
	// hide the other answer.
	var runSignerHealthGuarded func()
	var drainSignerHealth func(context.Context) bool
	var signerHealthTick <-chan time.Time
	if auth != nil {
		signerHealthTicker := time.NewTicker(signerHealthInterval)
		defer signerHealthTicker.Stop()
		feeRecipient := &feeRecipientCheck{gateway: gwClient.Gateway, token: gwClient.EthClient, alert: errtrack.CaptureMessageWithFingerprint}
		runSignerHealthGuarded, drainSignerHealth = guardedRunner("Signer health: previous run still in progress; skipping this tick",
			trackedErr(s, "signer_health", func() error {
				ctx := context.Background()
				return errors.Join(
					checkSignerHealth(ctx, gwClient.EthClient, auth.From, signerRunway, errtrack.CaptureMessageWithFingerprint),
					feeRecipient.run(ctx),
				)
			}))
		runSignerHealthGuarded() // initial
		signerHealthTick = signerHealthTicker.C
	}

	for {
		select {
		case <-oneShotTicker.C:
			runOneShotGuarded()
		case <-boundaryTicker.C:
			runBoundaryGuarded()
		case <-leagueTicker.C:
			runLeagueGuarded()
		case <-snapshotTicker.C:
			runSnapshot()
		case <-completionTicker.C:
			runCompletion()
		case <-reconcileTicker.C:
			runReconcile()
		case <-cleanupTicker.C:
			runCleanup()
		case <-snapshotCleanupTicker.C:
			runSnapshotCleanupGuarded()
		case <-streakReminderTicker.C:
			runStreakReminderGuarded()
		case <-xpBarTicker.C:
			runXPBarGuarded()
		case <-inviteXPTicker.C:
			runInviteXPGuarded()
		case <-botJoinTicker.C:
			runBotJoinsGuarded()
		case <-repostPollTick:
			runRepostPollGuarded()
		case <-announceOpenLeaguesTicker.C:
			runAnnounceOpenLeaguesGuarded()
		case <-rankSnapshotTicker.C:
			runRankSnapshotGuarded()
		case <-walletResolutionTick:
			runWalletResolutionGuarded()
		case <-signerHealthTick:
			runSignerHealthGuarded()

		case <-ctx.Done():
			// Graceful shutdown: a SIGTERM/SIGINT cancelled the loop-control
			// context. Stop firing new ticks and give every guarded runner up to
			// schedulerDrainBudget to finish its IN-FLIGHT run — crucially, an
			// in-flight completion tick may be mid-Distribute+WaitMined, and that
			// on-chain payout must never be cut off. The runners' work fns keep
			// context.Background(), so this drain only waits for them; it does not
			// cancel them. One shared budget across all runners
			// bounds the total drain; a runner that overruns it is reported LOUDLY so
			// the overrun is visible in shutdown logs.
			logln("Draining: shutdown signal received — stopping scheduler tickers")
			drainCtx, cancel := context.WithTimeout(context.Background(), schedulerDrainBudget)
			defer cancel()
			runners := []struct {
				name  string
				drain func(context.Context) bool
			}{
				{"snapshot", drainSnapshot},
				{"completion", drainCompletion},
				{"reconcile", drainReconcile},
				{"cleanup", drainCleanup},
				{"snapshot_cleanup", drainSnapshotCleanup},
				{"streak_reminder", drainStreakReminder},
				{"xp_bar", drainXPBar},
				{"invite_xp", drainInviteXP},
				{"bot_joins", drainBotJoins},
				// Nil when twitterapi_io_api_key is empty.
				{"repost_poll", drainRepostPoll},
				{"announce_open_leagues", drainAnnounceOpenLeagues},
				{"rank_snapshot", drainRankSnapshot},
				{"league", drainLeague},
				{"one_shot", drainOneShot},
				{"boundary", drainBoundary},
				// Conditionally created (D-16: nil when Privy is unconfigured).
				{"wallet_resolution", drainWalletResolution},
				// Nil when no signer is configured.
				{"signer_health", drainSignerHealth},
			}
			for _, r := range runners {
				if r.drain == nil {
					continue
				}
				if r.drain(drainCtx) {
					logf("Drain: %s runner idle — clean\n", r.name)
				} else {
					logErrorf("WARN: Drain: %s runner did NOT finish within %s — timed out, abandoning\n", r.name, schedulerDrainBudget)
				}
			}
			logln("Draining complete — scheduler routines stopped")
			return
		}
	}
}

// runManualMint handles `scheduler mintfire --job "<name>" --at <RFC3339>`.
// It is a subcommand rather than its own binary because the mint path is
// package main: a separate command would duplicate the signer wiring, and a
// duplicated money path is how two of them end up disagreeing.
func runManualMint(args []string, s store.Store, cgClient *coingecko.Client,
	gwClient *gateway.Client, auth *bind.TransactOpts, vs *gateway.VoucherService) int {
	fs := flag.NewFlagSet("mintfire", flag.ContinueOnError)
	job := fs.String("job", "", "the scheduled job's display name")
	atRaw := fs.String("at", "", "the scheduled fire time, RFC3339")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *job == "" || *atRaw == "" {
		fmt.Fprintln(os.Stderr, "usage: scheduler mintfire --job <name> --at <RFC3339>")
		return 2
	}
	at, err := time.Parse(time.RFC3339, *atRaw)
	if err != nil {
		fmt.Fprintf(os.Stderr, "--at %q is not RFC3339: %v\n", *atRaw, err)
		return 2
	}
	if err := mintFireByHand(context.Background(), s, cgClient, gwClient, auth, vs,
		*job, at.UTC(), time.Now().UTC()); err != nil {
		fmt.Fprintf(os.Stderr, "mintfire: %v\n", err)
		return 1
	}
	fmt.Printf("minted %s for the fire at %s\n", *job, at.UTC().Format(time.RFC3339))
	return 0
}

func main() {
	// Process-wide structured logger (issue #208) so every logf/logln line is
	// JSON matching the API's shape + localized timestamp. Installed before any
	// log call fires.
	initLogging()

	cfg := config.LoadScheduler()

	// Error tracking. Dormant unless secrets.yaml carries a sentry_dsn — see
	// pkg/errtrack's package doc. Plain init here (no HTTP integration): the
	// scheduler is a headless cron process, so coverage comes from the slog
	// wrapper below plus a RecoverRepanic on every goroutine.
	errtrackEnabled := errtrack.Init(errtrack.Options{
		DSN: cfg.SentryDSN,
		// The CHAIN this deployment talks to — mainnet / testnet / local — not
		// APP_ENV. The two can disagree, and the case that matters is a
		// staging deployment pointed at mainnet: that is a mainnet incident
		// however it was launched, and filing it under "staging" is how a real
		// one gets ignored. Sepolia is always testnet (owner, 2026-09-02).
		Environment: errtrack.EnvironmentForChain(cfg.ChainID),
		Service:     "scheduler",
	})
	defer errtrack.Flush(2 * time.Second)
	defer errtrack.RecoverRepanic()

	if errtrackEnabled {
		// Re-install the process logger with the error-forwarding wrapper now
		// that we know tracking is on. Deliberately guarded rather than folded
		// into initLogging: dormant, the logging path must stay exactly the
		// handler initLogging built, with no wrapper in it at all.
		enableErrorForwarding()
		// The environment SENTRY got, not APP_ENV — see api/main.go.
		logf("Error tracking: enabled (environment=%s)\n", errtrack.EnvironmentForChain(cfg.ChainID))
	} else {
		logln("⚠️  sentry_dsn not set in secrets.yaml — error tracking dormant (no SDK initialised)")
	}

	// Issue #225: overwrite the package-level matchmaking/enrollment/league
	// duration + enabled-fee-tier vars (scheduler/constants.go) from the
	// mainnet/testnet section config.LoadScheduler already selected via
	// APP_ENV. Must run before routines() (below) starts ticking — every
	// consumer reads these vars at tick-time, not package-init time.
	ApplySchedulerTuning(cfg.Tuning)

	// Issue #301: install this server's RETIRED Gateway proxy lineage
	// (config.yaml contract.previous_gateway_addresses) before the sync goroutine
	// or any ticker starts. Empty on a deployment that has never swapped its
	// proxy, which keeps every code path below identical to pre-#301 behavior.
	ApplyGatewayLineage(cfg.Gateway.PreviousContractAddresses)
	if haveRetiredGateways() {
		logf("Gateway proxy lineage: current=%s retired=%s — retired proxies are SETTLE-ONLY (Claimed/ReferralClaimed ingested; pre-swap reward rows reported as one aggregate WARN, not per-wallet drift)\n",
			cfg.Gateway.ContractAddress, retiredGatewayLabel())
	}

	s, err := gormstore.NewStoreWithPool(cfg.Database.DSN(), cfg.Database.Pool)
	if err != nil {
		panic(fmt.Sprintf("failed to connect to database: %v", err))
	}
	registrationCtx, cancelRegistration := context.WithTimeout(context.Background(), 30*time.Second)
	registerDeployments(registrationCtx, s, cfg)
	cancelRegistration()
	// Log the resolved tier: the key alone can't reveal it (demo and paid keys
	// look identical), and a plan/key mismatch surfaces only as 400s that blank
	// every coin symbol and kill price snapshots — so this line is the one
	// place to check it from.
	// Web Push (RFC 8291/8292). This is where the scheduler's own notifications
	// — every league_published, match result and league_completed — reach a
	// browser. nil when no VAPID keys are configured, which is the default
	// locally and in CI; notifications then stay inbox-only.
	//
	// Set BEFORE routines() so no tick can read a half-initialised var, and
	// closed on the way out so a shutdown mid-broadcast drains rather than
	// dropping. An invalid key is loud and non-fatal for the same reason as in
	// the API: this process is moving real money on other tickers.
	if pusher, err := push.FromConfig(cfg.Push, s, TokenDecimals, slog.Default()); err != nil {
		logErrorf("Web push disabled — VAPID configuration is invalid: %v\n", err)
	} else if pusher != nil {
		Pusher = pusher
		defer pusher.Close()
		logf("Web Push enabled\n")
	}

	// Telegram group announcements. Set BEFORE routines() for the same reason
	// as Pusher above, and closed on the way out so a shutdown mid-broadcast
	// drains. nil (bot token unset) leaves league_published exactly as it
	// behaved before this feature existed — inbox + web push only.
	TelegramWebAppURL = cfg.Telegram.WebAppURL
	if bot := telegram.FromConfig(cfg.Telegram, s, slog.Default()); bot != nil {
		TelegramBot = bot
		defer bot.Close()
		logf("Telegram announcements enabled\n")
	}

	if cfg.Discord.Enabled() {
		client := discord.NewClient(cfg.Discord.BotToken, cfg.Discord.APIBaseURL, 10*time.Second)
		DiscordBot = discord.NewDispatcher(client, s.DiscordPost(), slog.Default())
		defer DiscordBot.Close()
		logf("Discord posts enabled\n")
	}

	logf("CoinGecko plan: %s\n", cfg.CoinGeckoPlan)
	// Empty on every real deploy — LoadScheduler panics otherwise. Logged
	// because a stub host means coin_snapshots is being fed fixture prices
	// rather than market prices, and that must never be silent.
	if cfg.CoinGeckoBaseURL != "" {
		logf("CoinGecko base URL OVERRIDDEN (dev only): %s — prices are NOT from CoinGecko\n", cfg.CoinGeckoBaseURL)
	}
	cgClient := coingecko.NewClientWithBaseURL(cfg.CoinGeckoAPIKey, cfg.CoinGeckoPlan, cfg.CoinGeckoBaseURL)

	// WALL-03/D-16: the wallet-resolution backfill needs Privy server credentials the
	// scheduler has never carried. When they are missing, log an ERROR and skip the
	// ticker — DO NOT PANIC. Unlike the #165 dev/mock hard-guards, this is an optional
	// secret, and the prod scheduler is live and moving real money on other tickers;
	// taking the whole process down on the next deploy to fix a backfill is strictly
	// worse than skipping the backfill. But silence is what made this incident
	// invisible for months, so the failure must be LOUD. Note also that a skipped
	// ticker writes no scheduler_heartbeat row named "wallet_resolution", so the #208
	// operator probe surfaces the disabled state independently of this log line.
	var walletCore *walletresolve.Core
	if cfg.PrivyConfigured() {
		walletCore = walletresolve.New(s, privy.New(cfg.Privy.AppID, cfg.Privy.AppSecret, nil))
	} else {
		slog.Error("wallet resolution backfill DISABLED: privy.app_id / privy_app_secret missing from config.yaml + secrets.yaml",
			"tick", "wallet_resolution", "state", string(walletresolve.BucketUnconfigured))
	}

	// Graceful shutdown: the loop-control context is driven by the OS
	// termination signals instead of a bare cancel. The FIRST SIGTERM/SIGINT
	// cancels ctx — routines() stops firing ticks and drains in-flight runners,
	// syncBlockchainEvents unwinds, and processNewEvents stops between chunks. A
	// SECOND signal (after stop() below restores default handling) force-kills.
	// In-flight money work keeps context.Background() throughout, so this never
	// cancels a Distribute+WaitMined mid-flight.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()

	// Restore default signal handling the instant shutdown begins so a second
	// Ctrl-C / SIGTERM force-kills during the drain window (signal.NotifyContext
	// otherwise swallows it). Runs for the process lifetime; harmless if no
	// signal ever arrives.
	go func() {
		<-ctx.Done()
		stop()
	}()

	// Dial the Gateway, retrying with bounded backoff instead of panicking when
	// the RPC is unreachable. A hard panic here plus the lack of a restart
	// policy meant any RPC outage (e.g. a provider 429) took the whole scheduler
	// down with no automatic recovery (issue #210). A SIGTERM during the retry
	// wait now cancels ctx and returns cleanly instead of hanging.
	gwClient, err := dialGatewayWithRetry(ctx, cfg.Gateway.RPCURL, cfg.Gateway.ContractAddress)
	if err != nil {
		logln("Scheduler shutting down during RPC connect")
		return
	}
	defer gwClient.Close()
	if len(os.Args) > 1 && os.Args[1] == "remirror-referral-credits" {
		os.Exit(runReferralRemirror(
			os.Args[2:],
			s,
			gwClient,
			cfg.Gateway.ConfirmationBlocks,
			os.Stdout,
			os.Stderr,
		))
	}

	// Issue #156: report which LeagueCreated event this box's Gateway emits,
	// before any event arrives. Read-only, non-fatal — see eventshape.go.
	logLeagueCreatedShape(ctx, gwClient.EthClient, gwClient.Address)

	var auth *bind.TransactOpts
	var vs *gateway.VoucherService

	if pkHex := strings.TrimPrefix(strings.TrimSpace(cfg.Gateway.SignerPrivateKey), "0x"); pkHex != "" {
		chainID, err := gwClient.EthClient.ChainID(ctx)
		if err != nil {
			panic(fmt.Errorf("failed to get chainID: %w", err))
		}
		if chainID.Cmp(cfg.ChainID) != 0 {
			panic(fmt.Errorf("gateway RPC serves chain %s, not the configured %s", chainID, cfg.ChainID))
		}
		privateKey, err := crypto.HexToECDSA(pkHex)
		if err != nil {
			panic(fmt.Errorf("invalid private key: %w", err))
		}
		auth, err = bind.NewKeyedTransactorWithChainID(privateKey, chainID)
		if err != nil {
			panic(fmt.Errorf("failed to create transactor: %w", err))
		}
		vs, err = gateway.NewVoucherService(pkHex, gwClient, chainID, cfg.Gateway.VoucherValidity, cfg.Gateway.MockNonce)
		if err != nil {
			panic(fmt.Errorf("failed to init VoucherService: %w", err))
		}
		logf("Signer address: %s\n", vs.SignerAddress.Hex())

		// Verify the signer holds SIGNER_ROLE on the Gateway contract, which gates
		// distribution. Panic immediately if missing: a silent distribution failure
		// means players never receive their prizes.
		signerRole, err := gwClient.Gateway.SIGNERROLE(nil)
		if err != nil {
			panic(fmt.Errorf("failed to fetch SIGNER_ROLE: %w", err))
		}
		hasSigner, err := gwClient.Gateway.HasRole(nil, signerRole, auth.From)
		if err != nil {
			panic(fmt.Errorf("failed to check SIGNER_ROLE for %s: %w", auth.From.Hex(), err))
		}
		if !hasSigner {
			panic(fmt.Errorf("signer %s lacks SIGNER_ROLE — distribution will fail; aborting", auth.From.Hex()))
		}
		logf("Signer holds SIGNER_ROLE — distribution enabled\n")
	} else {
		logln("⚠️  GATEWAY_SIGNER_PRIVATE_KEY not set - automated scheduled leagues CANNOT be submitted on-chain")
	}

	if cfg.DevAPI {
		logln("⚠️  WARNING: dev API is ENABLED - anyone can insert mock data")
		logln("⚠️  This should ONLY be used for development/debugging")
		go func() {
			defer errtrack.RecoverRepanic()
			runDevApi(s, cgClient, gwClient, auth, vs)
		}()
	}

	// The leaderboard payout preview reads the persisted pool rather than an
	// eth_call per request. This run records drift, and the first ticker run
	// corrects what it confirms.
	reconcilePrizePools(ctx, s, gwClient)

	// Anchor the overall shutdown deadline the instant the signal fires so the
	// bounded sync-goroutine wait below shares ONE budget with routines' ticker
	// drain: the whole teardown fits inside schedulerDrainBudget (< the compose
	// stop_grace_period), and gwClient.Close() never fires while an in-flight
	// catch-up chunk is still using the transport. Buffered so this goroutine
	// exits after a single send; it simply blocks for the process lifetime when
	// no signal ever arrives.
	shutdownDeadline := make(chan time.Time, 1)
	go func() {
		<-ctx.Done()
		shutdownDeadline <- time.Now().Add(schedulerDrainBudget)
	}()

	// Track the blockchain-sync goroutine so the deferred gwClient.Close() can
	// wait for it to unwind rather than racing an in-flight processNewEvents
	// chunk (which would yank the RPC transport out from under it).
	var syncWG sync.WaitGroup
	syncWG.Add(1)
	go func() {
		defer syncWG.Done()
		// The event indexer is the longest-lived goroutine here and the one
		// whose silent death is hardest to notice; a panic in it must be
		// reported, not just crashed on.
		defer errtrack.RecoverRepanic()
		syncBlockchainEvents(ctx, s, cfg.Gateway.RPCURL, cfg.Gateway.WSRPCURL, cfg.Gateway.ContractAddress, cfg.Gateway.ConfirmationBlocks)
	}()

	if cfg.Gateway.VoucherValidity > 0 {
		legacyJoinWindow = cfg.Gateway.VoucherValidity
	}
	configureBaseMerkle(ctx, cfg, gwClient, auth)

	// `scheduler mintfire` is a one-shot: it mints the wave an outage swallowed
	// and exits without starting a ticker. It runs here, after the same wiring
	// the tickers use, so the manual mint cannot drift from the automatic one.
	if len(os.Args) > 1 && os.Args[1] == "mintfire" {
		os.Exit(runManualMint(os.Args[2:], s, cgClient, gwClient, auth, vs))
	}

	settlementLoops := startSettlementLoops(ctx, s, gwClient, auth)

	// Blocks running the tickers until ctx is cancelled, then drains in-flight
	// guarded runners (bounded by schedulerDrainBudget) and returns.
	var repostPoll *repostPoller
	if cfg.TwitterAPIIOKey != "" {
		repostPoll = newRepostPoller(xfollow.NewTwitterAPIIO(cfg.TwitterAPIIOKey), cfg.RepostPollInterval)
		logf("Repost poll: searches every %s\n", cfg.RepostPollInterval)
	} else {
		logln("Repost poll: off (no twitterapi_io_api_key); an admin sets the repost quest's post")
	}
	routines(ctx, s, cgClient, gwClient, auth, vs, cfg.Gateway.VoucherValidity, cfg.Gateway.ConfirmationBlocks, walletCore, cfg.WalletResolutionDryRun, cfg.SignerRunway,
		repostPoll, invites.SharedFunders(cfg.InviteSharedFunders))

	// routines only returns after ctx was cancelled, so shutdown is underway and
	// the sync goroutine has been unwinding concurrently since the signal. Wait
	// for it to finish, bounded by the REMAINING shutdown budget, before the
	// deferred gwClient.Close() runs.
	deadline := <-shutdownDeadline
	waitCtx, waitCancel := context.WithDeadline(context.Background(), deadline)
	defer waitCancel()
	syncDone := make(chan struct{})
	go func() {
		syncWG.Wait()
		settlementLoops.Wait()
		close(syncDone)
	}()
	select {
	case <-syncDone:
		logln("Blockchain sync goroutine stopped — shutdown complete")
	case <-waitCtx.Done():
		logErrorf("WARN: blockchain sync goroutine did not stop within the shutdown budget — closing gateway client anyway\n")
	}
}
