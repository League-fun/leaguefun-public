package distribution

import (
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestOnChainRowsDropBotsAndRerank(t *testing.T) {
	bot1, bot2 := models.NewBotUserID(), models.NewBotUserID()
	rows := []models.LeagueLeaderboard{
		{UserID: bot1, Rank: 1},
		{UserID: "did:privy:a", Rank: 2},
		{UserID: "did:privy:b", Rank: 2},
		{UserID: bot2, Rank: 4},
		{UserID: "did:privy:c", Rank: 5},
	}
	got := OnChainRows(rows)
	want := []struct {
		user models.UserID
		rank int
	}{{"did:privy:a", 1}, {"did:privy:b", 1}, {"did:privy:c", 3}}
	if len(got) != len(want) {
		t.Fatalf("got %d rows, want %d", len(got), len(want))
	}
	for i, w := range want {
		if got[i].UserID != w.user || got[i].Rank != w.rank {
			t.Errorf("row %d = %s rank %d, want %s rank %d", i, got[i].UserID, got[i].Rank, w.user, w.rank)
		}
	}
	if rows[1].Rank != 2 {
		t.Error("OnChainRows changed its input")
	}
}

func TestOnChainRowsWithOnlyBotsIsEmpty(t *testing.T) {
	if got := OnChainRows([]models.LeagueLeaderboard{{UserID: models.NewBotUserID(), Rank: 1}}); len(got) != 0 {
		t.Fatalf("got %d rows, want 0", len(got))
	}
}
