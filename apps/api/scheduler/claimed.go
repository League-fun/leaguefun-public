package main

// Claimed handler: marks a wallet's unclaimed league_rewards rows claimed when
// the chain reports the payout.
//
// The load-bearing subtlety is the verify gate and its sentinel,
// errClaimedAmountMismatch: a mismatch between the on-chain amount and the DB's
// unclaimed sum is either transient (the matching PrizeDistributed is not yet
// processed: defer, do not advance the cursor) or permanent (it was skipped for
// a duplicate contract id and no reward row will ever land: advance, or the
// cursor wedges forever). isPermanentClaimMismatch is the conservative
// classifier. The block-height filter on the sum keeps post-claim rewards
// written by the live WS from inflating the comparison.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// errClaimedAmountMismatch signals that handleClaimed skipped a Claimed event
// because SUM(amount_usdt) over the wallet's unclaimed rows did not equal
// ev.Amount. Callers must not advance the cursor past the event's block, or
// the same Claimed is never re-evaluated once the missing PrizeDistributed
// lands.
var errClaimedAmountMismatch = errors.New("claimed amount mismatch — defer cursor")

// handleClaimed consumes the on-chain Claimed event and marks every unclaimed
// league_rewards row for ev.Player as claimed, in one UPDATE. Zero rows
// affected is a warning, not an error. claimed_at is handler-entry time, not
// block time.
//
// Idempotent: WHERE claimed = false filters already-processed rows on replay.
func handleClaimed(ctx context.Context, s store.Store, ev *gateway.GatewayClaimed) error {
	walletStr := ev.Player.Hex()
	claimedAt := time.Now()

	// Only rows whose PrizeDistributed landed at or before this Claimed's block:
	// post-claim rewards written by the live WS while the cursor was behind would
	// otherwise inflate the sum and wedge the chunk. sum=0 still covers three
	// states, distinguished by ExistsByWallet, or "already claimed" would abort
	// the chunk like "missing PrizeDistributed" and livelock every replay.
	claimedBlock := ev.Raw.BlockNumber
	sum, _, err := s.Reward().SumUnclaimedByWallet(ctx, walletStr, &claimedBlock)
	if err != nil {
		return fmt.Errorf("summing unclaimed rewards for wallet %s: %w", walletStr, err)
	}

	if sum.Sign() == 0 {
		// sum=0 disambiguation. ExistsByWallet checks "any row, claimed or not".
		exists, err := s.Reward().ExistsByWallet(ctx, walletStr)
		if err != nil {
			return fmt.Errorf("checking reward existence for wallet %s: %w", walletStr, err)
		}
		if exists {
			// Every row is already claimed: a replay. Silent skip.
			logf("Claimed event for wallet %s: all rewards already claimed — skipping\n", walletStr)
			return nil
		}
		// No league_rewards rows for this wallet at all: warn and skip; the cursor
		// advances.
		logf("Claimed event for wallet %s: no rewards in DB (external or unrecorded) — skipping\n", walletStr)
		return nil
	}

	// A mismatch with sum > 0 is partial state, the one case where deferring
	// helps: a later PrizeDistributed pass may add the missing rows. The sentinel
	// makes the caller hold the cursor.
	if sum.Cmp(ev.Amount) != 0 {
		logf("Claimed amount mismatch for wallet %s: event=%s, db_sum=%s — deferring (cursor not advanced)\n",
			walletStr, ev.Amount.String(), sum.String())
		return errClaimedAmountMismatch
	}

	// The sweep is scoped by the same block as the sum gate, so post-claim rewards
	// written by the live subscription stay unclaimed for a future Claimed.
	//
	// The inbox marker and the sweep commit in one transaction. WHERE
	// claimed=false already makes the sweep idempotent; the marker adds the audit
	// record and mark+sweep atomicity.
	var rowsAffected int64
	skipped, err := processOnce(ctx, s, eventMarker(ev.Raw.BlockNumber, ev.Raw.TxHash.Hex(), ev.Raw.Index, "Claimed"), func(tx store.Store) error {
		ra, err := tx.Reward().MarkClaimedByWallet(ctx, walletStr, ev.Raw.TxHash.Hex(), claimedAt, &claimedBlock)
		if err != nil {
			return err
		}
		rowsAffected = ra
		return nil
	})
	if err != nil {
		return fmt.Errorf("marking rewards claimed for wallet %s: %w", walletStr, err)
	}
	if skipped {
		// A prior pass settled this Claimed. Replays normally short-circuit at the
		// sum==0 gate; this covers the edge.
		logf("Claimed event for wallet %s already processed (inbox) — skipping\n", walletStr)
		return nil
	}
	// 0 rows here would mean a concurrent writer flipped rows between the sum and
	// the sweep; runSubscription serializes events, so log defensively.
	if rowsAffected == 0 {
		logf("Claimed event for wallet %s: sum>0 but Mark affected 0 rows (concurrent write?) — skipping\n", walletStr)
		return nil
	}

	logf("Claim settled for wallet %s: %d rewards marked, total %s atomic units, tx %s\n",
		walletStr, rowsAffected, ev.Amount.String(), ev.Raw.TxHash.Hex())
	return nil
}

// isPermanentClaimMismatch reports whether the mismatch is the unrecoverable
// kind: the wallet participates in a league whose contract_league_id is held
// by 2+ rows, the signature of a PrizeDistributed that handlePrizeDistributed
// loud-skipped. Conservative: only direct evidence of that wedge relaxes the
// cursor; every other mismatch still aborts the chunk.
func isPermanentClaimMismatch(ctx context.Context, s store.Store, walletAddress string) (bool, error) {
	return s.League().HasParticipationInDuplicateContract(ctx, walletAddress)
}
