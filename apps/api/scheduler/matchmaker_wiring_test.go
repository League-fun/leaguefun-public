package main

import (
	"context"
	"fmt"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// --- generateRound wires rematch avoidance in ---
//
// The avoidRematches unit tests in matchmaker_rematch_test.go all exercise the
// algorithm directly, so every one of them passes even when generateRound never
// calls it: the function and its tests can be absent together and nothing
// fails. This test fails if the call site is removed while the algorithm stays.
//
// Four participants with a previous round of (u0,u1) and (u2,u3) leave exactly
// two rematch-free pairings, so a correct generateRound produces one of them
// EVERY time. An unconstrained shuffle hits the forbidden pairing 1 time in 3,
// so over `rounds` iterations the guard is decisive rather than flaky.
func TestGenerateRound_AvoidsPreviousRoundPairings(t *testing.T) {
	const rounds = 200

	league := testLeague()
	prev := map[models.UserID]models.UserID{"u0": "u1", "u1": "u0", "u2": "u3", "u3": "u2"}

	participants := make([]models.LeagueParticipant, 4)
	for i := range participants {
		participants[i] = models.LeagueParticipant{UserID: models.UserID(fmt.Sprintf("u%d", i))}
	}

	for iter := 0; iter < rounds; iter++ {
		fake := &resolveFakeStore{
			participants: participants,
			// Latest match is a RESOLVED round 1, so newRoundNumber picks round 2.
			pending: models.Match{
				RoundNumber:    1,
				MatchTime:      league.StartTime.Add(MatchmakingInterval),
				IsAutomaticWin: boolPtr(false),
			},
			prevOpponents: prev,
			recordCreates: true,
		}

		if err := generateRound(context.Background(), fake, league); err != nil {
			t.Fatalf("iteration %d: generateRound: %v", iter, err)
		}

		if len(fake.prevOpponentRounds) != 1 || fake.prevOpponentRounds[0] != 1 {
			t.Fatalf("iteration %d: GetOpponentsByLeagueAndRound calls = %v; want exactly [1] (the immediately preceding round)",
				iter, fake.prevOpponentRounds)
		}

		if len(fake.createdPairs) != 2 {
			t.Fatalf("iteration %d: wrote %d pairs; want 2", iter, len(fake.createdPairs))
		}

		seen := map[models.UserID]bool{}
		for _, pair := range fake.createdPairs {
			if prev[pair[0]] == pair[1] {
				t.Fatalf("iteration %d: paired %s vs %s again — that is last round's pairing, and a legal alternative existed",
					iter, pair[0], pair[1])
			}
			seen[pair[0]] = true
			seen[pair[1]] = true
		}
		if len(seen) != 4 {
			t.Fatalf("iteration %d: %d distinct participants across the round's pairs; want 4 (none dropped or duplicated)",
				iter, len(seen))
		}
	}
}
