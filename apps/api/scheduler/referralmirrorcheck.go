package main

import (
	"context"
	"fmt"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
)

// referralPoolView is the one read-only Gateway view the mirror check uses. It
// is apart from solvencyChainViews: a mirror error is a wrong number in the
// database, not missing custody, and must not reach the solvency sum.
type referralPoolView interface {
	ReferralPool(opts *bind.CallOpts) (*big.Int, error)
}

// referralMirrorDrift is the difference the last check saw, or "" for none.
// The reconcile ticker is its only user, and its runs never overlap.
var referralMirrorDrift string

// reconcileReferralMirror runs checkReferralMirror for the Base deployment at
// the block the solvency check pins. It logs a failed read and returns: the
// solvency check on the same tick already reports a chain that cannot be read.
func reconcileReferralMirror(ctx context.Context, s store.Store, gw *gateway.Client, confirmations uint64) {
	if baseDeploymentID == nil {
		return
	}
	head, err := gw.GetBlockNumber(ctx)
	if err != nil || head < confirmations {
		logf("referral mirror check skipped: chain head %d unreadable or shallower than %d confirmations: %v\n", head, confirmations, err)
		return
	}
	pending, err := s.Referral().SumReferralPending(ctx, *baseDeploymentID)
	if err != nil {
		logf("referral mirror check skipped: sum the pending referral balances failed: %v\n", err)
		return
	}
	referralMirrorDrift = checkReferralMirror(ctx, gw.Gateway, head-confirmations, pending, referralMirrorDrift)
}

// checkReferralMirror compares the sum of the mirrored pending referral
// balances with referralPool() at one block, read-only and alert-only. The
// Gateway keeps the pool equal to the sum of its per-wallet balances, so any
// mirror error shows in this one number.
//
// It does not compare per referrer. The chain keeps a balance per wallet and
// the mirror keeps one per user, and the database cannot say for certain which
// user owns a wallet that two users list (docs/DECISIONS.md, 2026-11-17).
//
// It corrects nothing. A mismatch alerts only when the previous run saw the
// same difference, as in reconcileClaimableVia: the chain read is
// confirmations deep and the database is not, so an event in flight opens a gap
// that closes by itself. The difference is compared, not the two amounts: new
// accruals move both while a mirror error keeps the gap between them. The
// function takes the difference the previous run saw and returns this run's.
// The fingerprint carries the difference. A standing difference is one issue
// that Sentry gets once a day (dailyWarnings), and a changed difference is a
// new issue at once, not a repeat that the daily limit holds back.
func checkReferralMirror(ctx context.Context, chain referralPoolView, block uint64, pending int64, previous string) string {
	pool, err := chain.ReferralPool(&bind.CallOpts{BlockNumber: new(big.Int).SetUint64(block), Context: ctx})
	if err != nil || pool == nil {
		logf("referral mirror check: referralPool() failed: %v\n", err)
		// A failed read must not reset a mismatch the next run would confirm.
		return previous
	}
	mirrored := big.NewInt(pending)
	if mirrored.Cmp(pool) == 0 {
		logf("referral mirror: OK at block %d — db_pending=%s equals referralPool()\n", block, mirrored)
		return ""
	}
	difference := new(big.Int).Sub(mirrored, pool).String()
	if previous != difference {
		logf("referral mirror: db_pending=%s referral_pool=%s at block %d — alerting if the next run sees the same difference\n",
			mirrored, pool, block)
		return difference
	}
	// Info, not logErrorf: the Error forwarder would add a second event on
	// every run, grouped on message text that changes with every amount.
	msg := fmt.Sprintf("ALERT: referral mirror differs from the chain at block %d: db_pending=%s referral_pool=%s difference=%s — manual reconciliation required, do NOT auto-correct",
		block, mirrored, pool, difference)
	logln(msg)
	dailyWarnings.Warn(ctx, msg,
		[]string{"referral-mirror-mismatch", difference},
		map[string]string{"logger": "referral-mirror"})
	return difference
}
