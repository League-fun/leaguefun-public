package main

// LeagueSponsored handler: a top-up of a live league's prizepool.
//
// The chain is the authority on prize_pool, and this is the only thing that
// moves it for a sponsorship. That matters because `sponsorLeague` is
// PERMISSIONLESS: anybody can top a league up from their own wallet, so a write
// inside the admin endpoint would record only the sponsorships this platform
// sent and silently miss every other one. The event is what they all share.

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// handleLeagueSponsored credits the league's prizepool and records that the
// money arrived.
//
// Invariant 4: keyed by txHash|logIndex in contract_events, so the WS
// subscription and the catch-up scan can both deliver it and the second is a
// no-op. It goes through processOnce rather than the marker-last shape, because
// both writes are financial and must commit with the marker or not at all.
//
// A league with no row yet is an error on the LIVE path and a skip on the
// catch-up path, and `retryMissing` is which one this delivery is.
//
// On the live path the subscriptions are independent, so LeagueSponsored can
// beat LeagueCreated to the row by a few seconds. Dropping it there claims no
// marker and nothing heals it: reconcilePrizePools only calls SetPrizePool, so
// the pool recovers while sponsor_amount_usdt and sponsor_settled_at stay behind
// and issue #160's shortfall badge sticks on a league that has the money. So it
// returns an error and the next delivery gets it.
//
// The CATCH-UP path has already processed this chunk's LeagueCreated events
// before it reaches these (catchup.go runs them in that order), so a row that is
// still missing is never going to appear — a league created by somebody else, or
// one whose row an operator deleted. Retrying that forever stalls the chunk and
// blocks every later event behind it, which is a worse failure than the one the
// retry prevents.
//
// An AMBIGUOUS contract id is skipped on both paths: two rows share it, and no
// amount of retrying picks one.
func handleLeagueSponsored(
	ctx context.Context, s store.Store, ev *gateway.GatewayLeagueSponsored, retryMissing bool,
) error {
	txHash := ev.Raw.TxHash.Hex()
	contractLeagueID := ev.LeagueId.Uint64()

	// nil user skips the visibility predicate: internal caller.
	league, err := s.League().GetByContractID(ctx, contractLeagueID, nil)
	if err != nil {
		if errors.Is(err, store.ErrAmbiguousContractID) {
			logf("WARN: LeagueSponsored for contract league %d (%s atomic) matches two or more league rows — skipped (tx=%s)\n",
				contractLeagueID, ev.Amount.String(), txHash)
			return nil
		}
		if s.IsErrNotFound(err) {
			if !retryMissing {
				logf("WARN: LeagueSponsored for contract league %d (%s atomic) has no league row after this chunk's LeagueCreated events — skipped (tx=%s)\n",
					contractLeagueID, ev.Amount.String(), txHash)
				return nil
			}
			return fmt.Errorf(
				"LeagueSponsored for contract league %d has no league row yet (tx=%s) — retrying",
				contractLeagueID, txHash)
		}
		return fmt.Errorf("find league for contract id %d: %w", contractLeagueID, err)
	}

	// The sponsored share of the pool, in the minor units
	// leagues.sponsor_amount_usdt holds. It is what clears a shortfall badge:
	// the league carries the money now, whoever put it up.
	cents := sponsorEventCents(ev.Amount, TokenDecimals)
	settled := time.Now().UTC()

	marker := eventMarker(ev.Raw.BlockNumber, txHash, ev.Raw.Index, "LeagueSponsored")
	skipped, err := processOnce(ctx, s, marker, func(tx store.Store) error {
		if cErr := tx.League().CreditPrizePool(ctx, league.ID, ev.Amount.String()); cErr != nil {
			return fmt.Errorf("CreditPrizePool by %s: %w", ev.Amount.String(), cErr)
		}
		return tx.League().CreditSponsorship(ctx, league.ID, cents, settled)
	})
	if err != nil {
		return fmt.Errorf("LeagueSponsored league %s: %w", league.ID, err)
	}
	if skipped {
		logf("LeagueSponsored tx %s log %d already processed (inbox) — skipping\n", txHash, ev.Raw.Index)
		return nil
	}
	logf("LeagueSponsored: league %s credited %s atomic by %s (tx=%s)\n",
		league.ID, ev.Amount.String(), ev.Sponsor.Hex(), txHash)
	return nil
}

// sponsorEventCents converts an atomic on-chain amount to the minor units the
// league's sponsor columns are stored in.
//
// Truncating is deliberate: a sub-cent dust sponsorship credits the prizepool
// in full (that column is atomic) and rounds to nothing here, which understates
// the sponsored share rather than claiming money that did not arrive.
func sponsorEventCents(atomic *big.Int, decimals uint8) uint {
	if atomic == nil || atomic.Sign() <= 0 {
		return 0
	}
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	cents := new(big.Int).Mul(atomic, big.NewInt(100))
	cents.Div(cents, scale)
	if !cents.IsUint64() {
		return 0
	}
	return uint(cents.Uint64())
}
