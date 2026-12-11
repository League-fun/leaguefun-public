package leaderboard

import (
	"sort"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

func TestCollectCoinIDs_DedupesCaptainAndPlayers(t *testing.T) {
	participants := []models.LeagueParticipant{
		{Captain: "btc", Players: pgarray.StringArray{"eth", "sol", "ada", "dot"}},
		// Overlaps the first team on btc/eth; adds bnb/xrp.
		{Captain: "eth", Players: pgarray.StringArray{"btc", "bnb", "xrp", "sol"}},
	}

	got := CollectCoinIDs(participants)
	sort.Strings(got)

	want := []models.CoinID{"ada", "bnb", "btc", "dot", "eth", "sol", "xrp"}
	if len(got) != len(want) {
		t.Fatalf("CollectCoinIDs returned %d ids %v; want %d %v", len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("CollectCoinIDs[%d] = %q; want %q (full: %v)", i, got[i], want[i], got)
		}
	}
}

func TestCollectCoinIDs_IncludesSwappedCoins(t *testing.T) {
	// A starter benched by a swap scored a segment before it left; its
	// baseline must be fetched or that segment reads as zero. A reserve that
	// never took the field (xrp) is named by no event and is not fetched.
	events := `[{"slot":"players[0]","incoming_coin":"dot","incoming_baseline_price":1,"outgoing_coin":"pepe","outgoing_close_price":1,"occurred_at":"2026-09-06T12:00:00Z"}]`
	participants := []models.LeagueParticipant{
		{Captain: "btc", Players: pgarray.StringArray{"dot", "sol", "ada", "eth"}, Reserves: pgarray.StringArray{"pepe", "xrp"}, SwapEvents: events},
		{Captain: "eth", Players: pgarray.StringArray{"btc", "sol", "ada", "dot"}, SwapEvents: "not json"},
	}

	got := CollectCoinIDs(participants)
	sort.Strings(got)

	want := []models.CoinID{"ada", "btc", "dot", "eth", "pepe", "sol"}
	if len(got) != len(want) {
		t.Fatalf("CollectCoinIDs returned %d ids %v; want %d %v", len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("CollectCoinIDs[%d] = %q; want %q (full: %v)", i, got[i], want[i], got)
		}
	}
}

func TestCollectCoinIDs_Empty(t *testing.T) {
	if got := CollectCoinIDs(nil); len(got) != 0 {
		t.Errorf("CollectCoinIDs(nil) = %v; want empty", got)
	}
}

func TestCollectCoinIDs_CorruptSwapEventsStillYieldsTheStarters(t *testing.T) {
	participants := []models.LeagueParticipant{
		{Captain: "btc", Players: pgarray.StringArray{"eth"}, SwapEvents: `{not json`},
	}
	got := CollectCoinIDs(participants)
	sort.Strings(got)
	if len(got) != 2 || got[0] != "btc" || got[1] != "eth" {
		t.Errorf("CollectCoinIDs with corrupt swap_events = %v; want [btc eth]", got)
	}
}

// One malformed event naming "" would otherwise put the empty id into every
// snapshot query the league makes.
func TestCollectCoinIDs_DropsTheEmptyID(t *testing.T) {
	events := `[{"slot":"players[0]","incoming_coin":"","outgoing_coin":"eth","occurred_at":"2024-01-01T00:00:00Z"}]`
	participants := []models.LeagueParticipant{
		{Captain: "btc", Players: pgarray.StringArray{"eth", "", "ada", "dot"}, SwapEvents: events},
	}

	for _, id := range CollectCoinIDs(participants) {
		if id == "" {
			t.Fatalf("CollectCoinIDs returned the empty id: %v", CollectCoinIDs(participants))
		}
	}
}

// A participant the league no longer lists is scored from the match row alone,
// so the row's coins must be priced. The roster's coins stay in the set.
func TestCollectResolutionCoinIDs_UnionsTheFrozenRows(t *testing.T) {
	participants := []models.LeagueParticipant{
		{Captain: "btc", Players: pgarray.StringArray{"eth", "sol", "ada", "dot"}},
	}
	rows := []models.MatchParticipant{
		{Captain: "btc", Players: pgarray.StringArray{"eth", "sol", "ada", "dot"}},
		{Captain: "gonecap", Players: pgarray.StringArray{"gone1", "", "gone3", "gone4"}},
	}

	got := CollectResolutionCoinIDs(participants, rows)
	sort.Strings(got)

	want := []models.CoinID{"ada", "btc", "dot", "eth", "gone1", "gone3", "gone4", "gonecap", "sol"}
	if len(got) != len(want) {
		t.Fatalf("CollectResolutionCoinIDs returned %d ids %v; want %d %v", len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("CollectResolutionCoinIDs[%d] = %q; want %q (full: %v)", i, got[i], want[i], got)
		}
	}
}
