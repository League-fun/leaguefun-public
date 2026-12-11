package atomicallocation

import (
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type vector struct {
	Name           string   `json:"name"`
	Ranks          []int    `json:"ranks"`
	Pool           string   `json:"pool"`
	WinnerShareBps int      `json:"winner_share_bps"`
	AlphaBps       int      `json:"alpha_bps"`
	Amounts        []string `json:"amounts"`
	Dust           string   `json:"dust"`
}

// The vectors pin policy 1's output: the winners' amounts and the dust the
// floors leave. A change to the curve or the rounding breaks them.
func TestPolicyOneVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "policy-1-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors []vector
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	for _, v := range vectors {
		ranks := v.Ranks
		if ranks == nil {
			ranks = []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}
		}
		pool, _ := new(big.Int).SetString(v.Pool, 10)
		amounts, err := Amounts(pool, ranks, distribution.Ladder{WinnerShareBps: v.WinnerShareBps, AlphaBps: v.AlphaBps}, distribution.OwnerFeeBps)
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		paid := new(big.Int)
		for i, amount := range amounts {
			want := "0"
			if i < len(v.Amounts) {
				want = v.Amounts[i]
			}
			if amount.String() != want {
				t.Fatalf("%s: amount %d = %s, want %s", v.Name, i, amount, want)
			}
			paid.Add(paid, amount)
		}
		if dust := new(big.Int).Sub(pool, paid); dust.String() != v.Dust {
			t.Fatalf("%s: dust = %s, want %s", v.Name, dust, v.Dust)
		}
	}
}

func TestAmountsRefuseUnorderedRanks(t *testing.T) {
	if _, err := Amounts(big.NewInt(1), []int{2, 1}, distribution.Ladder{}, distribution.OwnerFeeBps); err == nil {
		t.Fatal("descending ranks were accepted")
	}
	amounts, err := Amounts(big.NewInt(0), []int{1, 2}, distribution.Ladder{}, distribution.OwnerFeeBps)
	if err != nil || amounts[0].Sign() != 0 || amounts[1].Sign() != 0 {
		t.Fatalf("an empty pool paid %v, %v", amounts, err)
	}
}

// The per-winner floor follows the fee the chain took from each entry, so a
// deployment with no fee pays the floor of a fee-free pool.
func TestAmountsFloorFollowsTheFee(t *testing.T) {
	ranks := []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}
	pool := big.NewInt(1_000_000_000)
	withFee, err := Amounts(pool, ranks, distribution.Ladder{}, distribution.OwnerFeeBps)
	if err != nil {
		t.Fatal(err)
	}
	noFee, err := Amounts(pool, ranks, distribution.Ladder{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	if withFee[2].Cmp(noFee[2]) <= 0 || withFee[0].Cmp(noFee[0]) >= 0 {
		t.Fatalf("the last winner gets %s with the fee and %s without; the first %s and %s", withFee[2], noFee[2], withFee[0], noFee[0])
	}
	if _, err := Amounts(pool, ranks, distribution.Ladder{}, 10_000); err == nil {
		t.Fatal("a fee of the whole entry was accepted")
	}
}

func TestAmountsFixedSplitEdgeCases(t *testing.T) {
	pool := big.NewInt(100_000_000)
	shape := distribution.Ladder{FixedSplitBps: []int{5000, 3000, 2000}}
	cases := []struct {
		name  string
		ranks []int
		want  []int64
		dust  int64
	}{
		{"three places", []int{1, 2, 3, 4}, []int64{50_000_000, 30_000_000, 20_000_000, 0}, 0},
		{"tie for first", []int{1, 1, 3}, []int64{40_000_000, 40_000_000, 20_000_000}, 0},
		{"tie crosses last place", []int{1, 2, 3, 3, 3}, []int64{50_000_000, 30_000_000, 6_666_666, 6_666_666, 6_666_666}, 2},
		{"two players renormalize", []int{1, 2}, []int64{62_500_000, 37_500_000}, 0},
		{"one player renormalizes", []int{1}, []int64{100_000_000}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Amounts(pool, tc.ranks, shape, distribution.OwnerFeeBps)
			if err != nil {
				t.Fatal(err)
			}
			paid := new(big.Int)
			for i, amount := range got {
				if amount.Int64() != tc.want[i] {
					t.Fatalf("amount[%d] = %s, want %d", i, amount, tc.want[i])
				}
				paid.Add(paid, amount)
			}
			if dust := new(big.Int).Sub(pool, paid); dust.Int64() != tc.dust {
				t.Fatalf("dust = %s, want %d", dust, tc.dust)
			}
		})
	}
}

func TestAmountsFixedSplitHasNoEntryFeeFloor(t *testing.T) {
	got, err := Amounts(big.NewInt(10), []int{1, 2, 3}, distribution.Ladder{
		FixedSplitBps: []int{5000, 3000, 2000},
	}, distribution.OwnerFeeBps)
	if err != nil {
		t.Fatal(err)
	}
	want := []int64{5, 3, 2}
	for i, amount := range got {
		if amount.Int64() != want[i] {
			t.Fatalf("amount[%d] = %s, want %d", i, amount, want[i])
		}
	}
}

func TestStoredFixedSplitShapesKeepPayoutsAndWinCountsAligned(t *testing.T) {
	ranks := []int{1, 2, 3, 4, 5}
	rows := make([]models.LeagueLeaderboard, len(ranks))
	for i, rank := range ranks {
		rows[i].Rank = rank
	}
	cases := []struct {
		name  string
		split []int
		want  []int64
		wins  int
	}{
		{"NULL", nil, []int64{5641, 4358, 0, 0, 0}, 2},
		{"empty", []int{}, []int64{5641, 4358, 0, 0, 0}, 2},
		{"zero", []int{0}, []int64{10000, 0, 0, 0, 0}, 1},
		{"tiny tail", []int{10000, 1, 1}, []int64{9800, 100, 100, 0, 0}, 3},
		{"increasing", []int{2000, 3000}, []int64{5000, 5000, 0, 0, 0}, 2},
		{"bad sum", []int{5000, 3000, 1000}, []int64{5564, 3333, 1103, 0, 0}, 3},
		{"four places", []int{4000, 3000, 2000, 1000}, []int64{4000, 3000, 2000, 1000, 0}, 4},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			shape := distribution.Ladder{FixedSplitBps: tc.split}
			got, err := Amounts(big.NewInt(10000), ranks, shape, distribution.OwnerFeeBps)
			if err != nil {
				t.Fatal(err)
			}
			for i, amount := range got {
				if amount.Int64() != tc.want[i] {
					t.Fatalf("amount[%d] = %s, want %d", i, amount, tc.want[i])
				}
			}
			if wins := distribution.WinnerCutoffFor(rows, shape); wins != tc.wins {
				t.Fatalf("leagues_won = %d, want %d", wins, tc.wins)
			}
		})
	}
}
