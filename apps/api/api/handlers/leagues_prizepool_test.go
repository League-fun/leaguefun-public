package handlers

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// TestBuildLeagueResponseCarriesPrizePool pins the public response's
// prize_pool to the league row's authoritative net pool. The card reads this
// field first and falls back to the entry-fee estimate only when it is
// "0"/"" — a response that dropped it would silently reprice every card to
// the estimate.
func TestBuildLeagueResponseCarriesPrizePool(t *testing.T) {
	app := &App{}
	league := models.League{PrizePool: "38000000"}
	got := app.buildLeagueResponse(league, 8)
	if got.PrizePool != "38000000" {
		t.Fatalf("buildLeagueResponse PrizePool = %q, want %q", got.PrizePool, "38000000")
	}

	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("marshal LeagueResponse: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal LeagueResponse: %v", err)
	}
	if decoded["prize_pool"] != "38000000" {
		t.Fatalf("LeagueResponse JSON prize_pool = %v, want %q", decoded["prize_pool"], "38000000")
	}
}

// A cancelled league says so, so its pages can point to the refund.
func TestBuildLeagueResponseCarriesCancelledAt(t *testing.T) {
	app := &App{}
	at := time.Date(2026, 9, 28, 12, 0, 0, 0, time.UTC)
	if got := app.buildLeagueResponse(models.League{CancelledAt: &at}, 0); got.CancelledAt == nil || !got.CancelledAt.Equal(at) {
		t.Fatalf("cancelled_at = %v", got.CancelledAt)
	}
	if got := app.buildLeagueResponse(models.League{}, 0); got.CancelledAt != nil {
		t.Fatalf("a live league carries cancelled_at %v", got.CancelledAt)
	}
}

func TestBuildLeagueResponseCarriesTheNormalizedPrizeShape(t *testing.T) {
	app := &App{}
	plain := app.buildLeagueResponse(models.League{}, 0)
	if plain.WinnerShareBps != 3000 || plain.FixedPrizeSplitBps == nil || len(plain.FixedPrizeSplitBps) != 0 {
		t.Fatalf("default shape = %d %v, want 3000 and []", plain.WinnerShareBps, plain.FixedPrizeSplitBps)
	}
	fixed := app.buildLeagueResponse(models.League{
		WinnerShareBps: 5000, FixedPrizeSplitBps: pgarray.IntArray{10000, 1, 1},
	}, 0)
	if fixed.WinnerShareBps != 5000 || !reflect.DeepEqual(fixed.FixedPrizeSplitBps, []int{9800, 100, 100}) {
		t.Fatalf("fixed shape = %d %v", fixed.WinnerShareBps, fixed.FixedPrizeSplitBps)
	}
}
