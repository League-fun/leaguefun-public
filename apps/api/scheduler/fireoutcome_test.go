package main

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// nonceFakeFireRepo records what createOneTier settles each fire as.
type nonceFakeFireRepo struct {
	mu       sync.Mutex
	outcomes []settledFire
}

type settledFire struct {
	jobID     uuid.UUID
	fireAt    time.Time
	status    string
	reason    string
	pendingID *uuid.UUID
}

func (r *nonceFakeFireRepo) SetOutcome(
	_ context.Context, jobID uuid.UUID, fireAt time.Time,
	status, reason string, _, pendingID *uuid.UUID,
) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.outcomes = append(r.outcomes, settledFire{jobID, fireAt, status, reason, pendingID})
	return nil
}

func (r *nonceFakeFireRepo) RecordFire(context.Context, models.ScheduledJobFire) error {
	panic("nonceFakeFireRepo: RecordFire not implemented")
}

var _ store.ScheduledJobFireRepo = (*nonceFakeFireRepo)(nil)

// engineMints builds what the schedule engine hands the broadcast loop: a real
// job and a real fire, so createOneTier has a row to settle.
//
// Anchored to now, because createOneTier refuses a league whose enrollment
// window has already closed.
func engineMints(n int) []plannedMint {
	start := time.Now().UTC()
	end := start.Add(12 * time.Hour)
	interval := int64(36 * time.Hour)
	anchor := start
	out := make([]plannedMint, n)
	for i := range out {
		job := models.ScheduledJob{
			ID:                   uuid.New(),
			DisplayName:          "Engine League",
			Kind:                 models.KindInterval,
			AnchorAt:             &anchor,
			IntervalNs:           &interval,
			WaveKey:              "engine",
			WaveWindowNs:         interval,
			EnrollmentDurationNs: int64(12 * time.Hour),
			LeagueDurationNs:     int64(24 * time.Hour),
			RoundDurationNs:      int64(12 * time.Hour),
			EntryFeeCents:        1000,
		}
		out[i] = plannedMint{
			job:    job,
			index:  i + 1,
			waveID: uuid.New(),
			coins:  []models.CoinID{"btc", "eth"},
			fire: schedule.PlannedFire{
				FireAt: start, EnrollmentStart: start, EnrollmentEnd: end,
				StartTime: end, EndTime: end.Add(72 * time.Hour),
			},
		}
	}
	return out
}

// A claimed fire is not terminal: it means a mint may be on the wire. A mint
// that lands has to say so, or the row never names its league and
// ClaimForManualMint refuses it forever.
func TestCreateOneTier_AMinedLeagueSettlesItsFireAsMinted(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5}
	st := newNonceFakeStore()
	mints := engineMints(1)

	if err := scheduleTiers(context.Background(), st, vs, auth, chain, mints); err != nil {
		t.Fatalf("scheduleTiers: %v", err)
	}

	if len(st.fireRepo.outcomes) != 1 {
		t.Fatalf("settled %d fires, want 1", len(st.fireRepo.outcomes))
	}
	got := st.fireRepo.outcomes[0]
	if got.status != models.FireMinted {
		t.Errorf("status = %q, want minted", got.status)
	}
	if got.jobID != mints[0].job.ID || !got.fireAt.Equal(mints[0].fire.FireAt) {
		t.Errorf("settled (%s, %s), want this mint's own job and fire", got.jobID, got.fireAt)
	}
	if got.pendingID == nil {
		t.Error("a minted fire must name the pending league it produced")
	}
}

// A failure that provably did not consume the voucher nonce is terminal for
// this fire. Leaving it claimed would block the by-hand mint that answers it.
func TestCreateOneTier_AFailedBroadcastSettlesItsFireAsFailed(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5, failBroadcastOn: 1}
	st := newNonceFakeStore()

	if err := scheduleTiers(context.Background(), st, vs, auth, chain, engineMints(1)); err == nil {
		t.Fatal("scheduleTiers reported success on a failed broadcast")
	}

	if len(st.fireRepo.outcomes) != 1 {
		t.Fatalf("settled %d fires, want 1", len(st.fireRepo.outcomes))
	}
	got := st.fireRepo.outcomes[0]
	if got.status != models.FireFailed {
		t.Errorf("status = %q, want failed", got.status)
	}
	if got.reason == "" {
		t.Error("a failed fire must record why, or an operator cannot act on it")
	}
	if got.pendingID != nil {
		t.Error("the revert cleanup deletes the pending row; naming it would dangle")
	}
}

func TestFireOutcomeReason(t *testing.T) {
	if got := fireOutcomeReason(nil); got != "" {
		t.Errorf("fireOutcomeReason(nil) = %q, want empty", got)
	}
	long := errorString(strings.Repeat("x", 900))
	got := fireOutcomeReason(long)
	if len([]rune(got)) != maxFireReason+1 {
		t.Errorf("a 900-character error rendered %d runes, want %d", len([]rune(got)), maxFireReason+1)
	}
}

type errorString string

func (e errorString) Error() string { return string(e) }
