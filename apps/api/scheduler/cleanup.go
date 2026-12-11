package main

import (
	"context"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// pendingCleanupBuffer is the grace period added to the voucher validity window
// before a pending league or participant row is deleted. It covers clock skew
// between the hosts that stamp the row and the voucher deadline and the
// scheduler host, plus the lag between voucher expiry and the user's last
// on-chain attempt landing.
const pendingCleanupBuffer = 15 * time.Minute

// pendingCleanupCutoff returns now - (voucherValidity + buffer). A pending
// league or team whose last voucher was signed strictly before that instant
// can no longer have a redeemable voucher, so it is safe to delete. Pure, so the arithmetic is testable with no database.
func pendingCleanupCutoff(now time.Time, voucherValidity time.Duration) time.Time {
	return now.Add(-(voucherValidity + pendingCleanupBuffer))
}

// runPendingCleanup deletes pending rows whose voucher expired without an
// on-chain confirmation. PRO purchases have no on-chain expiry, so their
// pending correlation row is never deleted by elapsed time alone.
func runPendingCleanup(s store.Store, voucherValidity time.Duration) {
	ctx := context.Background()
	through := ingestedThrough(baseReader)
	if through.IsZero() {
		logf("Cleanup: waiting for the Base event reader's first complete pass")
		return
	}
	now := time.Now()
	if through.Before(now) {
		now = through
	}
	cutoff := pendingCleanupCutoff(now, voucherValidity)

	if n, err := s.PendingLeagueParticipant().DeleteStaleBefore(ctx, cutoff); err != nil {
		logf("Cleanup: failed to delete stale pending_league_participants (cutoff %s): %v", cutoff.Format(time.RFC3339), err)
	} else if n > 0 {
		logf("Cleanup: deleted %d stale pending_league_participants rows (last signed before %s)", n, cutoff.Format(time.RFC3339))
	}

	if n, err := s.PendingLeague().DeleteStaleBefore(ctx, cutoff); err != nil {
		logf("Cleanup: failed to delete stale pending_leagues (cutoff %s): %v", cutoff.Format(time.RFC3339), err)
	} else if n > 0 {
		logf("Cleanup: deleted %d stale pending_leagues rows (last signed before %s)", n, cutoff.Format(time.RFC3339))
	}

}
