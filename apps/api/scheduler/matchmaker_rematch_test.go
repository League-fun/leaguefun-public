package main

import (
	"fmt"
	"math/rand"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// --- avoidRematches tests: never pair the same two players in consecutive rounds ---

// rematchParticipants builds n participants with stable, readable user ids
// (u0, u1, ...). Only UserID matters to avoidRematches.
func rematchParticipants(n int) []models.LeagueParticipant {
	out := make([]models.LeagueParticipant, n)
	for i := range out {
		out[i] = models.LeagueParticipant{UserID: models.UserID(fmt.Sprintf("u%d", i))}
	}
	return out
}

// pairingOf reads the round's pairs off the pairable prefix, mirroring how
// generateRound consumes the slice: indices (0,1), (2,3), ...
func pairingOf(participants []models.LeagueParticipant, n int) map[models.UserID]models.UserID {
	out := make(map[models.UserID]models.UserID, n)
	for i := 0; i+1 < n; i += 2 {
		a, b := participants[i].UserID, participants[i+1].UserID
		out[a] = b
		out[b] = a
	}
	return out
}

// countRematches reports how many of the round's pairs repeat prev.
func countRematches(participants []models.LeagueParticipant, n int, prev map[models.UserID]models.UserID) int {
	count := 0
	for i := 0; i+1 < n; i += 2 {
		if opp, ok := prev[participants[i].UserID]; ok && opp == participants[i+1].UserID {
			count++
		}
	}
	return count
}

// pairableN is generateRound's rule for the pairable prefix: with odd N the bye
// recipient sits at the last index and is excluded.
func pairableN(total int) int {
	if total%2 == 1 {
		return total - 1
	}
	return total
}

func TestAvoidRematches_NoPreviousRound_IsNoOp(t *testing.T) {
	participants := rematchParticipants(8)
	before := pairingOf(participants, 8)

	if forced := avoidRematches(participants, 8, nil); forced != 0 {
		t.Errorf("avoidRematches(_, 8, nil) = %d; want 0", forced)
	}

	after := pairingOf(participants, 8)
	for u, opp := range before {
		if after[u] != opp {
			t.Errorf("round-1 pairing must be untouched: %s faced %s, now faces %s", u, opp, after[u])
		}
	}
}

func TestAvoidRematches_BreaksUpEveryRepeatedPair(t *testing.T) {
	participants := rematchParticipants(8)
	// Previous round == the current order, so all four pairs are rematches.
	prev := pairingOf(participants, 8)

	forced := avoidRematches(participants, 8, prev)
	if forced != 0 {
		t.Errorf("avoidRematches = %d forced rematches; want 0 (8 players always leave a legal alternative)", forced)
	}
	if got := countRematches(participants, 8, prev); got != 0 {
		t.Errorf("%d pair(s) still repeat the previous round; want 0", got)
	}
}

func TestAvoidRematches_KeepsEveryoneExactlyOnce(t *testing.T) {
	participants := rematchParticipants(8)
	prev := pairingOf(participants, 8)

	avoidRematches(participants, 8, prev)

	seen := make(map[models.UserID]int, 8)
	for _, p := range participants {
		seen[p.UserID]++
	}
	if len(seen) != 8 {
		t.Fatalf("participant set changed: got %d distinct users, want 8", len(seen))
	}
	for u, c := range seen {
		if c != 1 {
			t.Errorf("user %s appears %d times; repair must permute, never duplicate or drop", u, c)
		}
	}
}

func TestAvoidRematches_TwoPlayerLeague_RematchIsUnavoidable(t *testing.T) {
	participants := rematchParticipants(2)
	prev := pairingOf(participants, 2)

	// The only possible pair IS last round's pair. The function must report the
	// forced rematch and return rather than spin looking for an alternative.
	if forced := avoidRematches(participants, 2, prev); forced != 1 {
		t.Errorf("avoidRematches(2 players) = %d; want 1 forced rematch", forced)
	}
	if got := countRematches(participants, 2, prev); got != 1 {
		t.Errorf("countRematches = %d; want 1 — the pair cannot change", got)
	}
}

func TestAvoidRematches_OddN_LeavesByeRecipientParked(t *testing.T) {
	const total = 7
	n := pairableN(total) // 6 — index 6 is the issue-#145 bye recipient
	participants := rematchParticipants(total)
	bye := participants[total-1].UserID
	prev := pairingOf(participants, n)

	avoidRematches(participants, n, prev)

	if got := participants[total-1].UserID; got != bye {
		t.Errorf("bye recipient moved: last index is %s, want %s — resolveRound attaches the bye row to whoever is unpaired", got, bye)
	}
	if got := countRematches(participants, n, prev); got != 0 {
		t.Errorf("%d pair(s) still repeat the previous round; want 0", got)
	}
}

func TestAvoidRematches_OneSidedPreviousMap_StillConstrains(t *testing.T) {
	participants := rematchParticipants(4)
	// Only the a→b direction recorded. The check must catch it from either side.
	prev := map[models.UserID]models.UserID{
		participants[1].UserID: participants[0].UserID,
	}

	avoidRematches(participants, 4, prev)

	if participants[0].UserID == "u0" && participants[1].UserID == "u1" {
		t.Error("pair (u0,u1) survived a one-sided previous-round map; the rematch check must be symmetric")
	}
}

// TestAvoidRematches_RandomizedNeverLeavesAnAvoidableRematch is the property
// that matters in production: whatever rand.Shuffle hands over, a league of 4+
// always comes out with zero back-to-back rematches. 4+ is not arbitrary — the
// previous round is a matching, so each player has exactly one forbidden
// opponent and a legal repair provably exists above 2 players.
func TestAvoidRematches_RandomizedNeverLeavesAnAvoidableRematch(t *testing.T) {
	rng := rand.New(rand.NewSource(1))

	for _, total := range []int{4, 5, 6, 7, 8, 9, 12, 16, 21, 40} {
		n := pairableN(total)
		for trial := 0; trial < 200; trial++ {
			participants := rematchParticipants(total)
			prev := pairingOf(participants, n)

			// Shuffle exactly as generateRound does — odd N keeps the bye parked.
			rng.Shuffle(n, func(i, j int) {
				participants[i], participants[j] = participants[j], participants[i]
			})

			forced := avoidRematches(participants, n, prev)
			if forced != 0 {
				t.Fatalf("total=%d trial=%d: %d forced rematch(es); want 0", total, trial, forced)
			}
			if got := countRematches(participants, n, prev); got != 0 {
				t.Fatalf("total=%d trial=%d: %d rematch(es) survived repair", total, trial, got)
			}

			seen := make(map[models.UserID]bool, total)
			for _, p := range participants {
				if seen[p.UserID] {
					t.Fatalf("total=%d trial=%d: duplicate participant %s after repair", total, trial, p.UserID)
				}
				seen[p.UserID] = true
			}
		}
	}
}
