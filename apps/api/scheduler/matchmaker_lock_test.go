package main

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

// lockProbeStore reports, at each pair write, whether another goroutine could
// take resolveMu at that moment.
type lockProbeStore struct {
	*resolveFakeStore
	writes   *int
	unlocked *int
}

func (s lockProbeStore) Match() store.MatchRepo {
	return lockProbeMatches{s.resolveFakeStore.Match(), s}
}

func (s lockProbeStore) User() store.UserRepo { return noDemotions{s.resolveFakeStore.User()} }

type lockProbeMatches struct {
	store.MatchRepo
	s lockProbeStore
}

func (r lockProbeMatches) CreatePendingWithParticipants(ctx context.Context, m models.Match, mps []models.MatchParticipant) (models.Match, error) {
	*r.s.writes++
	if resolveMu.TryLock() {
		resolveMu.Unlock()
		*r.s.unlocked++
	}
	return r.MatchRepo.CreatePendingWithParticipants(ctx, m, mps)
}

type noDemotions struct{ store.UserRepo }

func (noDemotions) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	return nil, nil
}

// Two runs of generateRound for one round pair players differently, so their
// writes leave one-row matches that resolveRound cannot resolve. The tick must
// hold the lock that the boundary runner's inline call holds. TryLock checks
// this at each write, so the test needs no timing.
func TestMatchmakeAllGeneratesUnderResolveMu(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	league := models.League{ID: uuid.New(), StartTime: start, EndTime: start.Add(10 * MatchmakingInterval)}
	var writes, unlocked int
	matchmakeAll(lockProbeStore{
		resolveFakeStore: &resolveFakeStore{
			leagues: []models.League{league},
			participants: []models.LeagueParticipant{
				{LeagueID: league.ID, UserID: "a"}, {LeagueID: league.ID, UserID: "b"},
				{LeagueID: league.ID, UserID: "c"}, {LeagueID: league.ID, UserID: "d"},
			},
			pending:       models.Match{LeagueID: league.ID, RoundNumber: 1, MatchTime: start},
			prevOpponents: map[models.UserID]models.UserID{},
			recordCreates: true,
		},
		writes: &writes, unlocked: &unlocked,
	})
	if writes != 2 {
		t.Fatalf("pair writes = %d, want 2", writes)
	}
	if unlocked != 0 {
		t.Fatalf("%d of %d pair writes ran without resolveMu", unlocked, writes)
	}
}

// lockProbeLeagues serves the one league to the dev handlers' GetByID.
type lockProbeLeagues struct {
	store.LeagueRepo
	league models.League
}

func (r lockProbeLeagues) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	return r.league, nil
}

type lockProbeDevStore struct {
	lockProbeStore
	league models.League
}

func (s lockProbeDevStore) League() store.LeagueRepo {
	return lockProbeLeagues{s.lockProbeStore.League(), s.league}
}

// The dev API runs in the scheduler process beside the tick, and the e2e suite
// drives it while the tick runs, so its pair writes need the same lock.
func TestDevMatchmakeGeneratesUnderResolveMu(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, path := range []string{"/matchmake/", "/matchmake/pair/"} {
		t.Run(path, func(t *testing.T) {
			start := time.Now().Add(-time.Hour)
			league := models.League{ID: uuid.New(), StartTime: start, EndTime: start.Add(10 * MatchmakingInterval)}
			var writes, unlocked int
			probe := lockProbeStore{
				resolveFakeStore: &resolveFakeStore{
					leagues: []models.League{league},
					participants: []models.LeagueParticipant{
						{LeagueID: league.ID, UserID: "a"}, {LeagueID: league.ID, UserID: "b"},
						{LeagueID: league.ID, UserID: "c"}, {LeagueID: league.ID, UserID: "d"},
					},
					pending:       models.Match{LeagueID: league.ID, RoundNumber: 1, MatchTime: start},
					prevOpponents: map[models.UserID]models.UserID{},
					recordCreates: true,
				},
				writes: &writes, unlocked: &unlocked,
			}
			app := &App{store: lockProbeDevStore{probe, league}}
			r := gin.New()
			r.POST("/matchmake/:league_id", app.devMatchmake)
			r.POST("/matchmake/pair/:league_id", app.devMatchmakePair)
			r.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, path+league.ID.String(), nil))
			if writes != 2 {
				t.Fatalf("pair writes = %d, want 2", writes)
			}
			if unlocked != 0 {
				t.Fatalf("%d of %d pair writes ran without resolveMu", unlocked, writes)
			}
		})
	}
}
