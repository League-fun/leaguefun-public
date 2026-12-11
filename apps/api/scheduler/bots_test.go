package main

import (
	"context"
	"math/big"
	"testing"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// A bot that tops the table takes no prize leaf: the first real player is
// paid as rank 1.
func TestPrizeRowsSkipABotWinner(t *testing.T) {
	league := models.League{ID: uuid.New(), FixedPrizeSplitBps: pgarray.IntArray{10000}}
	bot := models.NewBotUserID()
	fs := newFakeStore()
	fs.leaderboards[league.ID] = []models.LeagueLeaderboard{
		{LeagueID: league.ID, UserID: bot, Rank: 1, WalletAddress: models.BotWalletAddress(bot)},
		{LeagueID: league.ID, UserID: "did:privy:real", Rank: 2, WalletAddress: "0x0000000000000000000000000000000000000002"},
	}
	rows, err := prizeRows(context.Background(), fs, league, big.NewInt(1_000_000), 0, baseRow)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d, want 1", len(rows))
	}
	if rows[0].Text != "0x0000000000000000000000000000000000000002" {
		t.Errorf("paid %s, want the real player", rows[0].Text)
	}
	if rows[0].Amount.Cmp(big.NewInt(1_000_000)) != 0 {
		t.Errorf("paid %s, want the whole pool", rows[0].Amount)
	}
}

func TestBotWalletAddressIsAStableAddress(t *testing.T) {
	id := models.NewBotUserID()
	a := models.BotWalletAddress(id)
	if a != models.BotWalletAddress(id) {
		t.Fatal("BotWalletAddress is not stable")
	}
	if len(a) != 42 || a[:2] != "0x" {
		t.Fatalf("BotWalletAddress = %q, want a 0x address", a)
	}
	if a == models.BotWalletAddress(models.NewBotUserID()) {
		t.Fatal("two bots share an address")
	}
}
