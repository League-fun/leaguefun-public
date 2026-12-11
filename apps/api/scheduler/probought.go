package main

// ProBought handler: confirms a paid PRO purchase from the on-chain event and
// awards the PRO badge.
//
// The confirm is an exactly-once core (inbox marker, pending->confirmed
// promotion and badge award in one transaction), with a re-affirm path on
// tx_hash replay so a purchase row without its badge is healed. An orphan
// buyPRO with no pending row is logged loudly and skipped, never retried
// forever.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// handleProBought consumes the on-chain ProBought event and awards the PRO
// badge to the user behind the buyer wallet, through the same
// ClaimBadgeAtomicWithReferralCode the dev and earned paths use.
//
// The "no pending row" branch logs loudly and returns nil, or the WS reconnect
// loop would re-deliver the orphan event forever.
//
// onPremiumGained (handlers/referral.go) is api-side and a no-op; if it gains
// behaviour, lift it into a pkg so this path calls it too.
func handleProBought(ctx context.Context, s store.Store, ev *gateway.GatewayProBought) error {
	if baseDeploymentID == nil {
		return errors.New("ProBought: no Base deployment is registered")
	}
	txHash := ev.Raw.TxHash.Hex()
	_, err := confirmProPurchase(ctx, s, *baseDeploymentID, ev.Buyer.Hex(), txHash, ev.Amount.String(), ev.Raw.BlockNumber,
		eventMarker(ev.Raw.BlockNumber, txHash, ev.Raw.Index, "ProBought"))
	return err
}

// Outcomes of confirmProPurchase that are not errors.
const (
	proConfirmed  = "confirmed"
	proReaffirmed = "reaffirmed"
	proNoPending  = "no pending purchase"
	proDuplicate  = "already processed"
)

// confirmProPurchase is the one PRO grant for a finalized purchase on any chain
// (docs/DECISIONS.md 2026-09-23 #3). deployment took the payment; amount is the
// on-chain value; marker is the inbox key of the purchase.
func confirmProPurchase(ctx context.Context, s store.Store, deployment, wallet, txHash, amount string, block uint64, marker models.ContractEvent) (string, error) {
	// An existing purchase row re-affirms the PRO badge rather than
	// re-confirming, healing a purchase recorded without its badge.
	if existing, err := s.ProPurchase().GetByTxHash(ctx, deployment, txHash); err == nil {
		if err := awardPro(ctx, s, existing.UserID); err != nil {
			return "", fmt.Errorf("re-affirm PRO on replay user=%s: %w", existing.UserID, err)
		}
		logf("ProBought tx %s already recorded — re-affirmed PRO badge (idempotent)\n", txHash)
		return proReaffirmed, nil
	} else if !s.IsErrNotFound(err) {
		return "", fmt.Errorf("GetByTxHash: %w", err)
	}

	// The inbox marker, the promotion and the badge award commit in one
	// transaction: a replay finds the marker and skips; a crash leaves neither,
	// so the next delivery re-runs cleanly.
	var noPending bool
	var confirmedUserID models.UserID
	var confirmedAmount string
	skipped, err := processOnce(ctx, s, marker, func(tx store.Store) error {
		confirmed, userID, err := tx.ProPurchase().ConfirmFromPending(ctx, deployment, wallet, txHash, amount, block, time.Now())
		if err != nil {
			if tx.IsErrNotFound(err) {
				// No pending row: return the error so the marker rolls back and a
				// later pending insert or manual reconcile can still be ingested. A
				// buyer who bypassed POST /pro/purchase/init moves USDT but gets no
				// PRO credit; log, never reconnect.
				noPending = true
			}
			return err
		}
		if err := awardPro(ctx, tx, userID); err != nil {
			return err
		}
		confirmedUserID, confirmedAmount = userID, confirmed.Amount
		return nil
	})
	if noPending {
		logf("WARN: confirmProPurchase: wallet %s has no pending_pro_purchases row — purchase SKIPPED (tx=%s)\n", wallet, txHash)
		return proNoPending, nil
	}
	if err != nil {
		return "", fmt.Errorf("ConfirmFromPending: %w", err)
	}
	if skipped {
		logf("ProBought tx %s already processed (inbox) — skipping (idempotent)\n", txHash)
		return proDuplicate, nil
	}

	logf("ProBought confirmed: user=%s wallet=%s amount=%s tx=%s\n",
		confirmedUserID, wallet, confirmedAmount, txHash)
	return proConfirmed, nil
}

// awardPro grants or re-affirms the PRO badge for a confirmed paid purchase.
// The scheduler has no handlers.App, so it talks to UserRepo directly with a
// decider that bypasses the earned-tier and no-downgrade rules: the user paid.
//
// Clears pro_via_dev and sets pro_via_purchase: a user who paid must not lose
// PRO to a broken streak the way an earned pro does, and
// MaybeEmitBadgeTransitions checks that flag before clearing claimed_badge.
//
// Idempotent: the write is a no-op when the user is already PRO.
func awardPro(ctx context.Context, s store.Store, userID models.UserID) error {
	paidProViaDev := false
	paidProViaPurchase := true
	proDecide := func(_ models.User) (store.ClaimDecision, error) {
		return store.ClaimDecision{
			Write:          true,
			Tier:           models.BadgeTierPro,
			ProViaDev:      &paidProViaDev,
			ProViaPurchase: &paidProViaPurchase,
			KeepBadgeSince: true,
		}, nil
	}
	if _, _, err := s.User().ClaimBadgeAtomicWithReferralCode(ctx, userID, proDecide, time.Now()); err != nil {
		return fmt.Errorf("ClaimBadgeAtomicWithReferralCode user=%s: %w", userID, err)
	}
	return nil
}
