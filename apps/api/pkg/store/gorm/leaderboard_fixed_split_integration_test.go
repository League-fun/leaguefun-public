package gormstore_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestFinalizeLeagueCountsFixedSplitWinners(t *testing.T) {
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN to run the fixed-split finalization test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		ranks []int
		split pgarray.IntArray
		wins  int64
	}{
		{"boundary tie", []int{1, 2, 3, 3, 3}, pgarray.IntArray{5000, 3000, 2000}, 5},
		{"winner takes all", []int{1, 2}, pgarray.IntArray{10000}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			mode := models.SettlementModeMerkle
			now := time.Now().UTC()
			league := models.League{
				ID: uuid.New(), Name: "fixed-finalize-" + uuid.NewString()[:8], LeagueType: "scheduled",
				EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
				SupportedCoins: pgarray.StringArray{"bitcoin"}, DeploymentID: reviewedLocalDeployment,
				SettlementMode: &mode, FixedPrizeSplitBps: tc.split,
			}
			if err := db.Create(&league).Error; err != nil {
				t.Fatal(err)
			}
			userIDs := make([]models.UserID, len(tc.ranks))
			rows := make([]models.LeagueLeaderboard, len(tc.ranks))
			for i, rank := range tc.ranks {
				userIDs[i] = models.UserID("did:privy:fixed-finalize-" + uuid.NewString()[:12])
				if err := db.Create(&models.User{PrivyUserID: userIDs[i], Username: fmt.Sprintf("fixed-%d", i)}).Error; err != nil {
					t.Fatal(err)
				}
				rows[i] = models.LeagueLeaderboard{
					LeagueID: league.ID, UserID: userIDs[i], Rank: rank, WalletAddress: fmt.Sprintf("0x%040d", i+1),
				}
			}
			t.Cleanup(func() {
				db.Exec("DELETE FROM league_leaderboards WHERE league_id = ?", league.ID)
				db.Delete(&models.League{}, "id = ?", league.ID)
				db.Delete(&models.User{}, "privy_user_id IN ?", userIDs)
			})
			if err := st.Leaderboard().FinalizeLeague(ctx, league, rows); err != nil {
				t.Fatal(err)
			}
			var wins int64
			if err := db.Model(&models.User{}).Where("privy_user_id IN ?", userIDs).Select("coalesce(sum(leagues_won), 0)").Scan(&wins).Error; err != nil {
				t.Fatal(err)
			}
			if wins != tc.wins {
				t.Fatalf("leagues_won = %d, want %d", wins, tc.wins)
			}
		})
	}
}
