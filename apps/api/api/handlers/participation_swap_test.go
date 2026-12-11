package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// swapStore holds one participant row. UpdateTeamAtomic sets locked while the
// mutation runs, which is how the tests see when the clock is read.
type swapStore struct {
	store.Store
	league models.League
	row    models.LeagueParticipant
	locked bool
	writes int
}

func (s *swapStore) IsErrNotFound(err error) bool { return errors.Is(err, gorm.ErrRecordNotFound) }
func (s *swapStore) League() store.LeagueRepo     { return swapLeagueRepo{s: s} }
func (s *swapStore) LeagueParticipant() store.LeagueParticipantRepo {
	return swapParticipantRepo{s: s}
}
func (s *swapStore) CoinSnapshot() store.CoinSnapshotRepo { return swapSnapshotRepo{} }

type swapLeagueRepo struct {
	store.LeagueRepo
	s *swapStore
}

func (r swapLeagueRepo) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	return r.s.league, nil
}

type swapParticipantRepo struct {
	store.LeagueParticipantRepo
	s *swapStore
}

func (r swapParticipantRepo) UpdateTeamAtomic(_ context.Context, _ models.LeagueID, _ models.UserID, mutate func(models.LeagueParticipant) (models.LeagueParticipant, error)) error {
	r.s.locked = true
	defer func() { r.s.locked = false }()
	updated, err := mutate(r.s.row)
	if err != nil {
		return err
	}
	r.s.row = updated
	r.s.writes++
	return nil
}

type swapSnapshotRepo struct{ store.CoinSnapshotRepo }

func (swapSnapshotRepo) GetClosestAtOrBefore(_ context.Context, coins []models.CoinID, at time.Time) (map[models.CoinID]models.CoinSnapshot, error) {
	out := make(map[models.CoinID]models.CoinSnapshot, len(coins))
	for _, coin := range coins {
		out[coin] = models.CoinSnapshot{Time: at, CoinID: coin, CoinValue: 1}
	}
	return out, nil
}

// newSwapStore is a version 2 participant in a running league. The request in
// runSwap exchanges its captain with players[0].
func newSwapStore(start, end time.Time, events []models.SwapEvent) *swapStore {
	encoded, _ := json.Marshal(events)
	return &swapStore{
		league: models.League{StartTime: start, EndTime: end},
		row: models.LeagueParticipant{
			Captain: "a", Players: pgarray.StringArray{"b", "c", "d", "e"},
			SwapEvents: string(encoded), ScoringVersion: 2,
		},
	}
}

func runSwap(t *testing.T, s *swapStore, clock func() time.Time) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	body := `{"captain":"b","players":["a","c","d","e"],"reserves":[]}`
	c.Request = httptest.NewRequest(http.MethodPost, "/swap", bytes.NewBufferString(body))
	c.Params = gin.Params{{Key: "league_id", Value: uuid.NewString()}}
	c.Set("user", models.User{PrivyUserID: "did:privy:swapper"})
	app := &App{store: s, now: clock}
	app.HandleSwapTeam(c)
	return rec
}

func storedEvents(t *testing.T, s *swapStore) []models.SwapEvent {
	t.Helper()
	var events []models.SwapEvent
	if err := json.Unmarshal([]byte(s.row.SwapEvents), &events); err != nil {
		t.Fatal(err)
	}
	return events
}

// A stamp read before the lock lets a later commit carry an earlier time.
func TestHandleSwapTeam_StampsUnderTheLock(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	beforeLock, underLock := start.Add(time.Minute), start.Add(2*time.Minute)
	s := newSwapStore(start, start.Add(24*time.Hour), nil)
	rec := runSwap(t, s, func() time.Time {
		if s.locked {
			return underLock
		}
		return beforeLock
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", rec.Code, rec.Body)
	}
	events := storedEvents(t, s)
	if len(events) != 2 {
		t.Fatalf("events = %+v, want captain and players[0]", events)
	}
	for _, ev := range events {
		if !ev.OccurredAt.Equal(underLock) {
			t.Errorf("event %s stamped %v, want the under-lock time %v", ev.Slot, ev.OccurredAt, underLock)
		}
	}
}

// Scoring sorts by OccurredAt, so a new event never precedes a stored one.
func TestHandleSwapTeam_StampNeverPrecedesStoredEvents(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	stored := start.Add(10 * time.Minute)
	s := newSwapStore(start, start.Add(24*time.Hour), []models.SwapEvent{{Slot: "players[1]", IncomingCoinID: "c", OutgoingCoinID: "x", OccurredAt: stored}})
	rec := runSwap(t, s, func() time.Time { return start.Add(5 * time.Minute) })
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", rec.Code, rec.Body)
	}
	events := storedEvents(t, s)
	if len(events) != 3 {
		t.Fatalf("events = %+v, want the stored one and two new ones", events)
	}
	for _, ev := range events[1:] {
		if ev.OccurredAt.Before(stored) {
			t.Errorf("event %s stamped %v, before the stored event at %v", ev.Slot, ev.OccurredAt, stored)
		}
	}
}

// The end gate reads the under-lock stamp, so a swap that waited past the end is refused.
func TestHandleSwapTeam_EndGateReadsTheLockedStamp(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	end := start.Add(30 * time.Minute)
	s := newSwapStore(start, end, nil)
	rec := runSwap(t, s, func() time.Time {
		if s.locked {
			return end.Add(time.Second)
		}
		return end.Add(-time.Second)
	})
	if rec.Code != http.StatusBadRequest || s.writes != 0 {
		t.Fatalf("status = %d, writes = %d; want 400 and no write", rec.Code, s.writes)
	}
}

// A stamp lifted to a stored event's time is gated against the end again.
func TestHandleSwapTeam_LiftedStampIsGatedAgainstTheEnd(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	end := start.Add(30 * time.Minute)
	s := newSwapStore(start, end, []models.SwapEvent{{Slot: "players[1]", IncomingCoinID: "c", OutgoingCoinID: "x", OccurredAt: end.Add(time.Second)}})
	rec := runSwap(t, s, func() time.Time { return end.Add(-time.Minute) })
	if rec.Code != http.StatusBadRequest || s.writes != 0 {
		t.Fatalf("status = %d, writes = %d; want 400 and no write", rec.Code, s.writes)
	}
}
