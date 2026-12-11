package main

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
)

// assertEqualBps compares two []int slices element-wise; used by the
// filterNonZeroBps tests. (The bps-shape tests live in
// pkg/distribution/distribution_test.go.)
func assertEqualBps(t *testing.T, got, want []int) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("len mismatch: got %d want %d (got=%v want=%v)", len(got), len(want), got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("idx %d: got %d want %d (got=%v want=%v)", i, got[i], want[i], got, want)
		}
	}
}

// boardWithWallets builds a leaderboard slice with both Rank and WalletAddress
// populated — needed for filterNonZeroBps tests so we can assert WHICH rows survived.
func boardWithWallets(wallets []string) []models.LeagueLeaderboard {
	rows := make([]models.LeagueLeaderboard, len(wallets))
	for i, w := range wallets {
		rows[i] = models.LeagueLeaderboard{Rank: i + 1, WalletAddress: w}
	}
	return rows
}

// All-nonzero passthrough — every entry survives, order preserved.
func TestFilterNonZeroBps_AllNonZeroPassthrough(t *testing.T) {
	rows := boardWithWallets([]string{"0xA", "0xB", "0xC", "0xD"})
	bps := []int{4000, 3000, 2000, 1000}

	gotRows, gotBps := filterNonZeroBps(rows, bps)

	if len(gotRows) != 4 || len(gotBps) != 4 {
		t.Fatalf("expected 4 rows + 4 bps, got %d rows + %d bps", len(gotRows), len(gotBps))
	}
	assertEqualBps(t, gotBps, bps)
	for i := range rows {
		if gotRows[i].WalletAddress != rows[i].WalletAddress {
			t.Errorf("idx %d: wallet got %q want %q", i, gotRows[i].WalletAddress, rows[i].WalletAddress)
		}
	}
}

// Some zeros filtered — bps [4000, 0, 3000, 0, 3000] keeps 3 entries
// at the right positions, surviving rows match the surviving bps.
// This is the common case under ComputePowerLawBps: positions past the
// W = ceil(0.3*N) cutoff carry zero bps and are stripped before submission.
func TestFilterNonZeroBps_SomeZerosFiltered(t *testing.T) {
	rows := boardWithWallets([]string{"0xA", "0xB", "0xC", "0xD", "0xE"})
	bps := []int{4000, 0, 3000, 0, 3000}

	gotRows, gotBps := filterNonZeroBps(rows, bps)

	wantBps := []int{4000, 3000, 3000}
	assertEqualBps(t, gotBps, wantBps)

	wantWallets := []string{"0xA", "0xC", "0xE"}
	if len(gotRows) != len(wantWallets) {
		t.Fatalf("rows len got %d want %d", len(gotRows), len(wantWallets))
	}
	for i, want := range wantWallets {
		if gotRows[i].WalletAddress != want {
			t.Errorf("idx %d: wallet got %q want %q", i, gotRows[i].WalletAddress, want)
		}
	}
}

// All zeros → both returned slices are empty (caller handles this case).
func TestFilterNonZeroBps_AllZerosReturnsEmpty(t *testing.T) {
	rows := boardWithWallets([]string{"0xA", "0xB", "0xC"})
	bps := []int{0, 0, 0}

	gotRows, gotBps := filterNonZeroBps(rows, bps)

	if len(gotRows) != 0 {
		t.Errorf("expected empty rows, got %d", len(gotRows))
	}
	if len(gotBps) != 0 {
		t.Errorf("expected empty bps, got %d", len(gotBps))
	}
}

// Length-consistency property — across a range of inputs, the two returned slices
// always have the same length and equal the count of nonzero bps. Power-law output
// (winners-only with trailing zeros) is the dominant shape; this test sweeps across
// mixed shapes for defense-in-depth.
func TestFilterNonZeroBps_LengthConsistency(t *testing.T) {
	cases := []struct {
		name string
		bps  []int
	}{
		{"all-nonzero-N4", []int{4000, 3000, 2000, 1000}},
		{"some-zeros-N5", []int{4000, 0, 3000, 0, 3000}},
		{"all-zeros-N3", []int{0, 0, 0}},
		{"single-nonzero", []int{10000}},
		{"single-zero", []int{0}},
		{"empty", []int{}},
		{"alternating", []int{1, 0, 1, 0, 1, 0}},
		{"trailing-zeros-power-law-shape", []int{5000, 5000, 0, 0}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wallets := make([]string, len(tc.bps))
			for i := range wallets {
				wallets[i] = fmt.Sprintf("0x%d", i)
			}
			rows := boardWithWallets(wallets)

			gotRows, gotBps := filterNonZeroBps(rows, tc.bps)

			if len(gotRows) != len(gotBps) {
				t.Fatalf("rows/bps length mismatch: %d vs %d", len(gotRows), len(gotBps))
			}
			expected := 0
			for _, v := range tc.bps {
				if v != 0 {
					expected++
				}
			}
			if len(gotBps) != expected {
				t.Errorf("survivors got %d want %d (input %v)", len(gotBps), expected, tc.bps)
			}
		})
	}
}

func TestDistributeLeagueRefusesAFixedSplitBeforeGatewayAccess(t *testing.T) {
	league := models.League{FixedPrizeSplitBps: pgarray.IntArray{10000}}
	if err := distributeLeague(context.Background(), league, nil, nil, &bind.TransactOpts{}); err != nil {
		t.Fatal(err)
	}
}

// A nil gateway client panics if the refusal misses, so the test proves no send.
func TestDistributeLeagueRefusesADuplicateWinnerBeforeSending(t *testing.T) {
	contractID := uint64(7)
	league := models.League{ID: uuid.New(), ContractLeagueID: &contractID}
	fs := newFakeStore()
	wallets := []string{
		"0x00000000000000000000000000000000000000Aa",
		"0x00000000000000000000000000000000000000aA",
		"0x0000000000000000000000000000000000000003",
		"0x0000000000000000000000000000000000000004",
	}
	for i, wallet := range wallets {
		fs.leaderboards[league.ID] = append(fs.leaderboards[league.ID], models.LeagueLeaderboard{
			LeagueID: league.ID, UserID: models.UserID(fmt.Sprintf("did:privy:%d", i)), Rank: i + 1, WalletAddress: wallet,
		})
	}
	err := distributeLeague(context.Background(), league, fs, nil, &bind.TransactOpts{})
	if err == nil || !strings.Contains(err.Error(), "0x00000000000000000000000000000000000000aa") || !strings.Contains(err.Error(), "league_participants") {
		t.Fatalf("err = %v, want a refusal naming the duplicated winner", err)
	}
}

func TestFirstDuplicate(t *testing.T) {
	a, b := common.HexToAddress("0x01"), common.HexToAddress("0x02")
	if got := firstDuplicate([]common.Address{a, b}); got != -1 {
		t.Fatalf("distinct winners: got %d, want -1", got)
	}
	if got := firstDuplicate([]common.Address{a, b, a}); got != 2 {
		t.Fatalf("repeated winner: got %d, want 2", got)
	}
}
