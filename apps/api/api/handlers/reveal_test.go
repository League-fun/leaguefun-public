package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type revealLeagueRepo struct {
	store.LeagueRepo
	league models.League
}

func (r *revealLeagueRepo) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	return r.league, nil
}

// revealParticipantRepo models the write-once column: the WHERE revealed_at IS
// NULL guard lives in SQL, so a repeat call leaves the first stamp.
type revealParticipantRepo struct {
	store.LeagueParticipantRepo
	participates bool
	revealedAt   *time.Time
	calls        int
}

func (r *revealParticipantRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	return r.participates, nil
}

func (r *revealParticipantRepo) MarkRevealedIfNull(context.Context, models.LeagueID, models.UserID) error {
	r.calls++
	if r.revealedAt == nil {
		stamped := time.Now()
		r.revealedAt = &stamped
	}
	return nil
}

type revealStore struct {
	store.Store
	leagues      *revealLeagueRepo
	participants *revealParticipantRepo
}

func (s *revealStore) League() store.LeagueRepo { return s.leagues }
func (s *revealStore) LeagueParticipant() store.LeagueParticipantRepo {
	return s.participants
}

func newRevealStore(endTime time.Time, participates bool) *revealStore {
	return &revealStore{
		leagues: &revealLeagueRepo{league: models.League{
			ID:      models.LeagueID(uuid.New()),
			EndTime: endTime,
		}},
		participants: &revealParticipantRepo{participates: participates},
	}
}

func revealLeague(t *testing.T, s *revealStore) int {
	t.Helper()
	gin.SetMode(gin.TestMode)

	app := &App{store: s}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("user_id", models.UserID("did:privy:me"))
	c.Set("user", models.User{PrivyUserID: "did:privy:me"})
	id := uuid.UUID(s.leagues.league.ID).String()
	c.Params = gin.Params{{Key: "league_id", Value: id}}
	c.Request = httptest.NewRequest(http.MethodPost, "/leagues/"+id+"/reveal", nil)

	app.HandleRevealLeague(c)
	return c.Writer.Status()
}

func TestRevealLeagueStampsOnce(t *testing.T) {
	s := newRevealStore(time.Now().Add(-time.Hour), true)

	if got := revealLeague(t, s); got != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", got)
	}
	first := s.participants.revealedAt
	if first == nil {
		t.Fatal("revealed_at = null after a reveal, want a timestamp")
	}

	// The notification and the card both open the reveal, so a second call is
	// a normal path and must not move the stamp.
	if got := revealLeague(t, s); got != http.StatusNoContent {
		t.Fatalf("repeat status = %d, want 204", got)
	}
	if s.participants.revealedAt != first {
		t.Fatal("revealed_at moved on a repeat reveal")
	}
}

func TestRevealLeagueRefusesANonParticipant(t *testing.T) {
	s := newRevealStore(time.Now().Add(-time.Hour), false)

	if got := revealLeague(t, s); got != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", got)
	}
	if s.participants.calls != 0 {
		t.Fatalf("MarkRevealedIfNull called %d times for a non-participant", s.participants.calls)
	}
}

func TestRevealLeagueRefusesALeagueThatHasNotEnded(t *testing.T) {
	s := newRevealStore(time.Now().Add(time.Hour), true)

	if got := revealLeague(t, s); got != http.StatusConflict {
		t.Fatalf("status = %d, want 409", got)
	}
	if s.participants.calls != 0 {
		t.Fatalf("MarkRevealedIfNull called %d times before the league ended", s.participants.calls)
	}
}
