package handlers

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestPreviewXP(t *testing.T) {
	end := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	before := end.Add(-time.Hour)
	expert := models.BadgeTierExpert
	user := models.User{ClaimedBadge: &expert, ClaimedAt: &before}
	paid := models.League{LeagueType: "scheduled", EntryFee: 500, EndTime: end}
	free := models.League{LeagueType: "scheduled", EntryFee: 0, EndTime: end}
	custom := models.League{LeagueType: "custom", EntryFee: 500, EndTime: end}
	after := end.Add(time.Minute)

	if xp, m := previewXP(paid, user, 100, after); xp == nil || *xp != 140 || *m != 1.4 {
		t.Errorf("paid league: xp %v, multiplier %v; want 140 at 1.4", xp, m)
	}
	// A free league ended but not finalized yet previews x1.0, as it will pay.
	if xp, m := previewXP(free, user, 100, after); xp == nil || *xp != 100 || *m != 1 {
		t.Errorf("free league: xp %v, multiplier %v; want 100 at 1", xp, m)
	}
	banned := user
	banned.XPBannedAt = &before
	if xp, _ := previewXP(paid, banned, 100, after); xp == nil || *xp != 0 {
		t.Errorf("banned player: xp %v; want 0", xp)
	}
	if xp, _ := previewXP(paid, user, -5, after); xp == nil || *xp != 0 {
		t.Errorf("negative LP: xp %v; want 0", xp)
	}
	if xp, m := previewXP(paid, user, 100, before); xp != nil || m != nil {
		t.Errorf("running league: xp %v, multiplier %v; want nil", xp, m)
	}
	if xp, _ := previewXP(custom, user, 100, after); xp != nil {
		t.Errorf("custom league: xp %v; want nil", xp)
	}
	// A PRO grant after the end keeps the earlier badge's time in
	// badge_since (docs/DECISIONS.md, 2026-11-27).
	pro := models.BadgeTierPro
	granted := models.User{ClaimedBadge: &pro, ClaimedAt: &after, BadgeSince: &before}
	if xp, m := previewXP(paid, granted, 100, after); xp == nil || *xp != 200 || *m != 2 {
		t.Errorf("PRO granted after the end: xp %v, multiplier %v; want 200 at 2", xp, m)
	}
}
