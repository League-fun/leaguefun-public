package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/google/uuid"
)

// NOTE ON CALL COUNTS: each drainPendingRounds iteration performs THREE
// GetLowestPendingRound lookups: its own, one inside resolveRound, which
// re-derives its target round via nextPendingRoundNumber (it has to, since
// matchmakeAll calls resolveRound directly without a drain loop), and one in
// the inline generateRound gate. The first two return the same row against the
// real store, so the repeat is a cheap query and not a correctness issue. The
// scripted sequences below account for it: a round that survives one full
// iteration must appear three times.

// drainFixture builds a league whose window is far in the past (so resolveRound's
// due-time gate always passes) plus a fake store holding one pending
// match that resolveRound can actually resolve. pendingRoundSeq scripts what
// GetLowestPendingRound reports on each successive call, which is what drives
// drainPendingRounds' loop.
func drainFixture(t *testing.T, pendingRoundSeq []int) (models.League, *resolveFakeStore) {
	t.Helper()

	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(20 * MatchmakingInterval),
	}

	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "b", Captain: "eth", Players: players},
		},
		pending: models.Match{
			ID:          matchID,
			LeagueID:    league.ID,
			RoundNumber: 1,
			MatchTime:   start.Add(MatchmakingInterval),
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "eth", Players: players},
		},
		pendingRoundSeq: pendingRoundSeq,
	}
	return league, f
}

func TestDrainPendingRounds_NoopWhenFullyResolved(t *testing.T) {
	league, f := drainFixture(t, []int{0})

	if err := drainPendingRounds(context.Background(), f, league); err != nil {
		t.Fatalf("a fully-resolved league must drain cleanly, got: %v", err)
	}
	// One lookup, then an immediate return — no resolution attempted.
	if f.pendingRoundIdx != 1 {
		t.Errorf("expected exactly 1 pending-round lookup, got %d", f.pendingRoundIdx)
	}
}

func TestDrainPendingRounds_DrainsBacklogOldestFirst(t *testing.T) {
	// Rounds 9 and 10 pending below a resolved latest round — the shape
	// scheduler downtime leaves behind.
	// Reported ascending, then clear. Each round appears three times (see the
	// call-count note above), so this is: resolve 9, resolve 10, then nothing
	// pending.
	league, f := drainFixture(t, []int{9, 9, 9, 10, 10, 10, 0})

	if err := drainPendingRounds(context.Background(), f, league); err != nil {
		t.Fatalf("expected the backlog to drain, got: %v", err)
	}
	// 2 iterations x 3 lookups + 1 final clear-check.
	if f.pendingRoundIdx != 7 {
		t.Errorf("expected 7 lookups (9, 9, 9, 10, 10, 10, clear), got %d", f.pendingRoundIdx)
	}
}

func TestDrainPendingRounds_RefusesWhenRoundStaysPending(t *testing.T) {
	// resolveRound reports success but the round is still pending. This must
	// fail rather than loop, and — critically — must NOT let the caller proceed
	// to score a league on incomplete points.
	league, f := drainFixture(t, []int{4, 4})

	err := drainPendingRounds(context.Background(), f, league)
	if err == nil {
		t.Fatal("expected an error when a round stays pending after resolveRound")
	}
	if !strings.Contains(err.Error(), "still pending") {
		t.Errorf("error should name the no-progress condition, got: %v", err)
	}
	// Bailed on detecting no progress rather than spinning to maxDrainRounds.
	if f.pendingRoundIdx > 4 {
		t.Errorf("expected an early bail, but made %d lookups", f.pendingRoundIdx)
	}
}

// TestDrainPendingRounds_BoundedAgainstUnendingBacklog pins the loop bound: an
// ever-advancing pending round must terminate rather than spin forever.
func TestDrainPendingRounds_BoundedAgainstUnendingBacklog(t *testing.T) {
	// Each round three times, so the drain always sees forward progress and never
	// trips the no-progress guard — isolating the iteration bound as the thing
	// that stops the loop.
	seq := make([]int, 0, 3*(maxDrainRounds+10))
	for i := 1; i <= maxDrainRounds+10; i++ {
		seq = append(seq, i, i, i)
	}
	league, f := drainFixture(t, seq)

	err := drainPendingRounds(context.Background(), f, league)
	if err == nil {
		t.Fatal("expected the drain bound to trip")
	}
	if !strings.Contains(err.Error(), "drain iterations") {
		t.Errorf("error should name the iteration bound, got: %v", err)
	}
	// Three lookups per iteration, so the bound caps lookups at 3*maxDrainRounds.
	if f.pendingRoundIdx > 3*maxDrainRounds {
		t.Errorf("made %d lookups, exceeding the maxDrainRounds=%d bound",
			f.pendingRoundIdx, maxDrainRounds)
	}
}
