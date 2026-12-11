package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// A player who prefers the username is named by it everywhere, so no surface
// that names other players may carry the handle (docs/DECISIONS.md,
// 2026-11-26).

func TestGlobalLeaderboardWithholdsTheHandleOfAPlayerWhoPrefersTheUsername(t *testing.T) {
	gin.SetMode(gin.TestMode)
	handle := "satoshi"
	app := &App{store: &xLeaderboardStore{users: &xLeaderboardRepo{rows: []store.GlobalLeaderboardRow{
		{PrivyUserID: "did:privy:one", Username: "Davide", XHandle: &handle, PrefersUsername: true, XP: 100, Total: 1},
	}}}}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leaderboard", nil)
	app.HandleGetGlobalLeaderboard(c)

	var body apimodels.GlobalLeaderboardResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v (status %d)", err, rec.Code)
	}
	if len(body.Entries) != 1 {
		t.Fatalf("entries = %d, want 1", len(body.Entries))
	}
	if got := body.Entries[0].XHandle; got != nil {
		t.Errorf("x_handle = %q, want null", *got)
	}
}

func TestLiveLeagueLeaderboardWithholdsTheHandleOfAPlayerWhoPrefersTheUsername(t *testing.T) {
	gin.SetMode(gin.TestMode)
	leagueID := uuid.New()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leagues/"+leagueID.String()+"/leaderboard", nil)
	c.Params = gin.Params{{Key: "league_id", Value: leagueID.String()}}

	shown, hidden := "shown_handle", "hidden_handle"
	users := pfpFixtureStore(nil).users
	self := users.users[pfpSelfDID]
	self.XHandle = &shown
	users.users[pfpSelfDID] = self
	opponent := users.users[pfpOpponentDID]
	opponent.XHandle = &hidden
	opponent.PrefersUsername = true
	users.users[pfpOpponentDID] = opponent

	participants := []models.LeagueParticipant{
		{LeagueID: leagueID, UserID: pfpSelfDID, Captain: "bitcoin", Players: pgarray.StringArray{"ethereum"}},
		{LeagueID: leagueID, UserID: pfpOpponentDID, Captain: "tron", Players: pgarray.StringArray{"polkadot"}},
	}
	st := &liveLeaderboardStore{
		league: &liveLeagueRepo{league: models.League{
			ID: leagueID, EntryFee: 500,
			StartTime: time.Now().Add(time.Hour),
			EndTime:   time.Now().Add(48 * time.Hour),
		}},
		participants: &liveParticipantRepo{participants: participants},
		matches:      &liveMatchRepo{n: len(participants)},
		users:        users,
	}
	app := &App{store: st, TokenDecimals: 6}
	app.HandleLeaderboard(c)

	var rows []apimodels.LeaderboardElem
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatalf("decode: %v (status %d, body %s)", err, rec.Code, rec.Body.String())
	}
	byID := map[models.UserID]apimodels.LeaderboardElem{}
	for _, r := range rows {
		byID[r.Id] = r
	}
	if got := byID[pfpSelfDID].XHandle; got == nil || *got != shown {
		t.Errorf("self x_handle = %v, want %q", got, shown)
	}
	if got := byID[pfpOpponentDID].XHandle; got != nil {
		t.Errorf("opponent x_handle = %q, want null", *got)
	}
}

func TestPublicProfileWithholdsTheHandleAndTheOwnProfileKeepsIt(t *testing.T) {
	handle := "satoshi"
	u := models.User{PrivyUserID: "did:privy:me", Username: "Davide", XHandle: &handle, PrefersUsername: true}

	public := toUserResponse(u, 1, 0)
	if public.XHandle != nil {
		t.Errorf("public x_handle = %q, want null", *public.XHandle)
	}
	if !public.PrefersUsername {
		t.Error("public prefers_username = false, want true")
	}

	self := toSelfResponse(u, 1, 0)
	if self.XHandle == nil || *self.XHandle != handle {
		t.Errorf("self x_handle = %v, want %q", self.XHandle, handle)
	}
	if !self.PrefersUsername {
		t.Error("self prefers_username = false, want true")
	}

	u.PrefersUsername = false
	if got := toUserResponse(u, 1, 0).XHandle; got == nil || *got != handle {
		t.Errorf("public x_handle with the default = %v, want %q", got, handle)
	}
}

// A username that was never chosen does not replace the handle, so other
// players see the handle and not a shortened DID.
func TestPublicProfileKeepsTheHandleWhenTheUsernameWasNeverChosen(t *testing.T) {
	handle := "satoshi"
	for _, username := range []string{"did:privy:cmqzabcdngsc", "  ", ""} {
		u := models.User{PrivyUserID: "did:privy:me", Username: username, XHandle: &handle, PrefersUsername: true}
		if got := toUserResponse(u, 1, 0).XHandle; got == nil || *got != handle {
			t.Errorf("username %q: public x_handle = %v, want %q", username, got, handle)
		}
		if got := models.PublicXHandleOf(&handle, username, true); got == nil || *got != handle {
			t.Errorf("username %q: board x_handle = %v, want %q", username, got, handle)
		}
	}
}

func postSelf(t *testing.T, body string) (*httptest.ResponseRecorder, *updateSpyRepo) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	repo := &updateSpyRepo{row: models.User{PrivyUserID: "did:privy:me", Username: "player"}}
	app := &App{store: &updateSpyStore{users: repo}}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("user_id", models.UserID("did:privy:me"))
	c.Request = httptest.NewRequest(http.MethodPost, "/users/self", strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	app.HandleUpdateSelf(c)
	return rec, repo
}

func TestUpdateSelfWritesPrefersUsername(t *testing.T) {
	for _, want := range []bool{true, false} {
		body, _ := json.Marshal(map[string]bool{"prefers_username": want})
		rec, repo := postSelf(t, string(body))
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
		}
		if got, ok := repo.updates["prefers_username"]; !ok || got != want {
			t.Errorf("prefers_username written = %v (present %v), want %v", got, ok, want)
		}
	}
}

func TestUpdateSelfRejectsANonBooleanPrefersUsername(t *testing.T) {
	for _, body := range []string{`{"prefers_username":null}`, `{"prefers_username":"yes"}`, `{"prefers_username":1}`} {
		rec, repo := postSelf(t, body)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", body, rec.Code)
		}
		if repo.updates != nil {
			t.Errorf("%s: wrote %v, want no write", body, repo.updates)
		}
	}
}

func TestUpdateSelfLeavesPrefersUsernameAloneWhenOmitted(t *testing.T) {
	rec, repo := postSelf(t, `{"username":"newname"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if _, present := repo.updates["prefers_username"]; present {
		t.Errorf("wrote prefers_username (%v) on a body that omits it", repo.updates)
	}
}
