package main

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// settlementLeague finds the league row of a Base settlement event. The
// catch-up scan has already run the chunk's LeagueCreated events, so a missing
// or ambiguous row stays so, and the event is skipped rather than retried.
func settlementLeague(ctx context.Context, s store.Store, id *big.Int, event, txHash string) (models.League, bool, error) {
	league, err := s.League().GetByContractID(ctx, id.Uint64(), nil)
	switch {
	case err == nil:
		return league, true, nil
	case errors.Is(err, store.ErrAmbiguousContractID), s.IsErrNotFound(err):
		logf("WARN: %s for contract league %s matches no single league row: skipped (tx=%s)\n", event, id, txHash)
		return models.League{}, false, nil
	default:
		return models.League{}, false, fmt.Errorf("find league for contract id %s: %w", id, err)
	}
}

func handleLeagueCancelled(ctx context.Context, s store.Store, ev *gateway.GatewayLeagueCancelled) error {
	league, found, err := settlementLeague(ctx, s, ev.LeagueId, "LeagueCancelled", ev.Raw.TxHash.Hex())
	if err != nil || !found {
		return err
	}
	return recordCancelled(ctx, s, league, eventMarker(ev.Raw.BlockNumber, ev.Raw.TxHash.Hex(), ev.Raw.Index, "LeagueCancelled"))
}

func handleSettlementPublished(ctx context.Context, s store.Store, ev *gateway.GatewaySettlementPublished) error {
	txHash := ev.Raw.TxHash.Hex()
	league, found, err := settlementLeague(ctx, s, ev.LeagueId, "SettlementPublished", txHash)
	if err != nil || !found {
		return err
	}
	marker := eventMarker(ev.Raw.BlockNumber, txHash, ev.Raw.Index, "SettlementPublished")
	return recordPublished(ctx, s, league, ev.Root, ev.Refund, ev.Total.String(), ev.ListHash, marker)
}

func handleSettlementClaimed(ctx context.Context, s store.Store, ev *gateway.GatewaySettlementClaimed) error {
	txHash := ev.Raw.TxHash.Hex()
	league, found, err := settlementLeague(ctx, s, ev.LeagueId, "SettlementClaimed", txHash)
	if err != nil || !found {
		return err
	}
	if !ev.Index.IsUint64() {
		return fmt.Errorf("SettlementClaimed index %s does not fit a leaf index", ev.Index)
	}
	return recordClaimed(ctx, s, league, ev.Index.Uint64(), eventMarker(ev.Raw.BlockNumber, txHash, ev.Raw.Index, "SettlementClaimed"))
}

func recordCancelled(ctx context.Context, s store.Store, league models.League, marker models.ContractEvent) error {
	skipped, err := processOnce(ctx, s, marker, func(tx store.Store) error {
		return tx.Settlement().MarkCancelled(ctx, league.ID, time.Now().UTC())
	})
	if err == nil && !skipped {
		postDiscordCancelled(league)
	}
	return err
}

// recordPublished marks the stored list published. A root that differs from
// the stored list means the chain holds a list this server did not build,
// which only an operator can resolve.
func recordPublished(ctx context.Context, s store.Store, league models.League, root [32]byte, refund bool, total string, listHash [32]byte, marker models.ContractEvent) error {
	kind := models.SettlementKindPrize
	if refund {
		kind = models.SettlementKindRefund
	}
	matched := false
	skipped, err := processOnce(ctx, s, marker, func(tx store.Store) error {
		var markErr error
		matched, markErr = tx.Settlement().MarkPublished(ctx, league.ID, kind, root[:], total, listHash[:], marker.TxHash, time.Now().UTC())
		return markErr
	})
	if err != nil || skipped {
		return err
	}
	if !matched {
		// logErrorf also reports to Sentry once error forwarding is on.
		logErrorf("ERROR: league %s: published settlement metadata does not match the stored list (tx %s); remove the stored list, then cmd/restore-settlements restores the published one from its off-site file\n", league.ID, marker.TxHash)
		return nil
	}
	logf("Settlement published: league %s refund=%t (tx %s)\n", league.ID, refund, marker.TxHash)
	if refund {
		postDiscordCancelled(league)
	} else {
		emitMerkleLeagueCompleted(ctx, s, league)
	}
	return nil
}

