package leaderboard

import (
	"encoding/json"
	"math"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// --- CalculateScore dispatch + v1 tests ---

// approxEqual returns true if a and b are within 1e-9 of each other.
func approxEqual(a, b float64) bool {
	return math.Abs(a-b) < 1e-9
}

// newPart builds a 5-coin participation for tests.
func newPart(scoringVersion int16, captain models.CoinID, players [4]models.CoinID, swapEvents string) models.LeagueParticipant {
	return models.LeagueParticipant{
		UserID:         "u1",
		Captain:        captain,
		Players:        []string{string(players[0]), string(players[1]), string(players[2]), string(players[3])},
		Reserves:       []string{},
		ScoringVersion: scoringVersion,
		SwapEvents:     swapEvents,
	}
}

func snap(value float64) models.CoinSnapshot {
	return models.CoinSnapshot{CoinValue: value}
}

// TestCalculateScoreV1_RegressionFiveCoins verifies the v1 formula:
//
//	captain doubled: 2 * (cur-base)/base
//	players: sum of (cur-base)/base
//	normalization: total / (1 + len(players)) = total / 5
//
// With baselines all=100 and currents all=110 (10% gain across the board):
//
//	captain contribution: 2 * 0.10 = 0.20
//	players contribution: 4 * 0.10 = 0.40
//	total = 0.60; normalized = 0.60 / 5 = 0.12
func TestCalculateScoreV1_RegressionFiveCoins(t *testing.T) {
	p := newPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	got := calculateScoreV1(p, baseline, current)
	want := 0.12
	if !approxEqual(got, want) {
		t.Errorf("calculateScoreV1 regression = %v; want %v", got, want)
	}
}

// TestCalculateScore_DispatchesOnVersion verifies the dispatcher sends
// ScoringVersion 0 and 1 to V1 and >=2 to V2. With no swap events V2 equals
// V1, so all three cases produce identical output.
func TestCalculateScore_DispatchesOnVersion(t *testing.T) {
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	cases := []struct {
		name           string
		scoringVersion int16
	}{
		{"ZeroDefaultsToV1", 0},
		{"ExplicitV1", 1},
		{"V2", 2},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := newPart(tc.scoringVersion, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
			got := CalculateScore(p, time.Time{}, time.Time{}, baseline, current)
			if !approxEqual(got, 0.12) {
				t.Errorf("CalculateScore(version=%d) = %v; want 0.12", tc.scoringVersion, got)
			}
		})
	}
}

// --- calculateScoreV2 coverage tests ---

// eventsJSON marshals a SwapEvent slice into the JSONB string the model uses.
func eventsJSON(t *testing.T, evs []models.SwapEvent) string {
	t.Helper()
	b, err := json.Marshal(evs)
	if err != nil {
		t.Fatalf("marshal events: %v", err)
	}
	return string(b)
}

