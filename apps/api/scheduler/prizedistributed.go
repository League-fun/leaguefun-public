package main

// PrizeDistributed handler: writes one league_rewards row per player from the
// on-chain event. Amounts come from ev.Amounts, never a recompute; bps are
// re-derived through pkg/distribution so both sides of the distribute flow agree
// by construction.
//
// Three disciplines run through it: refuse a partial reward set loudly, because
// a partial insert locks the missing player out behind the ExistsByLeagueID
// gate; refuse an ambiguous duplicate contract id without livelocking; and stamp
// gateway_address so the claimable reconcile can tell pre-swap debt from
// current-proxy drift.

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// handlePrizeDistributed consumes the on-chain PrizeDistributed event and writes
// one league_rewards row per player. Row insertion lives here rather than in
// distributeLeague, which only submits the tx. amount_usdt is ev.Amounts[i], the
// authoritative on-chain value; amount_bps uses the league's stored shape.
//
// Idempotent through the ExistsByLeagueID pre-check plus the UNIQUE
// (league_id, user_id) backstop. No voucher is consumed: distribute() is
// ADMIN_ROLE-gated, not voucher-gated.
func handlePrizeDistributed(ctx context.Context, s store.Store, ev *gateway.GatewayPrizeDistributed) error {
	contractLeagueID := ev.LeagueId.Uint64()

	league, err := s.League().GetByContractID(ctx, contractLeagueID, nil)
	if err != nil {
		if errors.Is(err, store.ErrAmbiguousContractID) {
			// CODE-03: PrizeDistributed on a duplicate-affected contract id.
			// Unlike PlayerApplied (which has per-event evidence — the wallet's
			// pending row), distribute() runs for a whole league and there is
			// no safe heuristic to choose between candidate DB rows. Refuse to
			// mutate; log everything an operator needs to grep; bail without
			// error so the WS subscription does NOT livelock on the same
			// permanently-bad event. Phase 2 (DATA-01) cleanup is the recovery
			// path for these legacy duplicates.
			candidates, _ := s.League().ListByContractID(ctx, contractLeagueID)
			candidateIDs := make([]string, 0, len(candidates))
			for _, c := range candidates {
				candidateIDs = append(candidateIDs, c.ID.String())
			}
			logf("ERROR: handlePrizeDistributed: ambiguous contract id %d (%d candidates: %v), tx=%s — event SKIPPED, Phase 2 cleanup required\n",
				contractLeagueID, len(candidates), candidateIDs, ev.Raw.TxHash.Hex())
			return nil
		}
		return fmt.Errorf("failed to find league for contract id %d: %w", contractLeagueID, err)
	}

	// Idempotency pre-check (layer 1; DB UNIQUE is layer 2)
	exists, err := s.Reward().ExistsByLeagueID(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("checking rewards existence: %w", err)
	}
	if exists {
		logf("Rewards already stored for league %s — skipping (idempotent)\n", league.ID)
		return nil
	}

	// Map wallet_address -> user_id via participants. Lowercase both sides for safety
	// because event addresses come from common.Address (mixed-case checksum) while
	// participant rows may have been stored with different casing.
	participants, err := s.LeagueParticipant().ListByLeague(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("fetching participants: %w", err)
	}
	walletToUser := make(map[string]models.UserID, len(participants))
	for _, p := range participants {
		walletToUser[strings.ToLower(p.WalletAddress)] = p.UserID
	}

	// Keep event reconciliation aligned with the shape used to submit the payout.
	leaderboard, err := s.Leaderboard().GetByLeagueID(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("fetching leaderboard: %w", err)
	}
	if len(leaderboard) == 0 {
		// Loud + return error, never a silent log + return nil: DB state has diverged from chain
		// truth (PrizeDistributed emitted on-chain, but the DB row we resolved to has no
		// leaderboard), and a silent return lets that accrete for hours. Returning the error makes
		// the 5s WS reconnect loop surface the drift on every cycle until an operator intervenes.
		// The empty-leaderboard case is recoverable in principle (the leaderboard row could land
		// late) so livelock is acceptable here — unlike the PlayerApplied / ambiguous-contract
		// paths which return nil after a loud log.
		return fmt.Errorf("ERROR: handlePrizeDistributed: contract_league_id=%d, league_uuid=%s, event_tx=%s — leaderboard is empty but PrizeDistributed was emitted on-chain; DB state diverged from chain truth",
			contractLeagueID, league.ID, ev.Raw.TxHash.Hex())
	}
	// distributeLeague paid the board without bots, so the bps match only on
	// that board (docs/DECISIONS.md, 2026-12-03, row 5). The notifications
	// below keep the full board: a bot keeps its game rank and its inbox.
	paid := distribution.OnChainRows(leaderboard)
	bps := distribution.ComputeBpsFor(paid, distribution.LadderOf(league))

	// Build a wallet -> bps lookup so we can match event order to leaderboard order.
	// Event order is the order distributeLeague passed into Gateway.Distribute,
	// which (per Plan 02 D-15) was sorted by Rank ASC + WalletAddress ASC within ties.
	// Indexing by wallet rather than positional zip is robust to ordering drift.
	walletToBps := make(map[string]int, len(paid))
	for i, row := range paid {
		walletToBps[strings.ToLower(row.WalletAddress)] = bps[i]
	}

	// The event's Players[] and Amounts[] are indexed in lockstep below; a
	// length mismatch would panic the (unrecovered) sync goroutine on
	// ev.Amounts[i]. Guard explicitly.
	if len(ev.Amounts) != len(ev.Players) {
		return fmt.Errorf("PrizeDistributed for league %s: Players/Amounts length mismatch (%d vs %d)", league.ID, len(ev.Players), len(ev.Amounts))
	}

	// Build league_rewards rows from event Players[] + Amounts[].
	// block_number is captured from ev.Raw.BlockNumber so handleClaimed can
	// filter SumUnclaimedByWallet by Claimed event's block (issue #110).
	rewardBlock := ev.Raw.BlockNumber
	// gateway_address stamps WHICH Gateway proxy owes this money (issue #301).
	// `_claimables` lives in proxy storage, so after a proxy swap the reconcile
	// can only compare same-proxy rows against getClaimable(); pre-swap rows must
	// be recognised, not alarmed on. Lowercased for a stable, case-insensitive
	// match against config's (also lowercased) retired lineage. Already on the
	// event — ev.Raw.Address is the emitting contract, no extra RPC.
	rewardGateway := strings.ToLower(ev.Raw.Address.Hex())
	rows := make([]models.LeagueReward, 0, len(ev.Players))
	for i, player := range ev.Players {
		walletStr := player.Hex()
		walletKey := strings.ToLower(walletStr)

		userID, userOK := walletToUser[walletKey]
		if !userOK {
			// Refuse to insert a partial reward set — once any league_rewards row exists,
			// ExistsByLeagueID short-circuits the next pass and the missing player would
			// be permanently locked out. Returning an error makes the subscription retry
			// (5s reconnect loop in syncBlockchainEvents) until the participant row is
			// reconciled. Loud is better than silent for financial settlement.
			return fmt.Errorf("PrizeDistributed wallet %s in league %s has no participant row — refusing to insert partial rewards", walletStr, league.ID)
		}
		bpsValue, bpsOK := walletToBps[walletKey]
		if !bpsOK {
			return fmt.Errorf("PrizeDistributed wallet %s in league %s has no leaderboard row — refusing to insert partial rewards", walletStr, league.ID)
		}

		rows = append(rows, models.LeagueReward{
			LeagueID:       league.ID,
			UserID:         userID,
			WalletAddress:  wallet.Normalize(walletStr),
			AmountBps:      bpsValue,
			AmountUSDT:     ev.Amounts[i].String(),
			Claimed:        false,
			BlockNumber:    &rewardBlock,
			GatewayAddress: &rewardGateway,
		})
	}

	if len(rows) == 0 {
		logf("No reward rows to insert for league %s (event had %d players but none matched local state)\n", league.ID, len(ev.Players))
		return nil
	}

	// Exactly-once core (F-1/F-2): the inbox marker and the reward rows commit in
	// ONE transaction. The ExistsByLeagueID pre-check above already absorbs
	// replays; the marker makes the reward write itself atomic with its
	// processed-record, so a crash can't leave rewards without the marker (or the
	// reverse). On the rare replay that reaches here with the marker already set,
	// skip the insert and the notifications (already sent on first processing).
	skipped, err := processOnce(ctx, s, eventMarker(ev.Raw.BlockNumber, ev.Raw.TxHash.Hex(), ev.Raw.Index, "PrizeDistributed"), func(tx store.Store) error {
		return tx.Reward().CreateBulk(ctx, rows)
	})
	if err != nil {
		return fmt.Errorf("storing rewards: %w", err)
	}
	if skipped {
		logf("Rewards already processed (inbox) for league %s — skipping (idempotent)\n", league.ID)
		return nil
	}

	// Issue #112: emit a league_completed notification for EVERY participant,
	// not just winners. Non-winners get payout_usdt="0" but still need to know
	// the league wrapped. Errors during emission are logged but do not roll
	// back the reward write — notifications are advisory, financial settlement
	// is authoritative.
	walletToPayout := make(map[string]string, len(ev.Players))
	for i, player := range ev.Players {
		walletToPayout[strings.ToLower(player.Hex())] = ev.Amounts[i].String()
	}
	leaderboardByUser := make(map[models.UserID]models.LeagueLeaderboard, len(leaderboard))
	for _, lb := range leaderboard {
		leaderboardByUser[lb.UserID] = lb
	}
	totalParticipants := len(leaderboard)
	for _, p := range participants {
		lb, ok := leaderboardByUser[p.UserID]
		if !ok {
			// Defensive — every participant should have a leaderboard row.
			logf("WARN: handlePrizeDistributed: no leaderboard row for user %s in league %s — skipping notification\n", p.UserID, league.ID)
			continue
		}
		payout, ok := walletToPayout[strings.ToLower(p.WalletAddress)]
		if !ok {
			payout = "0"
		}
		if err := notifications.EmitLeagueCompleted(ctx, s, Pusher, p.UserID, notifications.LeagueCompletedPayload{
			LeagueID:          league.ID,
			LeagueName:        league.Name,
			FinalRank:         lb.Rank,
			TotalParticipants: totalParticipants,
			PayoutUSDT:        payout,
			LpEarned:          lb.LpEarned,
		}); err != nil {
			logf("WARN: handlePrizeDistributed: emit league_completed user=%s league=%s: %v\n", p.UserID, league.ID, err)
		}
	}

	logf("Rewards stored for league %s (%d players, %d skipped)\n", league.ID, len(rows), len(ev.Players)-len(rows))
	return nil
}
