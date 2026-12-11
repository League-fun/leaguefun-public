package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

const nextMatchCaller = models.UserID("did:privy:caller")

// nextMatchMatchRepo answers the four reads HandleGetNextMatch makes. The
// caller has no pending row in every case, which is the bye question.
type nextMatchMatchRepo struct {
	store.MatchRepo

	lowestPending int
	paired        map[models.UserID]models.UserID
	pending       []models.Match
}

func (r *nextMatchMatchRepo) GetNextPendingForUser(context.Context, models.LeagueID, models.UserID) (store.NextPendingMatch, error) {
	return store.NextPendingMatch{}, errMembershipNotFound
}

func (r *nextMatchMatchRepo) GetLowestPendingRound(context.Context, models.LeagueID) (int, error) {
	return r.lowestPending, nil
}

func (r *nextMatchMatchRepo) GetOpponentsByLeagueAndRound(context.Context, models.LeagueID, int) (map[models.UserID]models.UserID, error) {
	return r.paired, nil
}

func (r *nextMatchMatchRepo) GetPendingByLeagueAndRound(context.Context, models.LeagueID, int) ([]models.Match, error) {
	return r.pending, nil
}

type nextMatchParticipantRepo struct {
	store.LeagueParticipantRepo

	count int
}

func (r *nextMatchParticipantRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	return true, nil
}

func (r *nextMatchParticipantRepo) CountByLeague(context.Context, models.LeagueID) (int, error) {
	return r.count, nil
}

type nextMatchStore struct {
	*fakeMembershipStore
	matches      *nextMatchMatchRepo
	participants *nextMatchParticipantRepo
}

func (s nextMatchStore) Match() store.MatchRepo { return s.matches }

func (s nextMatchStore) LeagueParticipant() store.LeagueParticipantRepo { return s.participants }

func serveNextMatch(t *testing.T, participants int, matches *nextMatchMatchRepo) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	app := &App{store: nextMatchStore{
		fakeMembershipStore: &fakeMembershipStore{leagueRepo: &fakeMembershipLeagueRepo{}},
		matches:             matches,
		participants:        &nextMatchParticipantRepo{count: participants},
	}}
	router := gin.New()
	router.GET("/leagues/:league_id/next-match", func(c *gin.Context) {
		c.Set("user_id", string(nextMatchCaller))
		c.Set("user", models.User{PrivyUserID: nextMatchCaller})
		app.HandleGetNextMatch(c)
	})
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/leagues/"+uuid.NewString()+"/next-match", nil)
	router.ServeHTTP(w, req)
	return w
}

func TestNextMatchNoPendingRoundIs204(t *testing.T) {
	w := serveNextMatch(t, 3, &nextMatchMatchRepo{})
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body %s", w.Code, w.Body.String())
	}
}

// The matchmaker writes no row for an odd-N bye until the round resolves, so a
// 204 here told the bye player that no match was scheduled.
func TestNextMatchUnpairedCallerGetsTheBye(t *testing.T) {
	matchTime := time.Date(2026, 10, 22, 12, 0, 0, 0, time.UTC)
	w := serveNextMatch(t, 3, &nextMatchMatchRepo{
		lowestPending: 1,
		paired:        map[models.UserID]models.UserID{"did:privy:a": "did:privy:b", "did:privy:b": "did:privy:a"},
		pending:       []models.Match{{RoundNumber: 1, MatchTime: matchTime}},
	})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", w.Code, w.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["bye"] != true || body["opponent"] != nil || body["round_number"] != float64(1) {
		t.Fatalf("body = %v, want bye round 1 with a null opponent", body)
	}
	if body["match_time"] != "2026-10-22T12:00:00Z" {
		t.Fatalf("match_time = %v", body["match_time"])
	}
}

// A pair resolved before a scheduler failure has no pending row. It is not a
// bye.
func TestNextMatchResolvedPairIsNotABye(t *testing.T) {
	w := serveNextMatch(t, 3, &nextMatchMatchRepo{
		lowestPending: 1,
		paired:        map[models.UserID]models.UserID{nextMatchCaller: "did:privy:b", "did:privy:b": nextMatchCaller},
		pending:       []models.Match{{RoundNumber: 1}},
	})
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body %s", w.Code, w.Body.String())
	}
}

// generateRound writes one pair per transaction. A player whose pair is not
// written yet is unpaired for a moment, and that is not a bye.
func TestNextMatchRoundStillBeingPairedIsNotABye(t *testing.T) {
	w := serveNextMatch(t, 5, &nextMatchMatchRepo{
		lowestPending: 1,
		paired:        map[models.UserID]models.UserID{"did:privy:a": "did:privy:b", "did:privy:b": "did:privy:a"},
		pending:       []models.Match{{RoundNumber: 1}},
	})
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204; body %s", w.Code, w.Body.String())
	}
}
