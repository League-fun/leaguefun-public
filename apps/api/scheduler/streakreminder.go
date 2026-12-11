package main

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// streakReminderLead is how long before a wave's enrollment closes the warning
// goes out.
//
// One hour, and the number is load-bearing rather than arbitrary: a DB CHECK
// pins `enrollment_end = start_time` on every league, so this is simultaneously
// "an hour before the leagues start" and "an hour left to join them". Any
// shorter and a player asleep or commuting cannot act on it; any longer and the
// deadline is not yet the reason to move.
const streakReminderLead = time.Hour

// streakReminderCandidateWaves is how far back the tick looks for people who
// might have a streak going.
//
// Deliberately WIDER than it needs to be. A streak survives only by joining the
// most recent CLOSED wave, so one wave back is normally enough — but waves can
// overlap while staggering, and a candidate set that is slightly too big costs
// a few extra WalkStreak evaluations while one that is too small silently drops
// somebody's streak warning. Correctness lives in the walk, not here; this only
// decides who gets walked.
const streakReminderCandidateWaves = 3

// runStreakReminders warns everyone who is about to lose a streak by sitting
// out the wave that closes within the hour.
//
// Why this exists at all: badges.WalkStreak treats an OPEN wave you have not
// joined as skipped — costing nothing — and a CLOSED one as the end of the
// streak. So a player's streak does not decay; it survives untouched right up
// to a deadline and then goes to zero all at once, with nothing in the app
// having said so. This is the only warning they get.
//
// The whole tick is advisory. Every failure logs and returns; nothing here may
// interfere with the league, snapshot or distribution ticks it shares a
// process with.
func runStreakReminders(ctx context.Context, s store.Store, now time.Time) {
	// The SAME wave list ComputeStreak uses — one GROUP BY, ~50-150 rows a year,
	// ordered newest-first. WalkStreak uses it to decide whether a candidate
	// still has a streak. The reminder trigger below uses the raw enrollment end
	// because joining stops then, before the grace delays streak loss.
	waves, err := s.League().ListWavesAfterEnrollmentStart(ctx)
	if err != nil {
		logErrorf("Streak reminder: list waves: %v\n", err)
		return
	}

	// Translated ONCE, not per user: WalkStreak takes badges.Wave, and the
	// mapping is the same one ComputeStreak does. Building it inside the
	// per-candidate loop would rebuild the whole wave list for every player.
	walkInput := make([]badges.Wave, len(waves))
	for i, w := range waves {
		walkInput[i] = badges.Wave{ID: w.WaveID, EnrollmentEnd: w.EnrollmentEnd}
	}

	deadline := now.Add(streakReminderLead)
	for _, wave := range waves {
		// Warn before the last known league stops enrolling. Adding
		// WaveCloseGrace here would warn after the player can no longer join.
		// The payload also carries this raw enrollment deadline.
		if !wave.EnrollmentEnd.After(now) || wave.EnrollmentEnd.After(deadline) {
			continue
		}
		remindWaveStreaks(ctx, s, waves, walkInput, wave, now)
	}
}

// remindWaveStreaks handles one closing wave.
func remindWaveStreaks(
	ctx context.Context,
	s store.Store,
	waves []store.Wave,
	walkInput []badges.Wave,
	closing store.Wave,
	now time.Time,
) {
	enrolled, err := s.LeagueParticipant().ListUserIDsByWave(ctx, closing.WaveID)
	if err != nil {
		logErrorf("Streak reminder [%s]: list enrolled: %v\n", closing.WaveID, err)
		return
	}
	enrolledSet := make(map[models.UserID]bool, len(enrolled))
	for _, id := range enrolled {
		enrolledSet[id] = true
	}

	candidates, err := streakCandidates(ctx, s, waves, closing, enrolledSet)
	if err != nil {
		logErrorf("Streak reminder [%s]: candidates: %v\n", closing.WaveID, err)
		return
	}
	if len(candidates) == 0 {
		return
	}

	joinedByUser, err := s.LeagueParticipant().ListConfirmedJoinedWaveIDsBulk(ctx, candidates)
	if err != nil {
		logErrorf("Streak reminder [%s]: joined waves: %v\n", closing.WaveID, err)
		return
	}

	var warned, atRisk int
	for _, userID := range candidates {
		joined := make(map[uuid.UUID]bool, len(joinedByUser[userID]))
		for _, id := range joinedByUser[userID] {
			joined[id] = true
		}

		// The authority. Not a reimplementation of the streak rules — the same
		// pure function /streak and the badge ladder are computed from, so a
		// player can never be warned about a streak the profile does not show.
		streak := badges.WalkStreak(joined, walkInput, now)
		if streak == 0 {
			// Nothing to lose. The common case among candidates, and the reason
			// the candidate query is allowed to over-collect.
			continue
		}
		atRisk++

		created, err := notifications.EmitStreakAtRisk(ctx, s, Pusher, userID, notifications.StreakAtRiskPayload{
			WaveID:        closing.WaveID,
			Streak:        streak,
			EnrollmentEnd: closing.EnrollmentEnd,
		})
		if err != nil {
			logErrorf("Streak reminder [%s]: emit for %s: %v\n", closing.WaveID, userID, err)
			continue
		}
		if created {
			warned++
		}
	}

	// Only when something actually went out: this tick runs every few minutes
	// through the whole final hour, and after the first pass every subsequent
	// one is a no-op that must not fill the log.
	if warned > 0 {
		logf("Streak reminder [%s]: warned %d of %d at-risk players, enrollment closes %s\n",
			closing.WaveID, warned, atRisk, closing.EnrollmentEnd.Format(time.RFC3339))
	}
}

// streakCandidates returns who is worth running the walk for: players who
// joined one of the last few waves and are NOT in the closing one.
//
// Being in the closing wave is the whole point of the reminder, so those users
// are excluded first — they have already done the thing it would ask for.
func streakCandidates(
	ctx context.Context,
	s store.Store,
	waves []store.Wave,
	closing store.Wave,
	enrolled map[models.UserID]bool,
) ([]models.UserID, error) {
	seen := make(map[models.UserID]bool)
	var candidates []models.UserID

	// `waves` is newest-first, so this walks back from the closing wave.
	looked := 0
	for _, wave := range waves {
		if wave.WaveID == closing.WaveID {
			continue
		}
		if looked >= streakReminderCandidateWaves {
			break
		}
		looked++

		users, err := s.LeagueParticipant().ListUserIDsByWave(ctx, wave.WaveID)
		if err != nil {
			return nil, err
		}
		for _, id := range users {
			if enrolled[id] || seen[id] {
				continue
			}
			seen[id] = true
			candidates = append(candidates, id)
		}
	}
	return candidates, nil
}