func postDiscordCancelled(league models.League) {
	if DiscordBot == nil || league.DiscordChannelID == nil {
		return
	}
	msg := discord.Message{Skip: true}
	if TelegramWebAppURL != "" {
		msg = cancelledMessage(league, TelegramWebAppURL)
	}
	DiscordBot.Post(league.ID, "cancelled", 0, *league.DiscordChannelID, msg)
}

func recordClaimed(ctx context.Context, s store.Store, league models.League, index uint64, marker models.ContractEvent) error {
	matched := false
	_, err := processOnce(ctx, s, marker, func(tx store.Store) error {
		var markErr error
		matched, markErr = tx.Settlement().MarkClaimed(ctx, league.ID, index, marker.TxHash, time.Now().UTC())
		return markErr
	})
	if err == nil && !matched {
		logf("WARN: settlement claim of league %s leaf %d has no stored leaf (tx %s)\n", league.ID, index, marker.TxHash)
	}
	return err
}

// emitMerkleLeagueCompleted tells each participant their rank and prize. It is
// advisory, so a failure is logged and never undoes the publication.
func emitMerkleLeagueCompleted(ctx context.Context, s store.Store, league models.League) {
	leaves, err := s.Settlement().Leaves(ctx, league.ID)
	if err != nil {
		logf("WARN: league_completed for league %s: %v\n", league.ID, err)
		return
	}
	payout := map[string]*big.Int{}
	for _, leaf := range leaves {
		amount, _ := new(big.Int).SetString(leaf.Amount, 10)
		if payout[leaf.Account] == nil {
			payout[leaf.Account] = new(big.Int)
		}
		payout[leaf.Account].Add(payout[leaf.Account], amount)
	}
	leaderboard, err := s.Leaderboard().GetByLeagueID(ctx, league.ID)
	if err != nil {
		logf("WARN: league_completed for league %s: %v\n", league.ID, err)
		return
	}
	for _, row := range leaderboard {
		amount := "0"
		if paid := payout[settlementAccount(row.WalletAddress)]; paid != nil {
			amount = paid.String()
		}
		if err := notifications.EmitLeagueCompleted(ctx, s, Pusher, row.UserID, notifications.LeagueCompletedPayload{
			LeagueID: league.ID, LeagueName: league.Name, FinalRank: row.Rank, TotalParticipants: len(leaderboard),
			PayoutUSDT: amount, LpEarned: row.LpEarned,
		}); err != nil {
			logf("WARN: emit league_completed user=%s league=%s: %v\n", row.UserID, league.ID, err)
		}
	}
	postDiscordResult(ctx, s, league, leaderboard, payout)
}

func postDiscordResult(ctx context.Context, s store.Store, league models.League, leaderboard []models.LeagueLeaderboard, payout map[string]*big.Int) {
	if DiscordBot == nil || league.DiscordChannelID == nil {
		return
	}
	if TelegramWebAppURL == "" {
		DiscordBot.Post(league.ID, "result", 0, *league.DiscordChannelID, discord.Message{Skip: true})
		return
	}
	ids := make([]models.UserID, 0, len(leaderboard))
	for _, row := range leaderboard {
		if amount := payout[settlementAccount(row.WalletAddress)]; amount != nil && amount.Sign() > 0 {
			ids = append(ids, row.UserID)
		}
	}
	users, err := s.User().GetByPrivyIDs(ctx, ids)
	if err != nil {
		logf("WARN: discord result names for league %s: %v\n", league.ID, err)
		return
	}
	winners := make([]prizeRow, 0, len(ids))
	for _, row := range leaderboard {
		amount := payout[settlementAccount(row.WalletAddress)]
		if amount == nil || amount.Sign() <= 0 {
			continue
		}
		name := users[row.UserID].Username
		if name == "" {
			name = "Player"
		}
		winners = append(winners, prizeRow{DisplayName: name, Rank: row.Rank, AmountAtomic: amount.String()})
	}
	DiscordBot.Post(league.ID, "result", 0, *league.DiscordChannelID, resultMessage(league, winners, TelegramWebAppURL))
}

// settlementAccount is a wallet as settlement_leaves stores it: an EVM address
// in lowercase, a base58 Solana key unchanged.
func settlementAccount(wallet string) string {
	if strings.HasPrefix(wallet, "0x") {
		return strings.ToLower(wallet)
	}
	return wallet
}