// TestCalculateScoreV2_NoEventsMatchesV1:
// V2 with empty SwapEvents must equal V1 exactly given identical inputs.
func TestCalculateScoreV2_NoEventsMatchesV1(t *testing.T) {
	p := newPart(2, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	gotV2 := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	// Re-issue with version=1 to force V1 explicitly.
	pV1 := p
	pV1.ScoringVersion = 1
	gotV1 := calculateScoreV1(pV1, baseline, current)
	if !approxEqual(gotV1, gotV2) {
		t.Errorf("V2 with no events = %v; V1 = %v; diff = %v", gotV2, gotV1, gotV2-gotV1)
	}
	if !approxEqual(gotV2, 0.12) {
		t.Errorf("V2 no-events score = %v; want 0.12", gotV2)
	}
}

// TestCalculateScoreV2_ReservePromotionScoresPostPromotionOnly:
// The exploit: a Reserves coin whose price went up while benched is promoted into players[0]
// and (under v1) would score full league-baseline-to-end. Under v2, it scores only the
// post-promotion segment. The OUTGOING coin (ethereum, demoted to reserves) keeps its
// pre-swap segment via OutgoingClosePrice.
func TestCalculateScoreV2_ReservePromotionScoresPostPromotionOnly(t *testing.T) {
	// Final state: captain=btc, players=[polkadot, sol, ada, xrp].
	// History: at swap-time T, ethereum (then in players[0]) was at 108 and was demoted
	// to reserves; polkadot (then in reserves at 200) was promoted into players[0].
	events := []models.SwapEvent{
		{
			Slot:                  "players[0]",
			IncomingCoinID:        "polkadot",
			IncomingBaselinePrice: 200,
			OutgoingCoinID:        "ethereum",
			OutgoingClosePrice:    108,
			OccurredAt:            time.Unix(1_700_000_000, 0),
		},
	}
	p := newPart(2, "btc", [4]models.CoinID{"polkadot", "sol", "ada", "xrp"}, eventsJSON(t, events))
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "ethereum": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100), "polkadot": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110), "polkadot": snap(220),
		// ethereum's current price irrelevant — it's in reserves, not scored
	}

	// Expected calculation:
	//   captain slot (btc, no events): seg = (110-100)/100 = 0.10; ×2 = 0.20
	//   players[0] (polkadot final, 1 event):
	//     seg 0 (ethereum): (108-100)/100 = 0.08
	//     seg 1 (polkadot, final live): (220-200)/200 = 0.10
	//     slot total = 0.18
	//   players[1..3] (sol/ada/xrp): (110-100)/100 = 0.10 each → 0.30
	//   grand total = 0.20 + 0.18 + 0.30 = 0.68; normalized = 0.68/5 = 0.136
	got := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	want := 0.136
	if !approxEqual(got, want) {
		t.Errorf("V2 reserve-promotion score = %v; want %v", got, want)
	}

	// Sanity: V1 (the exploit) would produce 0.34. Confirm V2's improvement.
	pV1 := p
	pV1.ScoringVersion = 1
	// V1 needs ethereum in current (its V1 path scores all 4 player coins at end-of-league);
	// simulate by giving ethereum its current value as if still in players[0].
	currentForV1 := map[models.CoinID]models.CoinSnapshot{}
	for k, v := range current {
		currentForV1[k] = v
	}
	currentForV1["ethereum"] = snap(108) // doesn't matter — ethereum isn't in pV1.Players any more
	gotV1 := calculateScoreV1(pV1, baseline, currentForV1)
	if gotV1 <= got {
		t.Errorf("expected V1 (exploit) score > V2 score; got V1=%v V2=%v", gotV1, got)
	}
}

// TestCalculateScoreV2_CaptainRedesignationPerSegmentDoubling:
// Captain↔player redesignation with no coin movement: 2 events sharing one timestamp.
// The captain SLOT has its own segment timeline (bitcoin pre-swap, ethereum post-swap),
// and ALL captain-slot segments are ×2'd. Locks the per-segment captain weighting.
func TestCalculateScoreV2_CaptainRedesignationPerSegmentDoubling(t *testing.T) {
	T := time.Unix(1_700_000_000, 0)
	events := []models.SwapEvent{
		{
			Slot: "captain", IncomingCoinID: "ethereum", IncomingBaselinePrice: 130,
			OutgoingCoinID: "bitcoin", OutgoingClosePrice: 115, OccurredAt: T,
		},
		{
			Slot: "players[0]", IncomingCoinID: "bitcoin", IncomingBaselinePrice: 115,
			OutgoingCoinID: "ethereum", OutgoingClosePrice: 130, OccurredAt: T,
		},
	}
	p := newPart(2, "ethereum", [4]models.CoinID{"bitcoin", "sol", "ada", "xrp"}, eventsJSON(t, events))
	baseline := map[models.CoinID]models.CoinSnapshot{
		"bitcoin": snap(100), "ethereum": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"bitcoin": snap(120), "ethereum": snap(140), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}

	got := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	want := (2*(0.15+(140.0-130.0)/130.0) + (0.30 + (120.0-115.0)/115.0) + 0.30) / 5.0
	if !approxEqual(got, want) {
		t.Errorf("V2 captain-redesignation score = %v; want %v", got, want)
	}
}

