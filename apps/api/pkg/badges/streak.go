package badges

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// ComputeStreak computes a user's wave-streak. Source of truth is the
// user's confirmed wave-join history (league_participants joined to
// leagues.wave_id) — pending joins do NOT count (D-09).
//
// Algorithm (D-05):
//  1. Fetch the set of waves the user has confirmed-joined.
//  2. Fetch every wave whose enrollment has at least started, ordered DESC by
//     MAX(enrollment_start).
//  3. Walk the wave list (WalkStreak): joined → +1; open-not-joined → skip;
//     closed-not-joined → terminate.
//
// The function is read-only across users + leagues + league_participants;
// no locking. Caller passes `now` so tests can inject a deterministic
// clock.
func ComputeStreak(ctx context.Context, s store.Store, userID models.UserID, now time.Time) (int, error) {
	in, err := LoadStreakInputs(ctx, s, userID)
	if err != nil {
		return 0, err
	}
	return in.Walk(now), nil
}

// StreakInputs is what a streak is walked from. Loading it and walking it are
// separate so a caller holding a row lock can load first and walk under the
// lock: the inputs only grow, and the clock is what expires a streak.
type StreakInputs struct {
	joined map[uuid.UUID]bool
	waves  []Wave
}

// Walk returns the streak at now.
func (in StreakInputs) Walk(now time.Time) int {
	return WalkStreak(in.joined, in.waves, now)
}

// LoadStreakInputs reads the user's confirmed-joined waves (only
// league_participants) and every wave whose enrollment has started, DESC by
// max(enrollment_start).
func LoadStreakInputs(ctx context.Context, s store.Store, userID models.UserID) (StreakInputs, error) {
	joinedIDs, err := s.LeagueParticipant().ListConfirmedJoinedWaveIDs(ctx, userID)
	if err != nil {
		return StreakInputs{}, err
	}
	waves, err := s.League().ListWavesAfterEnrollmentStart(ctx)
	if err != nil {
		return StreakInputs{}, err
	}

	joined := make(map[uuid.UUID]bool, len(joinedIDs))
	for _, id := range joinedIDs {
		joined[id] = true
	}
	walkInput := make([]Wave, len(waves))
	for i, w := range waves {
		walkInput[i] = Wave{
			ID:            w.WaveID,
			EnrollmentEnd: w.EnrollmentEnd,
		}
	}
	return StreakInputs{joined: joined, waves: walkInput}, nil
}
