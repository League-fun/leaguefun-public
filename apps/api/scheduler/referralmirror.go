package main

// Referral mirror handlers: reflect on-chain referral accrual and claim events
// into the read-only mirror (referral_credits, users.referral_earnings_*, and
// the Base deployment's referral_balances row).
//
// The chain is the source of truth for referral money: the split is baked
// into the apply voucher at issuance and accrued by the contract, and these
// handlers mirror the chain amounts, never a SplitBps recompute.
//
// Two disciplines repeat in both handlers:
//   - Every non-fatal failure (unresolvable wallet or league, mirror error)
//     reports through reportReferralSkip and returns nil. An error would
//     reconnect the WS and replay the same event forever.
//   - The mirror columns are BIGINT-sized, so an amount exceeding int64 is
//     skipped loudly, never clamped, before processOnce, leaving the inbox
//     marker unconsumed so the event stays repairable.

import (
	"context"
	"fmt"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// reportReferralSkip logs a referral money event that the mirror did not record
// and reports it as an error. The handler returns nil and no sweep comes back
// to the event, so a log line alone leaves a balance wrong with no alert.
func reportReferralSkip(format string, args ...any) {
	err := fmt.Errorf(format, args...)
	logln(err.Error())
	errtrack.CaptureError(err)
}

// handleReferralAccrued mirrors a ReferralAccrued event into referral_credits
// and users.referral_earnings_pending, by the chain amount. The event's referee
// wallet resolves through its league participation. The immutable referral
// relationship then identifies the referrer. processOnce makes replay a no-op.
func handleReferralAccrued(ctx context.Context, s store.Store, ev *gateway.GatewayReferralAccrued, grossFees ...*big.Int) error {
	// ev.Amount.Int64() would silently wrap above int64; skip loudly before
	// processOnce so the marker is not consumed.
	if !ev.Amount.IsInt64() {
		reportReferralSkip("ReferralAccrued: amount %s exceeds int64 mirror capacity — NOT mirrored (#240); on-chain state remains authoritative (tx=%s)", ev.Amount.String(), ev.Raw.TxHash.Hex())
		return nil
	}

	refereeWallet := wallet.Normalize(ev.Referee.Hex())

	league, err := s.League().GetByContractID(ctx, ev.LeagueId.Uint64(), nil)
	if err != nil {
		// Ambiguous (duplicate contract id) or missing league — there is no safe
		// row to attribute against. Log + skip; the credit mirror simply lags the
		// chain for this event (the on-chain accrual remains authoritative).
		reportReferralSkip("ReferralAccrued: league for contract id %s unresolved (%v) — skipping (tx=%s)",
			ev.LeagueId.String(), err, ev.Raw.TxHash.Hex())
		return nil
	}

	referrer, referee, err := resolveReferralAccruedUsers(ctx, s, league.ID, refereeWallet)
	if err != nil {
		reportReferralSkip("ReferralAccrued: referee wallet %s unresolved (%v) — skipping (tx=%s)",
			refereeWallet, err, ev.Raw.TxHash.Hex())
		return nil
	}
	var grossFee *int64
	if len(grossFees) > 0 && grossFees[0] != nil {
		if !grossFees[0].IsInt64() || grossFees[0].Sign() < 0 {
			reportReferralSkip("ReferralAccrued: gross fee exceeds mirror capacity; event skipped (tx=%s)", ev.Raw.TxHash.Hex())
			return nil
		}
		value := grossFees[0].Int64()
		grossFee = &value
	}
	// A legacy credit keeps split 0, which the referral repair tool expects.
	splitBps := 0
	if league.SettlementMode != nil && *league.SettlementMode == models.SettlementModeMerkle && grossFee != nil {
		splitBps = referralSplitOf(ev.Amount.Int64(), *grossFee)
	}
	skipped, err := processOnce(ctx, s, eventMarker(ev.Raw.BlockNumber, ev.Raw.TxHash.Hex(), ev.Raw.Index, "ReferralAccrued"), func(tx store.Store) error {
		return tx.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
			LeagueID:       league.ID,
			RefereeUserID:  referee.PrivyUserID,
			ReferrerUserID: referrer.PrivyUserID,
			AmountUSDT:     ev.Amount.Int64(), // CHAIN truth — not a SplitBps recompute
			GrossFee:       grossFee,
			SplitBps:       splitBps,
			DeploymentID:   baseDeploymentID,
		})
	})
	if err != nil {
		reportReferralSkip("ReferralAccrued: MirrorReferralAccrued failed for league %s referee %s: %v (skipping, tx=%s)",
			league.ID, referee.PrivyUserID, err, ev.Raw.TxHash.Hex())
		return nil
	}
	if grossFee != nil {
		if err := s.Referral().SetGrossFee(ctx, league.ID, referee.PrivyUserID, *grossFee); err != nil {
			logf("ERROR: ReferralAccrued gross fee repair failed for league %s referee %s: %v; stored value retained (tx=%s)\n", league.ID, referee.PrivyUserID, err, ev.Raw.TxHash.Hex())
			return nil
		}
	}
	if skipped {
		logf("ReferralAccrued for league %s referee %s already processed (inbox) — skipping\n",
			league.ID, referee.PrivyUserID)
		return nil
	}
	logf("ReferralAccrued mirrored: league %s, referrer %s, referee %s, amount %s (tx=%s)\n",
		league.ID, referrer.PrivyUserID, referee.PrivyUserID, ev.Amount.String(), ev.Raw.TxHash.Hex())
	return nil
}