// TestCalculateScoreV2_CoordinatedSwapDeterministicAcrossOrder:
// Coordinated multi-coin swap creates events sharing one OccurredAt timestamp.
// V2 must produce the same score regardless of array order (because grouping by slot
// makes intra-array order irrelevant — and stable sort by OccurredAt preserves
// determinism for events at the same instant).
func TestCalculateScoreV2_CoordinatedSwapDeterministicAcrossOrder(t *testing.T) {
	T := time.Unix(1_700_000_000, 0)
	forward := []models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "ethereum", IncomingBaselinePrice: 130, OutgoingCoinID: "bitcoin", OutgoingClosePrice: 115, OccurredAt: T},
		{Slot: "players[0]", IncomingCoinID: "bitcoin", IncomingBaselinePrice: 115, OutgoingCoinID: "ethereum", OutgoingClosePrice: 130, OccurredAt: T},
	}
	reverse := []models.SwapEvent{forward[1], forward[0]}

	baseline := map[models.CoinID]models.CoinSnapshot{
		"bitcoin": snap(100), "ethereum": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"bitcoin": snap(120), "ethereum": snap(140), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	pFwd := newPart(2, "ethereum", [4]models.CoinID{"bitcoin", "sol", "ada", "xrp"}, eventsJSON(t, forward))
	pRev := newPart(2, "ethereum", [4]models.CoinID{"bitcoin", "sol", "ada", "xrp"}, eventsJSON(t, reverse))

	gotFwd := calculateScoreV2(pFwd, time.Time{}, time.Time{}, baseline, current)
	gotRev := calculateScoreV2(pRev, time.Time{}, time.Time{}, baseline, current)
	if !approxEqual(gotFwd, gotRev) {
		t.Errorf("V2 coordinated-swap order-dependence: forward=%v reverse=%v", gotFwd, gotRev)
	}
}

// --- zero/missing baseline must not produce NaN/Inf ---

