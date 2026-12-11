package badges

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestLeagueMultiplier(t *testing.T) {
	end := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	before, after := end.Add(-time.Hour), end.Add(time.Hour)
	pro := models.BadgeTierPro
	paid := models.League{EntryFee: 100, EndTime: end}
	free := models.League{EntryFee: 0, EndTime: end}
	for _, tc := range []struct {
		name      string
		league    models.League
		tier      *models.BadgeTier
		claimedAt *time.Time
		want      float64
	}{
		{"paid league, badge claimed before the end", paid, &pro, &before, 2.0},
		{"paid league, badge claimed at the end", paid, &pro, &end, 1.0},
		{"paid league, badge claimed after the end", paid, &pro, &after, 1.0},
		{"paid league, no badge", paid, nil, nil, 1.0},
		{"free league ignores the badge", free, &pro, &before, 1.0},
	} {
		if got := LeagueMultiplier(tc.league, tc.tier, tc.claimedAt); got != tc.want {
			t.Errorf("%s: multiplier = %v, want %v", tc.name, got, tc.want)
		}
	}
}
