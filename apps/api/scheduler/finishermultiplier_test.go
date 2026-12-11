package main

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// The finalize pass reads badge_since before claimed_at: a PRO grant after a
// league ended keeps the earlier badge's time there (docs/DECISIONS.md,
// 2026-11-27).
func TestFinisherMultiplierReadsBadgeSince(t *testing.T) {
	end := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	before, after := end.Add(-time.Hour), end.Add(time.Minute)
	pro := models.BadgeTierPro
	paid := models.League{EntryFee: 500, EndTime: end}

	granted := store.ClaimedBadgeRow{ClaimedBadge: &pro, ClaimedAt: &after, BadgeSince: &before}
	if m := finisherMultiplier(paid, granted); m != badges.MultiplierPro {
		t.Errorf("PRO granted over an earlier badge: multiplier %v, want %v", m, badges.MultiplierPro)
	}
	late := store.ClaimedBadgeRow{ClaimedBadge: &pro, ClaimedAt: &after}
	if m := finisherMultiplier(paid, late); m != 1 {
		t.Errorf("badge claimed after the end: multiplier %v, want 1", m)
	}
}
