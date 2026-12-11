package handlers

import (
	"context"
	"math"
	"math/big"
	"reflect"
	"testing"
	"testing/quick"
	"time"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// Money invariant (property): the sum of previewed payouts never exceeds the
// prize pool, for any pool size and participant count, using the real bps
// producer. payout[i] = pool*bps[i]/10000 with Σbps==10000, so truncation keeps
// the total at or just under the pool — never over (which would imply paying out
// more than exists). Also asserts every payout is a non-negative integer string.
func TestPayout_SumNeverExceedsPool_Property(t *testing.T) {
	f := func(poolSeed uint64, nRaw uint8) bool {
		n := int(nRaw)%64 + 1
		pool := new(big.Int).SetUint64(poolSeed)
		rows := make([]models.LeagueLeaderboard, n)
		for i := range rows {
			rows[i] = models.LeagueLeaderboard{Rank: i + 1}
		}
		bps := distribution.ComputePowerLawBps(rows)
		sum := new(big.Int)
		for _, p := range payoutsFromPool(pool, bps) {
			v, ok := new(big.Int).SetString(p, 10)
			if !ok || v.Sign() < 0 {
				return false
			}
			sum.Add(sum, v)
		}
		return sum.Cmp(pool) <= 0
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 1000}); err != nil {
		t.Error(err)
	}
}

// --- diffActiveSlots tests (swap event diffing) ---

func TestDiffActiveSlots_TableDriven(t *testing.T) {
	cases := []struct {
		name        string
		curCaptain  models.CoinID
		curPlayers  []models.CoinID
		newCaptain  models.CoinID
		newPlayers  []models.CoinID
		wantChanged []int
	}{
		{
			name:        "NoChange",
			curCaptain:  "btc",
			curPlayers:  []models.CoinID{"eth", "sol", "ada", "xrp"},
			newCaptain:  "btc",
			newPlayers:  []models.CoinID{"eth", "sol", "ada", "xrp"},
			wantChanged: []int{},
		},
		{
			name:        "PromoteReserveToPlayer",
			curCaptain:  "btc",
			curPlayers:  []models.CoinID{"eth", "sol", "ada", "xrp"},
			newCaptain:  "btc",
			newPlayers:  []models.CoinID{"polkadot", "sol", "ada", "xrp"},
			wantChanged: []int{1},
		},
		{
			name:        "CaptainRedesignationNoCoinMovement",
			curCaptain:  "btc",
			curPlayers:  []models.CoinID{"eth", "sol", "ada", "xrp"},
			newCaptain:  "eth",
			newPlayers:  []models.CoinID{"btc", "sol", "ada", "xrp"},
			wantChanged: []int{0, 1},
		},
		{
			name:        "FullCaptainSwap",
			curCaptain:  "btc",
			curPlayers:  []models.CoinID{"eth", "sol", "ada", "xrp"},
			newCaptain:  "polkadot",
			newPlayers:  []models.CoinID{"btc", "sol", "ada", "xrp"},
			wantChanged: []int{0, 1},
		},
		{
			name:        "AllPlayersRotated",
			curCaptain:  "btc",
			curPlayers:  []models.CoinID{"eth", "sol", "ada", "xrp"},
			newCaptain:  "btc",
			newPlayers:  []models.CoinID{"polkadot", "doge", "ltc", "trx"},
			wantChanged: []int{1, 2, 3, 4},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := diffActiveSlots(tc.curCaptain, tc.curPlayers, tc.newCaptain, tc.newPlayers)
			if got == nil {
				got = []int{}
			}
			if !reflect.DeepEqual(got, tc.wantChanged) {
				t.Errorf("diffActiveSlots(%v, %v, %v, %v) = %v; want %v", tc.curCaptain, tc.curPlayers, tc.newCaptain, tc.newPlayers, got, tc.wantChanged)
			}
		})
	}
}