// TestCalculateScoreV1_ZeroBaseline_NoNaN ensures that when a coin's baseline
// snapshot is absent from the map (CoinValue==0 — GetClosestAtOrBefore found
// nothing at or before league StartTime) calculateScoreV1 returns a finite
// value instead of NaN or ±Inf. encoding/json rejects NaN/Inf, which would
// 500 teams/me.
func TestCalculateScoreV1_ZeroBaseline_NoNaN(t *testing.T) {
	p := newPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	// baseline has no entry for btc → zero-value CoinSnapshot (CoinValue==0)
	baseline := map[models.CoinID]models.CoinSnapshot{
		"eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	got := calculateScoreV1(p, baseline, current)
	if math.IsNaN(got) || math.IsInf(got, 0) {
		t.Errorf("calculateScoreV1 with zero baseline returned non-finite: %v", got)
	}
}

// TestCalculateScoreV2_ZeroBaseline_NoNaN ensures the same guarantee for
// the no-events branch of calculateScoreV2.
func TestCalculateScoreV2_ZeroBaseline_NoNaN(t *testing.T) {
	p := newPart(2, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	// btc absent from baseline → CoinValue==0 in the no-events branch
	baseline := map[models.CoinID]models.CoinSnapshot{
		"eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	got := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	if math.IsNaN(got) || math.IsInf(got, 0) {
		t.Errorf("calculateScoreV2 (no events) with zero baseline returned non-finite: %v", got)
	}
}

// TestCalculateScoreV1_BothZero_NoNaN covers the case where a coin is absent
// from BOTH baseline and current (0/0 = NaN without the guard).
func TestCalculateScoreV1_BothZero_NoNaN(t *testing.T) {
	p := newPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	// btc missing from both maps → 0/0 is the NaN source
	baseline := map[models.CoinID]models.CoinSnapshot{
		"eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	got := calculateScoreV1(p, baseline, current)
	if math.IsNaN(got) || math.IsInf(got, 0) {
		t.Errorf("calculateScoreV1 with both-zero baseline+current returned non-finite: %v", got)
	}
}

// --- Up/Down direction (docs/DECISIONS.md, 2026-09-06) ---
//
// A coin in ShortCoins is a Down position and scores (base-cur)/base. Every
// other coin is Up and scores as before. The captain doubles a Down slot too.
// These tests pin the sign in BOTH versions, because two paths reach v1 with a
// non-empty set: v2's fallback on a corrupt swap_events column, which is live,
// and resolveRound's scoringRow, which rebuilds a participant from the match
// row with no ScoringVersion and is defensive.

// shortPart is newPart plus a short-coin set.
func shortPart(scoringVersion int16, captain models.CoinID, players [4]models.CoinID, swapEvents string, short ...models.CoinID) models.LeagueParticipant {
	p := newPart(scoringVersion, captain, players, swapEvents)
	p.ShortCoins = models.NormalizeShortCoins(short)
	return p
}

// A Down captain on a FALLING price earns the mirror of an Up captain on a
// rising one — and it is doubled, like every captain slot.
func TestCalculateScoreV1_ShortCaptainScoresTheMirror(t *testing.T) {
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	// Only the captain moves, and it FALLS 20%.
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(80), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}

	long := newPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
	short := shortPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "", "btc")

	gotLong := calculateScoreV1(long, baseline, current)
	gotShort := calculateScoreV1(short, baseline, current)

	// Up: 2 * -0.20 / 5 = -0.08. Down: 2 * +0.20 / 5 = +0.08.
	if !approxEqual(gotLong, -0.08) {
		t.Errorf("Up captain on a 20%% fall = %v; want -0.08", gotLong)
	}
	if !approxEqual(gotShort, 0.08) {
		t.Errorf("Down captain on a 20%% fall = %v; want +0.08", gotShort)
	}
}

// A mixed team signs each coin on its own. Only the listed coins flip.
func TestCalculateScoreV1_MixedTeamSignsEachCoinSeparately(t *testing.T) {
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(80), "eth": snap(90), "sol": snap(110), "ada": snap(100), "xrp": snap(100),
	}
	// btc (captain) and eth are Down; sol, ada, xrp are Up.
	p := shortPart(1, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "", "btc", "eth")

	got := calculateScoreV1(p, baseline, current)
	// captain btc Down: 2 * +0.20 = 0.40
	// eth Down:  +0.10
	// sol Up:    +0.10
	// ada/xrp:    0
	// total 0.60 / 5 = 0.12
	if !approxEqual(got, 0.12) {
		t.Errorf("mixed-direction team = %v; want 0.12", got)
	}
}

// A missing baseline still contributes 0, with or without a direction — the
// sign must not turn a guarded zero into a NaN or a -0 that reads as a loss.
func TestCalculateScore_ShortWithMissingBaselineStillZero(t *testing.T) {
	// btc absent from baseline → CoinValue == 0.
	baseline := map[models.CoinID]models.CoinSnapshot{
		"eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	for _, version := range []int16{1, 2} {
		p := shortPart(version, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "", "btc")
		got := CalculateScore(p, time.Time{}, time.Time{}, baseline, current)
		if math.IsNaN(got) || math.IsInf(got, 0) {
			t.Fatalf("v%d short with a missing baseline returned non-finite: %v", version, got)
		}
		if !approxEqual(got, 0) {
			t.Errorf("v%d short with a missing baseline = %v; want 0", version, got)
		}
	}
}

// v2 signs EVERY segment by the coin that occupies it. This team swaps a coin
// out of players[0] mid-league; the outgoing coin is Down and the incoming one
// is Up, so one slot carries both signs.
func TestCalculateScoreV2_SignsEachSwapSegmentByItsOwnCoin(t *testing.T) {
	events := []models.SwapEvent{
		{
			Slot:                  "players[0]",
			IncomingCoinID:        "polkadot",
			IncomingBaselinePrice: 200,
			OutgoingCoinID:        "ethereum",
			OutgoingClosePrice:    90, // ethereum fell 10% before leaving
			OccurredAt:            time.Unix(1_700_000_000, 0),
		},
	}
	// ethereum is Down (and no longer on the team); polkadot is Up.
	p := shortPart(2, "btc", [4]models.CoinID{"polkadot", "sol", "ada", "xrp"}, eventsJSON(t, events), "ethereum")
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "ethereum": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100), "polkadot": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110), "polkadot": snap(220),
	}

	got := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	// captain btc Up: 2 * 0.10 = 0.20
	// players[0] seg 0 (ethereum, Down): -((90-100)/100) = +0.10
	// players[0] seg 1 (polkadot, Up):    (220-200)/200  = +0.10
	// players[1..3] Up: 0.10 each = 0.30
	// total 0.70 / 5 = 0.14
	if !approxEqual(got, 0.14) {
		t.Errorf("v2 mixed-direction swap = %v; want 0.14", got)
	}
}

