package main

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

// walletResolutionBatchSize caps one run, so a large user table cannot turn one
// tick into a flood of Privy calls.
const walletResolutionBatchSize = 50

// stuckSeenWindow is how recently a no_embedded_wallet user must have been seen
// for the stuck warning to count them.
const stuckSeenWindow = 7 * 24 * time.Hour

// runWalletResolutionBackfill is the third wallet-resolution path. Registration
// and the lazy middleware hook cover users who are actively using the product;
// this hourly tick covers the ones who signed up once and never came back.
//
// It is the backstop that makes the other two paths safe to design as "may
// miss": a detached job dropped by a full worker pool costs at most one hour.
//
// At most walletResolutionBatchSize users per run, processed sequentially. Privy
// documents its user endpoint as heavily rate limited, and sequential calls at
// that cap finish in seconds, well inside the hour.
//
// dryRun (features.wallet_resolution_dry_run) shows what a run would resolve
// without writing: ListUnresolvedDue runs and the summary logs, but
// core.ResolveNow is never called.
func runWalletResolutionBackfill(s store.Store, core *walletresolve.Core, dryRun bool) {
	ctx := context.Background()
	log := slog.With("tick", "wallet_resolution")

	rows, err := s.User().ListUnresolvedDue(ctx, time.Now(), walletresolve.BackoffBase, walletresolve.BackoffCap, walletResolutionBatchSize)
	if err != nil {
		log.Error("ListUnresolvedDue failed", "err", err)
		return
	}

	counts := map[walletresolve.Bucket]int{}
	for _, b := range walletresolve.AllOperatorBuckets {
		counts[b] = 0
	}

	if !dryRun {
		// Strictly sequential, never parallel. One user's Privy failure must not
		// abort the batch; core.ResolveNow is best-effort and already handles
		// its own error.
		for _, row := range rows {
			b, _ := core.ResolveNow(ctx, row.PrivyUserID)
			counts[b]++
		}
	}

	total, _ := s.User().CountUnresolvedWallets(ctx)

	attrs := []any{"dry_run", dryRun, "candidates", len(rows), "resolved", counts[walletresolve.BucketResolved], "unresolved_total", total}
	for _, b := range walletresolve.AllOperatorBuckets {
		attrs = append(attrs, string(b), counts[b])
	}
	log.Info("wallet resolution backfill summary", attrs...)

	warnStuckWallets(ctx, log, s)
}

// warnStuckWallets sends one aggregate warning for users the sweep keeps
// retrying. The backoff never gives up, so without it a stuck user is invisible
// (issue #362).
//
// Warn, not Error: the slog Error forwarder groups Sentry issues on message
// text, and the count changes. The fixed fingerprint keeps one issue, as the
// stranded-gateway reconcile does. The sweep runs hourly and a stuck user
// stays stuck, so Sentry gets it once a day (dailyWarnings).
//
// A no_embedded_wallet user counts only when seen in the last stuckSeenWindow.
// The web tries to create the wallet on each signed-in load, so a seen user
// with no wallet is a fault, and a dormant one waits for their next visit
// (docs/DECISIONS.md, 2026-11-23).
func warnStuckWallets(ctx context.Context, log *slog.Logger, s store.Store) {
	byBucket, err := s.User().CountUnresolvedWalletsByBucket(ctx, walletresolve.StuckAttempts, time.Now().Add(-stuckSeenWindow))
	if err != nil {
		log.Error("CountUnresolvedWalletsByBucket (stuck) failed", "err", err)
		return
	}
	var stuck int64
	parts := make([]string, 0, len(byBucket))
	for b, n := range byBucket {
		stuck += n
		parts = append(parts, fmt.Sprintf("%s=%d", b, n))
	}
	sort.Strings(parts)
	if stuck == 0 {
		return
	}
	msg := fmt.Sprintf("wallet resolution: %d user(s) still unresolved after %d+ attempts (%s); the sweep keeps retrying (issue #362)",
		stuck, walletresolve.StuckAttempts, strings.Join(parts, ", "))
	log.Warn(msg)
	dailyWarnings.Warn(ctx, msg,
		[]string{"wallet-resolution-stuck"},
		map[string]string{"logger": "wallet-resolution"})
}
