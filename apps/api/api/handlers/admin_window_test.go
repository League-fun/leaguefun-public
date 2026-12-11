package handlers

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// fixedNow is the deterministic clock every resolveReferralWindow test case
// resolves `last` against.
var fixedNow = time.Date(2026, 7, 15, 12, 0, 0, 0, time.UTC)

func TestResolveReferralWindow(t *testing.T) {
	cases := []struct {
		name    string
		since   string
		last    string
		want    *time.Time // nil means "expect (nil, nil)"; ignored when wantErr
		wantErr bool
	}{
		{
			name: "AllTimeDefault_BothEmpty",
			want: nil,
		},
		{
			name: "Last_7d",
			last: "7d",
			want: ptrTime(fixedNow.AddDate(0, 0, -7)),
		},
		{
			name: "Last_24h",
			last: "24h",
			want: ptrTime(fixedNow.Add(-24 * time.Hour)),
		},
		{
			name: "Last_2w",
			last: "2w",
			want: ptrTime(fixedNow.AddDate(0, 0, -14)),
		},
		{
			name: "Last_3mo_Calendar",
			last: "3mo",
			want: ptrTime(fixedNow.AddDate(0, -3, 0)),
		},
		{
			name: "Last_1y_Calendar",
			last: "1y",
			want: ptrTime(fixedNow.AddDate(-1, 0, 0)),
		},
		{
			name:  "Since_AbsoluteInstant",
			since: "2026-07-01T00:00:00Z",
			want:  ptrTime(time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)),
		},
		{
			name:  "SinceWinsOverLast",
			since: "2026-07-01T00:00:00Z",
			last:  "7d",
			want:  ptrTime(time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)),
		},
		{
			name:    "Last_3m_RejectedAmbiguousMinutesVsMonths",
			last:    "3m",
			wantErr: true,
		},
		{
			name:    "Last_0d_RejectedNonPositive",
			last:    "0d",
			wantErr: true,
		},
		{
			name:    "Last_Negative5d_Rejected",
			last:    "-5d",
			wantErr: true,
		},
		{
			name:    "Last_NoUnit_Rejected",
			last:    "7",
			wantErr: true,
		},
		{
			name:    "Last_Garbage_Rejected",
			last:    "abc",
			wantErr: true,
		},
		{
			name:    "Last_InternalWhitespace_Rejected",
			last:    "7 d",
			wantErr: true,
		},
		{
			name:    "Last_Fractional_Rejected",
			last:    "1.5d",
			wantErr: true,
		},
		{
			name:    "Since_NotATime_Rejected",
			since:   "not-a-time",
			wantErr: true,
		},
		{
			name:    "Since_DateOnly_NotRFC3339_Rejected",
			since:   "2026-07-01",
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := resolveReferralWindow(tc.since, tc.last, fixedNow)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("resolveReferralWindow(%q, %q) = (%v, nil), want error", tc.since, tc.last, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("resolveReferralWindow(%q, %q) unexpected error: %v", tc.since, tc.last, err)
			}
			if tc.want == nil {
				if got != nil {
					t.Fatalf("resolveReferralWindow(%q, %q) = %v, want nil (all-time)", tc.since, tc.last, got)
				}
				return
			}
			if got == nil {
				t.Fatalf("resolveReferralWindow(%q, %q) = nil, want %v", tc.since, tc.last, *tc.want)
			}
			if !got.Equal(*tc.want) {
				t.Errorf("resolveReferralWindow(%q, %q) = %v, want %v", tc.since, tc.last, *got, *tc.want)
			}
		})
	}
}

func ptrTime(t time.Time) *time.Time { return &t }

// TestBuildReferralAdminRows_LadderUsesTotalNotWindow is the trap case: a
// row with a small windowed RefereesCount but a large all-time
// RefereesCountTotal must yield current_split_bps / referrals_to_next_split
// derived from the TOTAL, while the emitted referees_count JSON field still
// carries the windowed value.
func TestBuildReferralAdminRows_LadderUsesTotalNotWindow(t *testing.T) {
	proTier := proBadge()
	rows := []store.ReferrerStats{
		{
			PrivyUserID:          "did:privy:referrer",
			Username:             "referrer1",
			ReferralCode:         "ABCD1234",
			IsInfluencerReferrer: false,
			ClaimedBadge:         proTier,
			RefereesCount:        1,  // windowed — small
			RefereesCountTotal:   50, // all-time — large, feeds the ladder
			FeesGenerated:        1000,
			FeesAssigned:         500,
			FeesPending:          200,
			FeesClaimed:          300,
		},
	}

	out := buildReferralAdminRows(rows, 6)
	if len(out) != 1 {
		t.Fatalf("len(out) = %d, want 1", len(out))
	}
	got := out[0]

	// referral.SplitBps(isPro=true, isInfluencer=false, 50) → Pro_LT100 tier (4500),
	// per TestResolveReferral_LadderValues's Pro_LT100_4500 case.
	const wantSplitBps = 4500
	if got.CurrentSplitBps != wantSplitBps {
		t.Errorf("CurrentSplitBps = %d, want %d (must derive from RefereesCountTotal=50, not RefereesCount=1)",
			got.CurrentSplitBps, wantSplitBps)
	}
	if got.RefereesCount != 1 {
		t.Errorf("RefereesCount (JSON display value) = %d, want 1 (the windowed count, unchanged by the ladder fix)",
			got.RefereesCount)
	}
}