// referralSplitOf is the voucher's referral share of the fee, from the amounts
// the Gateway paid: it credits floor(fee * bps / 10000), so the smallest bps
// that gives the credited amount is the voucher's whenever the fee is at least
// 10000 atomic units. ReferralAccrued does not carry the share itself.
func referralSplitOf(amount, fee int64) int {
	if amount <= 0 || fee <= 0 || amount > fee {
		return 0
	}
	product := new(big.Int).Mul(big.NewInt(amount), big.NewInt(10_000))
	bps, remainder := new(big.Int).QuoRem(product, big.NewInt(fee), new(big.Int))
	if remainder.Sign() > 0 {
		bps.Add(bps, big.NewInt(1))
	}
	return int(bps.Int64())
}

// resolveReferralAccruedUsers uses the wallet binding created for this league.
// A pending row covers delivery before PlayerApplied is handled. The immutable
// referral relationship identifies the referrer without a profile-wallet join.
func resolveReferralAccruedUsers(ctx context.Context, s store.Store, leagueID models.LeagueID, refereeWallet string) (models.User, models.User, error) {
	confirmed, err := s.LeagueParticipant().GetByWalletAndLeague(ctx, refereeWallet, leagueID)
	var refereeID models.UserID
	switch {
	case err == nil:
		refereeID = confirmed.UserID
	case s.IsErrNotFound(err):
		pending, pendingErr := s.PendingLeagueParticipant().GetByWalletAndLeague(ctx, refereeWallet, leagueID)
		if pendingErr != nil {
			return models.User{}, models.User{}, fmt.Errorf("participant lookup: %w", pendingErr)
		}
		refereeID = pending.UserID
	default:
		return models.User{}, models.User{}, fmt.Errorf("participant lookup: %w", err)
	}

	referee, err := s.User().GetByPrivyID(ctx, refereeID)
	if err != nil {
		return models.User{}, models.User{}, fmt.Errorf("referee user: %w", err)
	}
	if referee.ReferrerUserID == nil {
		return models.User{}, models.User{}, fmt.Errorf("referee has no referrer")
	}
	referrer, err := s.User().GetByPrivyID(ctx, *referee.ReferrerUserID)
	if err != nil {
		return models.User{}, models.User{}, fmt.Errorf("referrer user: %w", err)
	}
	return referrer, referee, nil
}

// handleReferralClaimed mirrors a ReferralClaimed event by moving the
// referrer's referral_earnings_pending to referral_earnings_claimed by the
// chain amount. Referrers self-claim on-chain; the backend broadcasts nothing.
// MirrorReferralClaimed records the chain amount and never takes pending
// below 0.
func handleReferralClaimed(ctx context.Context, s store.Store, ev *gateway.GatewayReferralClaimed) error {
	// int64 guard, as in handleReferralAccrued.
	if !ev.Amount.IsInt64() {
		reportReferralSkip("ReferralClaimed: amount %s exceeds int64 mirror capacity — NOT mirrored (#240); on-chain state remains authoritative (tx=%s)", ev.Amount.String(), ev.Raw.TxHash.Hex())
		return nil
	}

	referrerWallet := wallet.Normalize(ev.Referrer.Hex())

	// The sender can be the League.fun wallet (new credit) or an older wallet
	// that still holds a balance (docs/DECISIONS.md, 2026-10-13).
	referrer, err := s.User().GetByReferralWallet(ctx, referrerWallet)
	if err != nil {
		reportReferralSkip("ReferralClaimed: referrer wallet %s unresolved (%v) — skipping (tx=%s)",
			referrerWallet, err, ev.Raw.TxHash.Hex())
		return nil
	}

	skipped, err := processOnce(ctx, s, eventMarker(ev.Raw.BlockNumber, ev.Raw.TxHash.Hex(), ev.Raw.Index, "ReferralClaimed"), func(tx store.Store) error {
		return tx.Referral().MirrorReferralClaimed(ctx, models.ReferralClaim{
			ReferrerUserID: referrer.PrivyUserID,
			AmountUSDT:     ev.Amount.Int64(),
			TxHash:         ev.Raw.TxHash.Hex(),
			LogIndex:       int(ev.Raw.Index),
			BlockNumber:    ev.Raw.BlockNumber,
			DeploymentID:   baseDeploymentID,
		})
	})
	if err != nil {
		reportReferralSkip("ReferralClaimed: MirrorReferralClaimed failed for referrer %s: %v (skipping, tx=%s)",
			referrer.PrivyUserID, err, ev.Raw.TxHash.Hex())
		return nil
	}
	if skipped {
		logf("ReferralClaimed for referrer %s already processed (inbox) — skipping\n", referrer.PrivyUserID)
		return nil
	}
	logf("ReferralClaimed mirrored: referrer %s, amount %s (tx=%s)\n",
		referrer.PrivyUserID, ev.Amount.String(), ev.Raw.TxHash.Hex())
	return nil
}

func handleReferralAccruedWithClient(ctx context.Context, s store.Store, client *gateway.Client, ev *gateway.GatewayReferralAccrued) error {
	fee, err := client.ReferralGrossFee(ctx, ev)
	if err != nil {
		return err
	}
	return handleReferralAccrued(ctx, s, ev, fee)
}
