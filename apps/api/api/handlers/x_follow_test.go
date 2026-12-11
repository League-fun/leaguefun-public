package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

func newXFollowHarness(t *testing.T, league models.League, gate xfollow.Gate, user models.User) (*gin.Engine, *fakeMembershipStore) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: false},
		voucherRepo:            &fakeMembershipVoucherRepo{},
	}
	app := &App{
		store:            fs,
		VoucherService:   newMembershipTestVoucherService(t),
		WalletMembership: &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore},
		TokenDecimals:    6,
		XFollow:          gate,
	}
	inject := func(c *gin.Context) {
		c.Set("user", user)
		c.Set("user_id", string(user.PrivyUserID))
		c.Next()
	}
	engine := gin.New()
	engine.POST("/leagues/:league_id/join", inject, app.HandleJoinLeague)
	engine.GET("/leagues/:league_id/x-follow", inject, app.HandleGetXFollow)
	engine.POST("/dev/user/x-follow", inject, app.HandleDevSetXFollow)
	return engine, fs
}

func TestHandleJoinLeague_XFollowGate(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:x-follow-join"}
	code := "ABCD12"
	private := membershipScheduledLeague()
	private.EntryCode = &code
	paid := membershipScheduledLeague()
	paid.EntryFee = 500

	cases := []struct {
		name      string
		league    models.League
		status    xfollow.Status
		gateOff   bool
		entryCode string
		joined    bool
		lowXP     bool
		wantError string
	}{
		// XP is checked first: it is local, and the follow check is a paid call.
		{name: "free public, under 100 XP", league: membershipScheduledLeague(), status: xfollow.NotFollowing, lowXP: true, wantError: "You need 100 XP to enter this league. You have 99.00."},
		{name: "free private, under 100 XP", league: private, status: xfollow.NotFollowing, lowXP: true, entryCode: code},
		{name: "paid, under 100 XP", league: paid, status: xfollow.NotFollowing, lowXP: true},
		{name: "free public, not following", league: membershipScheduledLeague(), status: xfollow.NotFollowing, wantError: "x_not_following"},
		{name: "free public, not linked", league: membershipScheduledLeague(), status: xfollow.NotLinked, wantError: "x_not_linked"},
		{name: "free public, follows", league: membershipScheduledLeague(), status: xfollow.Pass},
		{name: "free public, gate off", league: membershipScheduledLeague(), status: xfollow.NotFollowing, gateOff: true},
		// The cheap checks answer first, so a player is not asked to follow for
		// a join that would fail anyway.
		{name: "free public, already joined", league: membershipScheduledLeague(), status: xfollow.NotFollowing, joined: true, wantError: "You have already joined this league"},
		{name: "free private, no code", league: private, status: xfollow.NotFollowing, wantError: "Invalid or missing entry code"},
		{name: "free private, right code", league: private, status: xfollow.NotFollowing, entryCode: code},
		{name: "paid", league: paid, status: xfollow.NotFollowing},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dev := xfollow.NewDevGate()
			dev.Set(user.PrivyUserID, tc.status)
			var gate xfollow.Gate = dev
			if tc.gateOff {
				gate = nil
			}
			player := user
			if tc.lowXP {
				player.XP = FreeLeagueMinXP - 1
			}
			engine, fs := newXFollowHarness(t, tc.league, gate, player)
			fs.leagueParticipantRepo.exists = tc.joined
			body, err := json.Marshal(apimodels.JoinLeagueRequest{
				Captain:       membershipCaptain,
				Players:       membershipPlayers,
				WalletAddress: "0x111111111111111111111111111111111111111a",
				EntryCode:     tc.entryCode,
			})
			if err != nil {
				t.Fatal(err)
			}
			rec := doJoinLeague(engine, tc.league.ID, body)

			got, _ := decodeErrorBody(t, rec)["error"].(string)
			if tc.wantError != "" {
				if got != tc.wantError {
					t.Fatalf("error = %q, want %q (status %d)", got, tc.wantError, rec.Code)
				}
				if fs.pendingParticipantRepo.createCalled {
					t.Fatal("a refused join wrote a pending row")
				}
				return
			}
			if got == string(xfollow.NotLinked) || got == string(xfollow.NotFollowing) {
				t.Fatalf("the gate refused a join it must let through: %s", rec.Body.String())
			}
		})
	}
}

func TestHandleGetXFollow(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:x-follow-get"}
	paid := membershipScheduledLeague()
	paid.EntryFee = 500

	cases := []struct {
		name   string
		league models.League
		gate   bool
		want   XFollowResponse
	}{
		{"free public", membershipScheduledLeague(), true, XFollowResponse{Status: xfollow.NotFollowing, Handle: xfollow.Handle}},
		{"paid", paid, true, XFollowResponse{Status: xfollow.Pass, Handle: xfollow.Handle}},
		{"gate off", membershipScheduledLeague(), false, XFollowResponse{Status: xfollow.Pass, Handle: xfollow.Handle}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var gate xfollow.Gate
			if tc.gate {
				dev := xfollow.NewDevGate()
				dev.Set(user.PrivyUserID, xfollow.NotFollowing)
				gate = dev
			}
			engine, _ := newXFollowHarness(t, tc.league, gate, user)
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/leagues/"+tc.league.ID.String()+"/x-follow", nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
			}
			var got XFollowResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestHandleDevSetXFollow(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:x-follow-dev"}
	league := membershipScheduledLeague()
	dev := xfollow.NewDevGate()
	engine, _ := newXFollowHarness(t, league, dev, user)

	post := func(body string) int {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/dev/user/x-follow", bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		engine.ServeHTTP(rec, req)
		return rec.Code
	}
	if code := post(`{"status":"x_not_linked"}`); code != http.StatusOK {
		t.Fatalf("status = %d", code)
	}
	if got := dev.Check(t.Context(), user.PrivyUserID, xfollow.Handle, false).Status; got != xfollow.NotLinked {
		t.Fatalf("dev gate = %q, want x_not_linked", got)
	}
	if code := post(`{"status":"maybe"}`); code != http.StatusBadRequest {
		t.Fatalf("an unknown status must be refused, got %d", code)
	}
}

type recheckSpy struct{ rechecks []bool }

func (s *recheckSpy) Check(_ context.Context, _ models.UserID, _ string, recheck bool) xfollow.Result {
	s.rechecks = append(s.rechecks, recheck)
	return xfollow.Result{Status: xfollow.Pass}
}

// "I followed" sends ?recheck=1, and only that asks the gate to skip a cached
// refusal; the join never does.
func TestHandleGetXFollow_PassesRecheck(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:x-follow-recheck"}
	league := membershipScheduledLeague()
	spy := &recheckSpy{}
	engine, _ := newXFollowHarness(t, league, spy, user)
	for _, path := range []string{"/x-follow", "/x-follow?recheck=1"} {
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/leagues/"+league.ID.String()+path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s = %d", path, rec.Code)
		}
	}
	doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
	if len(spy.rechecks) != 3 || spy.rechecks[0] || !spy.rechecks[1] || spy.rechecks[2] {
		t.Fatalf("recheck flags = %v, want [false true false]", spy.rechecks)
	}
}
