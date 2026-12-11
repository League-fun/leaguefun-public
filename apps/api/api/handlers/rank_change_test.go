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

// The rank-change arrow's data (issue #61 C1).
//
// The single property worth defending here is that NULL survives all the way
// to the wire. A trend hardcoded to "flat" shows every player no arrow and
// nobody notices, because "unknown" has been collapsed into "did not move".
// Anything in this pipeline that turns a nil previous rank into a 0
// reintroduces that.

func intPtr(v int) *int { return &v }

type rankChangeRepo struct {
	store.UserRepo
	rows []store.GlobalLeaderboardRow
}

func (r *rankChangeRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	return r.rows, nil
}

func (r *rankChangeRepo) CountRankedGlobal(context.Context) (int64, error) {
	return int64(len(r.rows)), nil
}

type rankChangeStore struct {
	store.Store
	users *rankChangeRepo
}

func (s *rankChangeStore) User() store.UserRepo { return s.users }

func TestRankChangeIsPreviousMinusCurrent(t *testing.T) {
	// Pure-function coverage of the sign convention, because a flipped sign is
	// a bug nobody would report — the arrows would simply all point the wrong
	// way and read as "the leaderboard is churning".
	cases := []struct {
		name     string
		previous *int
		current  int
		want     *int
	}{
		{"climbed from 8th to 3rd is +5", intPtr(8), 3, intPtr(5)},
		{"slipped from 3rd to 8th is -5", intPtr(3), 8, intPtr(-5)},
		{"held station is 0", intPtr(4), 4, intPtr(0)},
		{"never snapshotted is nil, NOT 0", nil, 4, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := rankChange(tc.previous, tc.current)
			switch {
			case tc.want == nil && got != nil:
				t.Fatalf("rankChange = %d, want nil (unknown must not become a number)", *got)
			case tc.want != nil && got == nil:
				t.Fatalf("rankChange = nil, want %d", *tc.want)
			case tc.want != nil && *got != *tc.want:
				t.Fatalf("rankChange = %d, want %d", *got, *tc.want)
			}
		})
	}
}

func TestGlobalLeaderboardEmitsRankChangeAndNull(t *testing.T) {
	gin.SetMode(gin.TestMode)

	app := &App{store: &rankChangeStore{users: &rankChangeRepo{rows: []store.GlobalLeaderboardRow{
		// Was 4th, is now 1st: +3.
		{PrivyUserID: "did:privy:one", Username: "climber", PreviousGlobalRank: intPtr(4), XP: 100, Total: 2},
		// Never snapshotted — an account created since the last daily run.
		{PrivyUserID: "did:privy:two", Username: "newcomer", PreviousGlobalRank: nil, XP: 50, Total: 2},
	}}}}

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
	if body.Total != 2 {
		t.Errorf("total = %d, want 2", body.Total)
	}
	if body.Entries[0].RankChange == nil || *body.Entries[0].RankChange != 3 {
		t.Errorf("row 1 rank_change = %v, want 3", body.Entries[0].RankChange)
	}
	if body.Entries[1].RankChange != nil {
		t.Errorf("row 2 rank_change = %d, want null", *body.Entries[1].RankChange)
	}

	// The field must be EMITTED as null, never omitted (D-22). An absent key
	// decodes to `undefined` in TypeScript, which core's `rankMovement` also
	// treats as unknown — but only because it was written to. Emitting the
	// key is what makes the contract legible rather than lucky.
	var raw struct {
		Entries []map[string]json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode raw: %v", err)
	}
	v, present := raw.Entries[1]["rank_change"]
	if !present {
		t.Fatal("rank_change is omitted for an unsnapshotted row; it must be emitted as null")
	}
	if string(v) != "null" {
		t.Fatalf("rank_change = %s, want null", v)
	}
}