// The captain slot doubles a Down segment on BOTH sides of a redesignation.
func TestCalculateScoreV2_ShortCaptainSegmentsAreDoubled(t *testing.T) {
	T := time.Unix(1_700_000_000, 0)
	events := []models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "ethereum", IncomingBaselinePrice: 100, OutgoingCoinID: "bitcoin", OutgoingClosePrice: 90, OccurredAt: T},
		{Slot: "players[0]", IncomingCoinID: "bitcoin", IncomingBaselinePrice: 90, OutgoingCoinID: "ethereum", OutgoingClosePrice: 100, OccurredAt: T},
	}
	// Both coins that pass through the captain slot are Down.
	p := shortPart(2, "ethereum", [4]models.CoinID{"bitcoin", "sol", "ada", "xrp"}, eventsJSON(t, events), "bitcoin", "ethereum")
	baseline := map[models.CoinID]models.CoinSnapshot{
		"bitcoin": snap(100), "ethereum": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"bitcoin": snap(90), "ethereum": snap(80), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}

	got := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	// captain seg 0 (bitcoin Down, 100→90): +0.10, doubled = 0.20
	// captain seg 1 (ethereum Down, 100→80): +0.20, doubled = 0.40
	// players[0] seg 0 (ethereum Down, 100→100): 0
	// players[0] seg 1 (bitcoin Down, 90→90): 0
	// players[1..3] Up flat: 0
	// total 0.60 / 5 = 0.12
	if !approxEqual(got, 0.12) {
		t.Errorf("v2 doubled Down captain segments = %v; want 0.12", got)
	}
}

// The regression that matters most: an EMPTY set must reproduce every value
// the pre-direction code produced. This runs the same fixtures the tests above
// use and compares an explicitly-empty set against a nil one.
func TestCalculateScore_EmptySetReproducesTheLegacyValues(t *testing.T) {
	baseline := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(100), "eth": snap(100), "sol": snap(100), "ada": snap(100), "xrp": snap(100),
	}
	current := map[models.CoinID]models.CoinSnapshot{
		"btc": snap(110), "eth": snap(110), "sol": snap(110), "ada": snap(110), "xrp": snap(110),
	}
	for _, version := range []int16{1, 2} {
		nilSet := newPart(version, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")
		emptySet := shortPart(version, "btc", [4]models.CoinID{"eth", "sol", "ada", "xrp"}, "")

		gotNil := CalculateScore(nilSet, time.Time{}, time.Time{}, baseline, current)
		gotEmpty := CalculateScore(emptySet, time.Time{}, time.Time{}, baseline, current)
		if !approxEqual(gotNil, 0.12) {
			t.Errorf("v%d nil set = %v; want the legacy 0.12", version, gotNil)
		}
		if !approxEqual(gotEmpty, gotNil) {
			t.Errorf("v%d empty set = %v; nil set = %v; the two must agree", version, gotEmpty, gotNil)
		}
	}
}

// signedGain is the one place the direction reaches the arithmetic, so it is
// pinned directly as well as through the two versions.
func TestSignedGain(t *testing.T) {
	p := models.LeagueParticipant{ShortCoins: models.NormalizeShortCoins([]models.CoinID{"btc"})}
	cases := []struct {
		name      string
		coin      models.CoinID
		base, cur float64
		want      float64
	}{
		{"UpCoinRising", "eth", 100, 110, 0.10},
		{"UpCoinFalling", "eth", 100, 90, -0.10},
		{"DownCoinFalling", "btc", 100, 90, 0.10},
		{"DownCoinRising", "btc", 100, 110, -0.10},
		{"DownCoinMissingBaseline", "btc", 0, 110, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := signedGain(p, tc.coin, tc.base, tc.cur); !approxEqual(got, tc.want) {
				t.Errorf("signedGain(%q, %v, %v) = %v; want %v", tc.coin, tc.base, tc.cur, got, tc.want)
			}
		})
	}
}

