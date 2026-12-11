package badges

import (
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func ptr(t models.BadgeTier) *models.BadgeTier { return &t }

// wave is a tiny constructor used only in WalkStreak tests. It returns
// a Wave with a fresh UUID; the ID is also returned so tests can assert
// membership in the joined set.
func wave(end time.Time) (Wave, uuid.UUID) {
	id := uuid.New()
	return Wave{ID: id, EnrollmentEnd: end}, id
}

// --- MultiplierFor and ThresholdFor ---

// The expected values are literals, so a changed constant fails here.
func TestMultiplierAndThresholdByTier(t *testing.T) {
	if got := MultiplierFor(nil); got != 1.0 {
		t.Errorf("MultiplierFor(nil): got %v want 1.0", got)
	}
	for _, tc := range []struct {
		tier       models.BadgeTier
		multiplier float64
		threshold  int
	}{
		{models.BadgeTierRookie, 1.2, 2},
		{models.BadgeTierExpert, 1.4, 4},
		{models.BadgeTierMaster, 1.6, 8},
		{models.BadgeTierPro, 2.0, 16},
	} {
		if got := MultiplierFor(&tc.tier); got != tc.multiplier {
			t.Errorf("MultiplierFor(%q): got %v want %v", tc.tier, got, tc.multiplier)
		}
		if got := ThresholdFor(tc.tier); got != tc.threshold {
			t.Errorf("ThresholdFor(%q): got %d want %d", tc.tier, got, tc.threshold)
		}
	}
}

// --- RankOf ---

func TestRankOf_StrictlyMonotonic(t *testing.T) {
	ranks := []int{
		RankOf(models.BadgeTierRookie),
		RankOf(models.BadgeTierExpert),
		RankOf(models.BadgeTierMaster),
		RankOf(models.BadgeTierPro),
	}
	for i := 1; i < len(ranks); i++ {
		if ranks[i] <= ranks[i-1] {
			t.Errorf("ranks not strictly increasing: %v", ranks)
			return
		}
	}
}

// --- EarnedTiers ---

func TestEarnedTiers(t *testing.T) {
	rookie, expert, master, pro := models.BadgeTierRookie, models.BadgeTierExpert, models.BadgeTierMaster, models.BadgeTierPro
	for _, tc := range []struct {
		streak int
		want   []models.BadgeTier
	}{
		{-1, []models.BadgeTier{}},
		{0, []models.BadgeTier{}},
		{1, []models.BadgeTier{}},
		{2, []models.BadgeTier{rookie}},
		{3, []models.BadgeTier{rookie}},
		{4, []models.BadgeTier{rookie, expert}},
		{7, []models.BadgeTier{rookie, expert}},
		{8, []models.BadgeTier{rookie, expert, master}},
		{16, []models.BadgeTier{rookie, expert, master, pro}},
		{1000, []models.BadgeTier{rookie, expert, master, pro}},
	} {
		got := EarnedTiers(tc.streak)
		// Below the first threshold the result is empty but never nil.
		if got == nil || !slices.Equal(got, tc.want) {
			t.Errorf("EarnedTiers(%d): got %#v want %v", tc.streak, got, tc.want)
		}
	}
}

// --- UserIsPro and UserReferralActive ---

// An influencer keeps referral credit active without Pro. Everyone else
// needs Pro.
func TestUserIsProAndReferralActive(t *testing.T) {
	for _, tc := range []struct {
		name       string
		user       models.User
		wantPro    bool
		wantActive bool
	}{
		{"NonProNonInfluencerFrozen", models.User{}, false, false},
		{"RookieNonInfluencerFrozen", models.User{ClaimedBadge: ptr(models.BadgeTierRookie)}, false, false},
		{"ProActive", models.User{ClaimedBadge: ptr(models.BadgeTierPro)}, true, true},
		{"InfluencerActiveWithoutPro", models.User{IsInfluencerReferrer: true}, false, true},
		{"InfluencerActiveEvenAsRookie", models.User{IsInfluencerReferrer: true, ClaimedBadge: ptr(models.BadgeTierRookie)}, false, true},
	} {
		if got := UserIsPro(tc.user); got != tc.wantPro {
			t.Errorf("%s: UserIsPro = %v, want %v", tc.name, got, tc.wantPro)
		}
		if got := UserReferralActive(tc.user); got != tc.wantActive {
			t.Errorf("%s: UserReferralActive = %v, want %v", tc.name, got, tc.wantActive)
		}
	}
}

// --- WalkStreak ---

func TestWalkStreak_EmptyWavesIsZero(t *testing.T) {
	got := WalkStreak(map[uuid.UUID]bool{}, []Wave{}, time.Now())
	if got != 0 {
		t.Errorf("got %d want 0", got)
	}
}

// Example "joining the second consecutive wave → streak = 2".
// Two closed waves, both joined.
func TestWalkStreak_TwoConsecutiveJoinedClosedWaves(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	// Newest wave first (caller sorts DESC).
	w2, id2 := wave(now.Add(-WaveCloseGrace - time.Hour)) // closed
	w1, id1 := wave(now.Add(-25 * time.Hour))             // closed
	joined := map[uuid.UUID]bool{id1: true, id2: true}
	got := WalkStreak(joined, []Wave{w2, w1}, now)
	if got != 2 {
		t.Errorf("got %d want 2", got)
	}
}

// Open-but-not-joined wave is skipped, doesn't reset.
// Wave order DESC: open-not-joined (newest), closed-joined, closed-joined.
func TestWalkStreak_OpenNotJoinedSkipped(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	wOpen, _ := wave(now.Add(1 * time.Hour))  // open, not joined → skip
	wB, idB := wave(now.Add(-25 * time.Hour)) // closed, joined
	wA, idA := wave(now.Add(-49 * time.Hour)) // closed, joined
	joined := map[uuid.UUID]bool{idA: true, idB: true}
	got := WalkStreak(joined, []Wave{wOpen, wB, wA}, now)
	if got != 2 {
		t.Errorf("got %d want 2", got)
	}
}

// Closed-not-joined wave terminates the walk; earlier waves do NOT count.
func TestWalkStreak_ClosedNotJoinedTerminates(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	wC, idC := wave(now.Add(-WaveCloseGrace - time.Hour)) // closed, joined
	wB, _ := wave(now.Add(-25 * time.Hour))               // closed, MISSED
	wA, idA := wave(now.Add(-49 * time.Hour))             // closed, joined — must NOT count
	joined := map[uuid.UUID]bool{idC: true, idA: true}
	got := WalkStreak(joined, []Wave{wC, wB, wA}, now)
	if got != 1 {
		t.Errorf("got %d want 1 (gap should reset; older joined waves do not count)", got)
	}
}

// Streak reset after miss; subsequent open wave already joined → 1.
// Wave order DESC: open-joined, closed-not-joined, closed-joined.
func TestWalkStreak_OpenJoinedAfterMiss(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	wOpen, idOpen := wave(now.Add(1 * time.Hour)) // open, joined
	wMiss, _ := wave(now.Add(-25 * time.Hour))    // closed, missed
	wOld, idOld := wave(now.Add(-49 * time.Hour)) // closed, joined — must NOT count
	joined := map[uuid.UUID]bool{idOpen: true, idOld: true}
	got := WalkStreak(joined, []Wave{wOpen, wMiss, wOld}, now)
	if got != 1 {
		t.Errorf("got %d want 1", got)
	}
}

// The wave list holds only leagues that exist. Between one slot's end and the
// next slot's row, the wave looks closed although it is not, so the walk
// must not end the streak inside the grace.
func TestWalkStreak_JustClosedNotJoinedIsWithinGrace(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	wJust, _ := wave(now.Add(-WaveCloseGrace + time.Minute)) // closed, inside the grace
	wB, idB := wave(now.Add(-25 * time.Hour))
	wA, idA := wave(now.Add(-49 * time.Hour))
	joined := map[uuid.UUID]bool{idA: true, idB: true}
	got := WalkStreak(joined, []Wave{wJust, wB, wA}, now)
	if got != 2 {
		t.Errorf("got %d want 2 (a wave inside the grace is skipped)", got)
	}
}

func TestWalkStreak_ClosedPastGraceNotJoinedTerminates(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	wPast, _ := wave(now.Add(-WaveCloseGrace - time.Minute)) // closed, past the grace
	wB, idB := wave(now.Add(-25 * time.Hour))
	joined := map[uuid.UUID]bool{idB: true}
	got := WalkStreak(joined, []Wave{wPast, wB}, now)
	if got != 0 {
		t.Errorf("got %d want 0 (a wave past the grace ends the streak)", got)
	}
}

func TestWalkStreak_AtGraceBoundaryTerminates(t *testing.T) {
	now := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	wBoundary, _ := wave(now.Add(-WaveCloseGrace))
	wOlder, olderID := wave(now.Add(-25 * time.Hour))
	joined := map[uuid.UUID]bool{olderID: true}
	if got := WalkStreak(joined, []Wave{wBoundary, wOlder}, now); got != 0 {
		t.Errorf("got %d want 0 at the exact wave-close boundary", got)
	}
}
