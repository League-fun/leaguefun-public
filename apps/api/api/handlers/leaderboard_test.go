package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// leaderboardTotalRepo separates what ListRankedGlobal returns from what
// CountRankedGlobal would return, so a test can tell which one the handler's
// `total` actually came from. countCalled records whether the fallback ran.
type leaderboardTotalRepo struct {
	store.UserRepo
	rows        []store.GlobalLeaderboardRow
	countValue  int64
	countCalled *bool
}

func (r *leaderboardTotalRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	return r.rows, nil
}

func (r *leaderboardTotalRepo) CountRankedGlobal(context.Context) (int64, error) {
	*r.countCalled = true
	return r.countValue, nil
}

type leaderboardTotalStore struct {
	store.Store
	users *leaderboardTotalRepo
}

func (s *leaderboardTotalStore) User() store.UserRepo { return s.users }

func fetchLeaderboard(t *testing.T, repo *leaderboardTotalRepo) apimodels.GlobalLeaderboardResponse {
	t.Helper()
	gin.SetMode(gin.TestMode)
	app := &App{store: &leaderboardTotalStore{users: repo}}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leaderboard", nil)
	app.HandleGetGlobalLeaderboard(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var body apimodels.GlobalLeaderboardResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return body
}

// TestGlobalLeaderboardTotalComesFromTheListQuery pins the fix for the race in
// docs/NIGHTLOG.md 2026-09-18 (total 178, entries counted 177): the old
// handler ran ListRankedGlobal then CountRankedGlobal as two queries, so a
// user written between them could appear in one and not the other. Rows here
// carry a Total the list query supposedly measured (42); CountRankedGlobal
// carries a DIFFERENT value (999) a stray fallback call would leak into the
// response. The response must report 42, and CountRankedGlobal must not run
// at all when ListRankedGlobal already returned rows.
func TestGlobalLeaderboardTotalComesFromTheListQuery(t *testing.T) {
	called := false
	repo := &leaderboardTotalRepo{
		rows: []store.GlobalLeaderboardRow{
			{PrivyUserID: "did:privy:one", Username: "a", XP: 10, Total: 42},
			{PrivyUserID: "did:privy:two", Username: "b", XP: 5, Total: 42},
		},
		countValue:  999,
		countCalled: &called,
	}

	body := fetchLeaderboard(t, repo)

	if body.Total != 42 {
		t.Errorf("total = %d, want 42 (from the list query's own row, not the fallback)", body.Total)
	}
	if called {
		t.Error("CountRankedGlobal was called although ListRankedGlobal returned rows — the fallback must be for the empty-page case only")
	}
}

// TestGlobalLeaderboardTotalFallsBackWhenPageIsEmpty covers the one case
// GlobalLeaderboardRow.Total cannot carry: an offset past the last user
// returns zero rows, and a window function has no row to attach a value to.
func TestGlobalLeaderboardTotalFallsBackWhenPageIsEmpty(t *testing.T) {
	called := false
	repo := &leaderboardTotalRepo{
		rows:        nil,
		countValue:  7,
		countCalled: &called,
	}

	body := fetchLeaderboard(t, repo)

	if body.Total != 7 {
		t.Errorf("total = %d, want 7 (from the CountRankedGlobal fallback)", body.Total)
	}
	if !called {
		t.Error("CountRankedGlobal was never called although ListRankedGlobal returned zero rows")
	}
	if len(body.Entries) != 0 {
		t.Errorf("entries = %d, want 0", len(body.Entries))
	}
}
