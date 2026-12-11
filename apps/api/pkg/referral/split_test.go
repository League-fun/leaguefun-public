package referral

import "testing"

// TestSplitBps_Influencer pins the invariant: isInfluencer beats the
// pro ladder at every count (returns 5000 regardless of isPro and
// refereesCount).
func TestSplitBps_Influencer(t *testing.T) {
	cases := []struct {
		name  string
		isPro bool
		count int
	}{
		{"influencer, non-pro, count=0", false, 0},
		{"influencer, non-pro, count=50", false, 50},
		{"influencer, non-pro, count=1000", false, 1000},
		{"influencer, pro, count=0 (influencer wins over pro tier 1)", true, 0},
		{"influencer, pro, count=99 (influencer wins over pro tier 4)", true, 99},
		{"influencer, pro, count=1000 (influencer matches pro tier 5)", true, 1000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SplitBps(tc.isPro, true, tc.count)
			if got != 5000 {
				t.Fatalf("SplitBps(isPro=%v, isInfluencer=%v, count=%d) = %d, want %d",
					tc.isPro, true, tc.count, got, 5000)
			}
		})
	}
}

// TestSplitBps_Ineligible pins the invariant: a user who is neither
// pro nor influencer earns no split, regardless of refereesCount.
func TestSplitBps_Ineligible(t *testing.T) {
	cases := []struct {
		name  string
		count int
	}{
		{"ineligible, count=0", 0},
		{"ineligible, count=9", 9},
		{"ineligible, count=10", 10},
		{"ineligible, count=50", 50},
		{"ineligible, count=100", 100},
		{"ineligible, count=1000", 1000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SplitBps(false, false, tc.count)
			if got != 0 {
				t.Fatalf("SplitBps(isPro=%v, isInfluencer=%v, count=%d) = %d, want %d",
					false, false, tc.count, got, 0)
			}
		})
	}
}

// TestSplitBps_ProLadder covers every tier boundary:
// 0, 9, 10, 19, 20, 49, 50, 99, 100, 199, 200, 1000.
// Expected returns are the locked tier ladder:
//
//	<10  -> 3000
//	<20  -> 3500
//	<50  -> 4000
//	<100 -> 4500
//	>=100 -> 5000
func TestSplitBps_ProLadder(t *testing.T) {
	cases := []struct {
		name  string
		count int
		want  uint16
	}{
		{"pro count=0 -> tier 1 lower edge", 0, 3000},
		{"pro count=9 -> tier 1 upper boundary", 9, 3000},
		{"pro count=10 -> tier 2 lower boundary", 10, 3500},
		{"pro count=19 -> tier 2 upper boundary", 19, 3500},
		{"pro count=20 -> tier 3 lower boundary", 20, 4000},
		{"pro count=49 -> tier 3 upper boundary", 49, 4000},
		{"pro count=50 -> tier 4 lower boundary", 50, 4500},
		{"pro count=99 -> tier 4 upper boundary", 99, 4500},
		{"pro count=100 -> tier 5 lower boundary", 100, 5000},
		{"pro count=199 -> tier 5", 199, 5000},
		{"pro count=200 -> tier 5", 200, 5000},
		{"pro count=1000 -> tier 5 far", 1000, 5000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := SplitBps(true, false, tc.count)
			if got != tc.want {
				t.Fatalf("SplitBps(isPro=%v, isInfluencer=%v, count=%d) = %d, want %d",
					true, false, tc.count, got, tc.want)
			}
		})
	}
}

// TestSplitBps_Deterministic pins the purity invariant: identical inputs
// always produce identical outputs. The function MUST NOT depend on any
// hidden state (no time.Now, no rand, no global vars beyond the package
// constants). A future change that introduces a side effect would be caught
// here.
func TestSplitBps_Deterministic(t *testing.T) {
	for i := 0; i < 100; i++ {
		got := SplitBps(true, false, 50)
		if got != 4500 {
			t.Fatalf("iteration %d: SplitBps(isPro=true, isInfluencer=false, count=50) = %d, want %d",
				i, got, 4500)
		}
	}
}

// TestReferralsToNextSplit_Influencer: an influencer is already at the top
// split (5000) at every referee count, so there is nothing more to reach — 0.
func TestReferralsToNextSplit_Influencer(t *testing.T) {
	for _, count := range []int{0, 9, 10, 50, 99, 100, 1000} {
		// isPro is irrelevant when isInfluencer is true.
		for _, isPro := range []bool{false, true} {
			got := ReferralsToNextSplit(isPro, true, count)
			if got != 0 {
				t.Fatalf("ReferralsToNextSplit(isPro=%v, isInfluencer=true, count=%d) = %d, want 0",
					isPro, count, got)
			}
		}
	}
}

// TestReferralsToNextSplit_NonPro: the ladder only engages once the user is
// Pro — a non-pro non-influencer's split is frozen at 0 regardless of how many
// referees they have, so referees-to-next-split is 0 (adding referees changes
// nothing until they become Pro).
func TestReferralsToNextSplit_NonPro(t *testing.T) {
	for _, count := range []int{0, 9, 10, 50, 100, 1000} {
		got := ReferralsToNextSplit(false, false, count)
		if got != 0 {
			t.Fatalf("ReferralsToNextSplit(isPro=false, isInfluencer=false, count=%d) = %d, want 0",
				count, got)
		}
	}
}

// TestReferralsToNextSplit_ProLadder walks every pro tier: the returned value
// is (next threshold - current count), i.e. how many more referees cross into
// the next split tier. Top tier (>=100 → 5000) returns 0.
func TestReferralsToNextSplit_ProLadder(t *testing.T) {
	cases := []struct {
		name  string
		count int
		want  int
	}{
		{"count=0 -> 10 to reach 3500", 0, 10},
		{"count=3 -> 7 to reach 3500", 3, 7},
		{"count=9 -> 1 to reach 3500", 9, 1},
		{"count=10 -> 10 to reach 4000", 10, 10},
		{"count=19 -> 1 to reach 4000", 19, 1},
		{"count=20 -> 30 to reach 4500", 20, 30},
		{"count=49 -> 1 to reach 4500", 49, 1},
		{"count=50 -> 50 to reach 5000", 50, 50},
		{"count=99 -> 1 to reach 5000", 99, 1},
		{"count=100 -> 0 (top tier)", 100, 0},
		{"count=199 -> 0 (top tier)", 199, 0},
		{"count=1000 -> 0 (top tier)", 1000, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ReferralsToNextSplit(true, false, tc.count)
			if got != tc.want {
				t.Fatalf("ReferralsToNextSplit(isPro=true, isInfluencer=false, count=%d) = %d, want %d",
					tc.count, got, tc.want)
			}
		})
	}
}