// A Down coin that was swapped OUT keeps its opening segment only if the
// snapshot set holds its baseline. The maps here are built the way the live
// and final boards build them, from CollectCoinIDs over the roster, so the
// test fails if the collector ever narrows to the live starters: this team's
// ethereum segment would then score 0 instead of +0.10.
func TestCalculateScoreV2_SwappedOutCoinKeepsItsOpeningSegment(t *testing.T) {
	events := []models.SwapEvent{
		{
			Slot:                  "players[0]",
			IncomingCoinID:        "polkadot",
			IncomingBaselinePrice: 200,
			OutgoingCoinID:        "ethereum",
			OutgoingClosePrice:    90, // ethereum fell 10% before leaving
			OccurredAt:            time.Unix(1_700_000_000, 0),
		},
	}
	// ethereum is Down and now sits on the bench; no team starts it.
	p := shortPart(2, "btc", [4]models.CoinID{"polkadot", "sol", "ada", "xrp"}, eventsJSON(t, events), "ethereum")
	p.Reserves = pgarray.StringArray{"ethereum"}

	prices := map[models.CoinID]float64{
		"btc": 100, "ethereum": 100, "sol": 100, "ada": 100, "xrp": 100, "polkadot": 100,
	}
	baseline := map[models.CoinID]models.CoinSnapshot{}
	current := map[models.CoinID]models.CoinSnapshot{}
	for _, id := range CollectCoinIDs([]models.LeagueParticipant{p}) {
		baseline[id] = snap(prices[id])
		current[id] = snap(prices[id]) // flat since the swap: only the closed segment scores
	}
	current["polkadot"] = snap(200)

	got := calculateScoreV2(p, time.Time{}, time.Time{}, baseline, current)
	// players[0] seg 0 (ethereum, Down, 100→90): +0.10; everything else flat.
	if !approxEqual(got, 0.10/5) {
		t.Errorf("swapped-out Down coin's opening segment = %v; want %v", got, 0.10/5)
	}
}

// A swap event before kickoff is ignored: the handler no longer writes one,
// and rows written before that gate must score as if it were absent. An event
// AT kickoff counts, the same boundary the handler's gate uses.
func TestCalculateScoreV2_IgnoresEventsBeforeKickoff(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	players := [4]models.CoinID{"ethereum", "bnb", "sol", "xrp"}
	baseline := map[models.CoinID]models.CoinSnapshot{"bitcoin": snap(100), "ethereum": snap(100), "bnb": snap(100), "sol": snap(100), "xrp": snap(100)}
	current := map[models.CoinID]models.CoinSnapshot{"bitcoin": snap(110), "ethereum": snap(120), "bnb": snap(100), "sol": snap(100), "xrp": snap(100)}

	for _, at := range []time.Time{start.Add(-time.Hour), start.Add(-time.Second)} {
		events := eventsJSON(t, []models.SwapEvent{
			{Slot: "captain", IncomingCoinID: "bitcoin", IncomingBaselinePrice: 90, OutgoingCoinID: "ethereum", OutgoingClosePrice: 95, OccurredAt: at},
		})
		got := CalculateScore(newPart(2, "bitcoin", players, events), start, time.Time{}, baseline, current)
		want := CalculateScore(newPart(2, "bitcoin", players, ""), start, time.Time{}, baseline, current)
		if !approxEqual(got, want) {
			t.Errorf("event at %s: got %v, want the no-event score %v", at, got, want)
		}
	}

	// At kickoff the event counts, as it does one instant after.
	events := eventsJSON(t, []models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "bitcoin", IncomingBaselinePrice: 90, OutgoingCoinID: "ethereum", OutgoingClosePrice: 95, OccurredAt: start},
	})
	got := CalculateScore(newPart(2, "bitcoin", players, events), start, time.Time{}, baseline, current)
	want := CalculateScore(newPart(2, "bitcoin", players, ""), start, time.Time{}, baseline, current)
	if approxEqual(got, want) {
		t.Errorf("an event after kickoff must change the score; both are %v", got)
	}
}

