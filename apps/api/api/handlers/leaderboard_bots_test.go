package handlers

import (
	"testing"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// A sponsor can fund an XP-only league after its bots joined. The payout
// skips bots, so the board must too: a bot on top shows 0, and the first real
// player shows the first prize.
func TestLeaderboardPayoutsSkipABotWinner(t *testing.T) {
	league := models.League{
		ID:                 uuid.New(),
		PrizePool:          "1000000",
		FixedPrizeSplitBps: pgarray.IntArray{10000},
	}
	bot := models.NewBotUserID()
	rows := []models.LeagueLeaderboard{
		{UserID: bot, Rank: 1},
		{UserID: "did:privy:real", Rank: 2},
	}
	app := &App{TokenDecimals: 6}
	got := app.payoutPreviewSkippingBots(league, rows)
	if len(got) != 2 || got[0] != "0" || got[1] != "1000000" {
		t.Fatalf("payouts = %v, want [0 1000000]", got)
	}
}