// TestBuildReferralAdminRows_NonReferrerRow covers the admin list returning
// every user, including plain users with no referral code. Such a row (empty
// code, not pro, not influencer, zero referees) must render cleanly —
// referral_code passed through as "" and the tier ladder bottoming out at
// CurrentSplitBps 0 / ReferralsToNextSplit 0 with no panic.
func TestBuildReferralAdminRows_NonReferrerRow(t *testing.T) {
	rows := []store.ReferrerStats{
		{
			PrivyUserID:          "did:privy:plainuser",
			Username:             "plainuser",
			ReferralCode:         "", // no code yet — COALESCE'd in SQL
			IsInfluencerReferrer: false,
			ClaimedBadge:         nil, // not pro
			RefereesCount:        0,
			RefereesCountTotal:   0,
		},
	}

	out := buildReferralAdminRows(rows, 6)
	if len(out) != 1 {
		t.Fatalf("len(out) = %d, want 1", len(out))
	}
	got := out[0]

	if got.ReferralCode != "" {
		t.Errorf("ReferralCode = %q, want \"\" (non-referrer passes through empty)", got.ReferralCode)
	}
	if got.IsInfluencer {
		t.Errorf("IsInfluencer = true, want false")
	}
	if got.CurrentSplitBps != 0 {
		t.Errorf("CurrentSplitBps = %d, want 0 (non-pro, non-influencer)", got.CurrentSplitBps)
	}
	if got.ReferralsToNextSplit != 0 {
		t.Errorf("ReferralsToNextSplit = %d, want 0 (ladder not engaged for non-pro)", got.ReferralsToNextSplit)
	}
	if got.FeesGenerated != "0" || got.FeesPending != "0" || got.FeesClaimed != "0" {
		t.Errorf("fees = gen %q/pend %q/claim %q, want all \"0\"",
			got.FeesGenerated, got.FeesPending, got.FeesClaimed)
	}
}

// TestBuildReferralAdminRows_EmptyInput asserts an empty (non-nil) slice comes
// back for empty input, so the handler serializes `[]`, never `null`.
func TestBuildReferralAdminRows_EmptyInput(t *testing.T) {
	out := buildReferralAdminRows(nil, 6)
	if out == nil {
		t.Fatal("buildReferralAdminRows(nil, ...) = nil, want non-nil empty slice")
	}
	if len(out) != 0 {
		t.Fatalf("len(out) = %d, want 0", len(out))
	}
}

// TestBuildReferralAdminRows_AtomicAndDecimalCompanions asserts the atomic
// strings and their formatAtomicAsDecimal companions are both populated
// correctly from the store row's int64 fields, and that FeesAssigned is read
// directly from the row (not re-derived from FeesPending+FeesClaimed).
func TestBuildReferralAdminRows_AtomicAndDecimalCompanions(t *testing.T) {
	rows := []store.ReferrerStats{
		{
			PrivyUserID:        "did:privy:referrer",
			Username:           "referrer1",
			ReferralCode:       "ABCD1234",
			RefereesCount:      3,
			RefereesCountTotal: 3,
			FeesGenerated:      1_500_000,
			// Deliberately NOT FeesPending+FeesClaimed, to prove the handler does
			// not derive it — it must pass the store's value through untouched.
			FeesAssigned: 999_000,
			FeesPending:  400_000,
			FeesClaimed:  600_000,
		},
	}

	out := buildReferralAdminRows(rows, 6)
	if len(out) != 1 {
		t.Fatalf("len(out) = %d, want 1", len(out))
	}
	got := out[0]

	if got.FeesGenerated != "1500000" {
		t.Errorf("FeesGenerated = %q, want %q", got.FeesGenerated, "1500000")
	}
	if got.FeesGeneratedDecimal != "1.500000" {
		t.Errorf("FeesGeneratedDecimal = %q, want %q", got.FeesGeneratedDecimal, "1.500000")
	}
	if got.FeesAssigned != "999000" {
		t.Errorf("FeesAssigned = %q, want %q (must be read directly from the store row, not FeesPending+FeesClaimed=1000000)",
			got.FeesAssigned, "999000")
	}
	if got.FeesAssignedDecimal != "0.999000" {
		t.Errorf("FeesAssignedDecimal = %q, want %q", got.FeesAssignedDecimal, "0.999000")
	}
	if got.FeesPending != "400000" || got.FeesPendingDecimal != "0.400000" {
		t.Errorf("FeesPending/FeesPendingDecimal = %q/%q, want %q/%q", got.FeesPending, got.FeesPendingDecimal, "400000", "0.400000")
	}
	if got.FeesClaimed != "600000" || got.FeesClaimedDecimal != "0.600000" {
		t.Errorf("FeesClaimed/FeesClaimedDecimal = %q/%q, want %q/%q", got.FeesClaimed, got.FeesClaimedDecimal, "600000", "0.600000")
	}
}
