package handlers

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// claimStore serves an open wave in front of two joined waves: a streak of 2,
// rookie, until the open wave closes at closesAt plus the grace. ClaimBadgeAtomic
// sets locked while the decider runs.
type claimStore struct {
	store.Store
	open     uuid.UUID
	joined   []uuid.UUID
	closesAt time.Time
	locked   bool
	written  bool
}

func (s *claimStore) User() store.UserRepo     { return claimUserRepo{s: s} }
func (s *claimStore) League() store.LeagueRepo { return claimLeagueRepo{s: s} }
func (s *claimStore) LeagueParticipant() store.LeagueParticipantRepo {
	return claimParticipantRepo{s: s}
}

type claimUserRepo struct {
	store.UserRepo
	s *claimStore
}

func (r claimUserRepo) ClaimBadgeAtomic(_ context.Context, userID models.UserID, decide store.ClaimDecider, _ time.Time) (models.User, string, error) {
	r.s.locked = true
	defer func() { r.s.locked = false }()
	d, err := decide(models.User{PrivyUserID: userID})
	if err != nil || d.ErrCode != "" {
		return models.User{}, d.ErrCode, err
	}
	r.s.written = d.Write
	return models.User{PrivyUserID: userID, ClaimedBadge: &d.Tier}, "", nil
}

type claimLeagueRepo struct {
	store.LeagueRepo
	s *claimStore
}

func (r claimLeagueRepo) ListWavesAfterEnrollmentStart(context.Context) ([]store.Wave, error) {
	return []store.Wave{
		{WaveID: r.s.open, EnrollmentEnd: r.s.closesAt},
		{WaveID: r.s.joined[0], EnrollmentEnd: r.s.closesAt.Add(-24 * time.Hour)},
		{WaveID: r.s.joined[1], EnrollmentEnd: r.s.closesAt.Add(-48 * time.Hour)},
	}, nil
}

type claimParticipantRepo struct {
	store.LeagueParticipantRepo
	s *claimStore
}

func (r claimParticipantRepo) ListConfirmedJoinedWaveIDs(context.Context, models.UserID) ([]uuid.UUID, error) {
	return r.s.joined, nil
}

// claimRookieWhileOpenWaveCloses claims rookie with a clock that reads before
// the close outside the lock and lockedAt under it.
func claimRookieWhileOpenWaveCloses(t *testing.T, lockedAt func(closesAt time.Time) time.Time) (*claimStore, string) {
	t.Helper()
	closesAt := time.Now()
	s := &claimStore{open: uuid.New(), joined: []uuid.UUID{uuid.New(), uuid.New()}, closesAt: closesAt}
	app := &App{store: s, now: func() time.Time {
		if s.locked {
			return lockedAt(closesAt)
		}
		return closesAt
	}}
	_, errCode, err := app.claimBadge(context.Background(), "did:privy:claimer", models.BadgeTierRookie, badges.ClaimSourceEarned)
	if err != nil {
		t.Fatal(err)
	}
	return s, errCode
}

// A streak read before the lock grants a tier the streak lost while the claim waited.
func TestClaimBadge_StreakIsReadUnderTheLock(t *testing.T) {
	s, errCode := claimRookieWhileOpenWaveCloses(t, func(closesAt time.Time) time.Time {
		return closesAt.Add(badges.WaveCloseGrace + time.Second)
	})
	if errCode != "tier_not_earned" || s.written {
		t.Fatalf("errCode = %q, written = %v; want tier_not_earned and no write", errCode, s.written)
	}
}

// The control: with the wave still open under the lock, the claim writes.
func TestClaimBadge_StreakStillOpenUnderTheLockWrites(t *testing.T) {
	s, errCode := claimRookieWhileOpenWaveCloses(t, func(closesAt time.Time) time.Time { return closesAt })
	if errCode != "" || !s.written {
		t.Fatalf("errCode = %q, written = %v; want a write", errCode, s.written)
	}
}

// A purchase skips the streak threshold. No source skips no-downgrade. A
// claim of the tier already held writes nothing and is not an error.
func TestDecideClaim(t *testing.T) {
	tier := func(b models.BadgeTier) *models.BadgeTier { return &b }
	for _, tc := range []struct {
		name      string
		current   *models.BadgeTier
		target    models.BadgeTier
		streak    int
		source    badges.ClaimSource
		wantWrite bool
		wantErr   string
	}{
		{"EarnedBelowThreshold", nil, models.BadgeTierRookie, 1, badges.ClaimSourceEarned, false, "tier_not_earned"},
		{"EarnedAtThreshold", nil, models.BadgeTierRookie, 2, badges.ClaimSourceEarned, true, ""},
		{"EarnedUpgrade", tier(models.BadgeTierRookie), models.BadgeTierExpert, 4, badges.ClaimSourceEarned, true, ""},
		{"Downgrade", tier(models.BadgeTierPro), models.BadgeTierRookie, 100, badges.ClaimSourceEarned, false, "downgrade_not_allowed"},
		{"IdempotentSameTier", tier(models.BadgeTierExpert), models.BadgeTierExpert, 100, badges.ClaimSourceEarned, false, ""},
		{"PurchasedBelowThreshold", nil, models.BadgeTierPro, 0, badges.ClaimSourcePurchased, true, ""},
		{"PurchasedDowngrade", tier(models.BadgeTierPro), models.BadgeTierRookie, 0, badges.ClaimSourcePurchased, false, "downgrade_not_allowed"},
	} {
		gotWrite, gotErr := decideClaim(tc.current, tc.target, tc.streak, tc.source)
		if gotWrite != tc.wantWrite || gotErr != tc.wantErr {
			t.Errorf("%s: decideClaim = (%v, %q), want (%v, %q)", tc.name, gotWrite, gotErr, tc.wantWrite, tc.wantErr)
		}
	}
}