func TestLineupAt(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	asOf := start.Add(time.Hour)
	events := eventsJSON(t, []models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "ethereum", OutgoingCoinID: "bitcoin", OccurredAt: asOf.Add(5 * time.Minute)},
		{Slot: "players[0]", IncomingCoinID: "bitcoin", OutgoingCoinID: "ethereum", OccurredAt: asOf.Add(5 * time.Minute)},
		{Slot: "players[1]", IncomingCoinID: "bnb", OutgoingCoinID: "doge", OccurredAt: start.Add(time.Minute)},
	})
	row := newPart(2, "ethereum", [4]models.CoinID{"bitcoin", "bnb", "sol", "xrp"}, events)

	captain, players := LineupAt(row, start, asOf)
	if captain != "bitcoin" || players[0] != "ethereum" || players[1] != "bnb" {
		t.Errorf("LineupAt = %s %v; want bitcoin [ethereum bnb sol xrp]", captain, players)
	}
	// No cut: the row as it stands.
	captain, players = LineupAt(row, start, time.Time{})
	if captain != "ethereum" || players[0] != "bitcoin" {
		t.Errorf("LineupAt(now) = %s %v; want the row's lineup", captain, players)
	}
	// Version 1 has no timeline.
	captain, _ = LineupAt(newPart(1, "ethereum", [4]models.CoinID{"bitcoin", "bnb", "sol", "xrp"}, events), start, asOf)
	if captain != "ethereum" {
		t.Errorf("LineupAt(v1) = %s; want the row's captain", captain)
	}
}

// A round resolved late scores its own window: a swap after asOf is not
// walked, and the slot scores the coin that held it at asOf.
func TestCalculateScoreV2_CutsAtAsOfAndScoresTheOccupantThen(t *testing.T) {
	start := time.Unix(1_700_000_000, 0)
	asOf := start.Add(time.Hour)
	players := [4]models.CoinID{"ethereum", "bnb", "sol", "xrp"}
	baseline := map[models.CoinID]models.CoinSnapshot{"bitcoin": snap(100), "ethereum": snap(100), "bnb": snap(100), "sol": snap(100), "xrp": snap(100)}
	// Prices at asOf.
	current := map[models.CoinID]models.CoinSnapshot{"bitcoin": snap(110), "ethereum": snap(120), "bnb": snap(100), "sol": snap(100), "xrp": snap(100)}

	// The row now: captain eth, players[0] btc, after a swap at asOf+5m.
	late := eventsJSON(t, []models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "ethereum", IncomingBaselinePrice: 125, OutgoingCoinID: "bitcoin", OutgoingClosePrice: 112, OccurredAt: asOf.Add(5 * time.Minute)},
		{Slot: "players[0]", IncomingCoinID: "bitcoin", IncomingBaselinePrice: 112, OutgoingCoinID: "ethereum", OutgoingClosePrice: 125, OccurredAt: asOf.Add(5 * time.Minute)},
	})
	row := newPart(2, "ethereum", [4]models.CoinID{"bitcoin", "bnb", "sol", "xrp"}, late)

	got := CalculateScore(row, start, asOf, baseline, current)
	// At asOf the lineup was still captain btc, players[0] eth, with no event.
	want := CalculateScore(newPart(2, "bitcoin", players, ""), start, asOf, baseline, current)
	if !approxEqual(got, want) {
		t.Errorf("late swap leaked into the round: got %v, want %v", got, want)
	}
	// With no cut the same row walks the event.
	if now := CalculateScore(row, start, time.Time{}, baseline, current); approxEqual(now, want) {
		t.Errorf("without a cut the event must count; both are %v", now)
	}
}