func TestRecordsSwapEvents(t *testing.T) {
	start := time.Date(2026, 9, 6, 12, 0, 0, 0, time.UTC)
	changed := []int{0, 1}
	cases := []struct {
		name    string
		now     time.Time
		changed []int
		want    bool
	}{
		{"before kickoff, slots changed", start.Add(-time.Minute), changed, false},
		{"at kickoff, slots changed", start, changed, true},
		{"after kickoff, slots changed", start.Add(time.Minute), changed, true},
		{"after kickoff, nothing changed", start.Add(time.Minute), nil, false},
	}
	for _, tc := range cases {
		if got := recordsSwapEvents(tc.now, start, tc.changed); got != tc.want {
			t.Errorf("%s: recordsSwapEvents = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestUpgradeScoring(t *testing.T) {
	stale := []models.SwapEvent{{Slot: "captain"}}
	version, kept := upgradeScoring(1, nil)
	if version != 2 || len(kept) != 0 {
		t.Errorf("v1 with no events: got (%d, %v); want (2, none)", version, kept)
	}
	version, kept = upgradeScoring(1, stale)
	if version != 2 || len(kept) != 0 {
		t.Errorf("v1 with unscored events: got (%d, %v); want (2, dropped)", version, kept)
	}
	version, kept = upgradeScoring(2, stale)
	if version != 2 || len(kept) != 1 {
		t.Errorf("v2 keeps its events: got (%d, %v)", version, kept)
	}
}

func TestSlotLabel(t *testing.T) {
	cases := map[int]string{
		0: "captain",
		1: "players[0]",
		2: "players[1]",
		3: "players[2]",
		4: "players[3]",
	}
	for idx, want := range cases {
		if got := slotLabel(idx); got != want {
			t.Errorf("slotLabel(%d) = %q; want %q", idx, got, want)
		}
	}
}

// --- computePayoutsAtomic tests ---

func sumStringsAsBigInt(t *testing.T, atomicStrs []string) string {
	t.Helper()
	if len(atomicStrs) == 0 {
		return "0"
	}
	// Use a small helper to keep this test self-contained — no big.Int parsing
	// outside the helper itself, which is the function under test.
	// We'll re-import math/big in the helper file; here we just stringify by
	// using math/big directly for verification (this is test code).
	return sumAtomicHelperForTest(atomicStrs)
}

func TestComputePayoutsAtomic_FourParticipants(t *testing.T) {
	// Test E: entryFeeCents=1000, decimals=6, n=4, bps=[7368, 2632, 0, 0].
	// entry_fee_atomic = 1000 * 10^6 / 100 = 10_000_000 pool = 10_000_000 * 4
	// * 9500 / 10000 = 38_000_000 payout[0] = 38_000_000 * 7368 / 10000 =
	// 27_998_400 payout[1] = 38_000_000 * 2632 / 10000 = 10_001_600 payout[2]
	// = 0, payout[3] = 0 sum = 38_000_000 (clean — no rounding loss for these
	// inputs)
	got := computePayoutsAtomic(1000, 6, 4, []int{7368, 2632, 0, 0})
	want := []string{"27998400", "10001600", "0", "0"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("computePayoutsAtomic(1000,6,4,[7368,2632,0,0]) = %v; want %v", got, want)
	}
	// Sum invariant: sum(payouts) == pool == 38_000_000.
	if s := sumStringsAsBigInt(t, got); s != "38000000" {
		t.Errorf("sum(payouts) = %s; want 38000000", s)
	}
}

func TestComputePayoutsAtomic_SingleParticipantTakesFullPool(t *testing.T) {
	// Test F: entryFeeCents=500, decimals=6, n=1, bps=[10000].
	// entry_fee_atomic = 500 * 10^6 / 100 = 5_000_000
	// pool = 5_000_000 * 1 * 9500 / 10000 = 4_750_000
	// payout[0] = 4_750_000 * 10000 / 10000 = 4_750_000
	got := computePayoutsAtomic(500, 6, 1, []int{10000})
	want := []string{"4750000"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("computePayoutsAtomic(500,6,1,[10000]) = %v; want %v", got, want)
	}
}

func TestComputePayoutsAtomic_EmptyLeague(t *testing.T) {
	// Test G: n=0 → empty slice (the handler short-circuits earlier, but the
	// helper must not panic on n=0).
	got := computePayoutsAtomic(100, 6, 0, []int{})
	if len(got) != 0 {
		t.Errorf("computePayoutsAtomic(100,6,0,[]) = %v; want []", got)
	}
}

// --- additional sanity coverage on the integer-only invariant (D-12) ---

func TestComputePayoutsAtomic_LargeMagnitudeNoFloatDrift(t *testing.T) {
	// Stress: entryFeeCents = 100_000 (i.e. 1000 USDT-equivalent), decimals=18 (worst
	// case for float64 — 2^53 ≈ 9e15 atomic cap; 1000e18 = 10^21 atomic). bps =
	// [10000] for a single participant. Pool should be exact: entry_fee_atomic =
	// 100_000 * 10^18 / 100 = 10^21 pool = 10^21 * 1 * 9500 / 10000 = 0.95 * 10^21 =
	// 950_000_000_000_000_000_000
	got := computePayoutsAtomic(100_000, 18, 1, []int{10000})
	want := []string{"950000000000000000000"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("computePayoutsAtomic(100000,18,1,[10000]) = %v; want %v", got, want)
	}
}

// --- getMatchData filter (past + next-pending only) ---

// TestSanitizeFloatNilSafety guards the pointer-passthrough helpers used by
// both the resolved match path and the pending-match path in getMatchData
// These must preserve nil (pending match, no score yet) rather than
// collapsing it to a zero value, while still sanitising NaN/±Inf to a
// concrete zero so encoding/json doesn't choke.
func TestSanitizeFloatNilSafety(t *testing.T) {
	if got := sanitizeFloat64(nil); got != nil {
		t.Errorf("sanitizeFloat64(nil) = %v; want nil", got)
	}
	v64 := 3.14
	if got := sanitizeFloat64(&v64); got == nil || *got != 3.14 {
		t.Errorf("sanitizeFloat64(&3.14) = %v; want pointer to 3.14", got)
	}
	nan64 := math.NaN()
	if got := sanitizeFloat64(&nan64); got == nil || *got != 0 {
		t.Errorf("sanitizeFloat64(&NaN) = %v; want pointer to 0", got)
	}

	if got := sanitizeFloat32(nil); got != nil {
		t.Errorf("sanitizeFloat32(nil) = %v; want nil", got)
	}
	v32 := float32(1.5)
	if got := sanitizeFloat32(&v32); got == nil || *got != 1.5 {
		t.Errorf("sanitizeFloat32(&1.5) = %v; want pointer to 1.5", got)
	}
	inf32 := float32(math.Inf(1))
	if got := sanitizeFloat32(&inf32); got == nil || *got != 0 {
		t.Errorf("sanitizeFloat32(&+Inf) = %v; want pointer to 0", got)
	}
}

// TestBuildMatchFromNextPending_AutoWin verifies that buildMatchFromNextPending
// converts a store.NextPendingMatch with IsAutomaticWin=true into the correct
// ApiMatch without calling any store method (no opponent lookup needed for
// auto-win rows).
func TestBuildMatchFromNextPending_AutoWin(t *testing.T) {
	autoWin := true
	matchTime := time.Date(2026, 5, 12, 10, 0, 0, 0, time.UTC)
	score := 0.42
	points := float32(1.0)

	npm := store.NextPendingMatch{
		Match: models.Match{
			ID:             uuid.MustParse("00000000-0000-0000-0000-000000000001"),
			RoundNumber:    3,
			MatchTime:      matchTime,
			IsAutomaticWin: &autoWin,
		},
		Self: models.MatchParticipant{
			UserID:  "user-a",
			Captain: "btc",
			Players: []string{"eth", "sol", "ada", "xrp"},
			Score:   &score,
			Points:  &points,
		},
		// Opponent fields intentionally empty — auto-win has no opponent.
	}

	app := &App{} // store is nil; auto-win branch must not call store.
	got, err := app.buildMatchFromNextPending(context.Background(), npm)
	if err != nil {
		t.Fatalf("buildMatchFromNextPending auto-win: unexpected error: %v", err)
	}

	want := apimodels.ApiMatch{
		Captain: "btc",
		Players: []string{"eth", "sol", "ada", "xrp"},
		Score:   &score,
		Points:  &points,
		Time:    matchTime,
		Enemy:   nil, // auto-win — no enemy
	}
	if got.Captain != want.Captain {
		t.Errorf("Captain = %q; want %q", got.Captain, want.Captain)
	}
	if !reflect.DeepEqual([]string(got.Players), []string(want.Players)) {
		t.Errorf("Players = %v; want %v", got.Players, want.Players)
	}
	if got.Score == nil || *got.Score != *want.Score {
		t.Errorf("Score = %v; want %v", got.Score, want.Score)
	}
	if got.Points == nil || *got.Points != *want.Points {
		t.Errorf("Points = %v; want %v", got.Points, want.Points)
	}
	if !got.Time.Equal(want.Time) {
		t.Errorf("Time = %v; want %v", got.Time, want.Time)
	}
	if got.Enemy != nil {
		t.Errorf("Enemy = %v; want nil (auto-win must have no enemy)", got.Enemy)
	}
}

// TestBuildMatchFromNextPending_NilScore verifies that nil Score/Points on the
// Self participant pass through as nil — not a panic, and not coerced to a
// misleading 0 — for in-progress pending matches where scoring hasn't run
// yet.
func TestBuildMatchFromNextPending_NilScore(t *testing.T) {
	autoWin := true // use auto-win to avoid store call
	matchTime := time.Date(2026, 5, 12, 12, 0, 0, 0, time.UTC)

	npm := store.NextPendingMatch{
		Match: models.Match{
			ID:             uuid.MustParse("00000000-0000-0000-0000-000000000002"),
			RoundNumber:    1,
			MatchTime:      matchTime,
			IsAutomaticWin: &autoWin,
		},
		Self: models.MatchParticipant{
			UserID:  "user-b",
			Captain: "eth",
			Players: []string{"btc", "sol", "ada", "xrp"},
			Score:   nil, // not yet resolved
			Points:  nil,
		},
	}

	app := &App{}
	got, err := app.buildMatchFromNextPending(context.Background(), npm)
	if err != nil {
		t.Fatalf("buildMatchFromNextPending nil-score: unexpected error: %v", err)
	}
	if got.Score != nil {
		t.Errorf("Score = %v; want nil for nil input", got.Score)
	}
	if got.Points != nil {
		t.Errorf("Points = %v; want nil for nil input", got.Points)
	}
}

// --- payoutsFromPool / payoutPreview tests (on-chain pool source) ---

func TestPayoutsFromPool(t *testing.T) {
	// pool * bps[i] / 10000, mirroring Gateway.distribute().
	got := payoutsFromPool(big.NewInt(1_000_000), []int{7000, 3000})
	want := []string{"700000", "300000"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("payoutsFromPool(1000000,[7000,3000]) = %v; want %v", got, want)
	}
	// Single winner takes the whole pool.
	if got := payoutsFromPool(big.NewInt(4_750_000), []int{10000}); !reflect.DeepEqual(got, []string{"4750000"}) {
		t.Errorf("payoutsFromPool(4750000,[10000]) = %v; want [4750000]", got)
	}
}

func TestPayoutPreview_UsesPersistedPool(t *testing.T) {
	app := &App{TokenDecimals: 6}
	// PrizePool is authoritative; entry-fee fields must be IGNORED when it's set.
	// EntryFee=500/decimals=6 would yield 4_750_000 via the estimate — prove we
	// used the pool (9_999_999) instead.
	league := models.League{EntryFee: 500, PrizePool: "9999999"}
	got := app.payoutPreview(league, []int{10000})
	if !reflect.DeepEqual(got, []string{"9999999"}) {
		t.Errorf("payoutPreview persisted-pool = %v; want [9999999]", got)
	}
}

func TestPayoutPreview_FallsBackWhenPoolUnset(t *testing.T) {
	app := &App{TokenDecimals: 6}
	// "0" (and "") mean empty/un-backfilled → entry-fee estimate, never zeros.
	want := computePayoutsAtomic(500, 6, 1, []int{10000}) // ["4750000"]
	for _, pool := range []string{"0", ""} {
		league := models.League{EntryFee: 500, PrizePool: pool}
		if got := app.payoutPreview(league, []int{10000}); !reflect.DeepEqual(got, want) {
			t.Errorf("payoutPreview fallback (prize_pool=%q) = %v; want %v", pool, got, want)
		}
	}
}

func TestPayoutPreviewForRows_UsesExactFixedTieAllocation(t *testing.T) {
	app := &App{TokenDecimals: 6}
	league := models.League{
		PrizePool:          "100000000",
		FixedPrizeSplitBps: pgarray.IntArray{5000, 3000, 2000},
	}
	rows := []models.LeagueLeaderboard{{Rank: 1}, {Rank: 2}, {Rank: 3}, {Rank: 3}, {Rank: 3}}
	bps := distribution.ComputeBpsFor(rows, distribution.LadderOf(league))
	got := app.payoutPreviewForRows(league, rows, bps)
	want := []string{"50000000", "30000000", "6666666", "6666666", "6666666"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("fixed payout preview = %v, want %v", got, want)
	}
}
