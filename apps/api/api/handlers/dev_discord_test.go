package handlers

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/gin-gonic/gin"
)

func TestHandleDevSetDiscord_MockRoundTrip(t *testing.T) {
	gin.SetMode(gin.TestMode)
	mock := &privy.MockResolver{}
	app := &App{PrivyDiscord: mock}
	router := gin.New()
	router.POST("/dev/user/discord", func(c *gin.Context) {
		c.Set("user_id", "did:privy:discord-test")
		app.HandleDevSetDiscord(c)
	})

	for _, tc := range []struct {
		body string
		want string
	}{
		{body: `{"discord_user_id":"175928847299117063"}`, want: "175928847299117063"},
		{body: `{"discord_user_id":""}`, want: ""},
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/dev/user/discord", bytes.NewBufferString(tc.body))
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("body %s returned %d: %s", tc.body, w.Code, w.Body.String())
		}
		got, err := mock.GetDiscordUserID(context.Background(), models.UserID("did:privy:discord-test"))
		if tc.want == "" {
			if err != privy.ErrNoDiscordAccount {
				t.Fatalf("cleared ID error = %v, want ErrNoDiscordAccount", err)
			}
		} else if err != nil || got != tc.want {
			t.Fatalf("GetDiscordUserID() = %q, %v", got, err)
		}
	}
}

func TestHandleDevSetXP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		body   string
		status int
		write  any
	}{
		{body: `{"xp":150}`, status: http.StatusOK, write: float64(150)},
		{body: `{"xp":0}`, status: http.StatusOK, write: float64(0)},
		{body: `{"xp":-1}`, status: http.StatusBadRequest},
		{body: `{}`, status: http.StatusBadRequest},
	} {
		repo := &updateSpyRepo{row: models.User{XP: 150}}
		app := &App{store: &updateSpyStore{users: repo}}
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Set("user_id", "did:privy:xp-test")
		c.Request = httptest.NewRequest(http.MethodPost, "/dev/user/xp", bytes.NewBufferString(tc.body))
		c.Request.Header.Set("Content-Type", "application/json")
		app.HandleDevSetXP(c)
		if w.Code != tc.status {
			t.Fatalf("body %s returned %d, want %d: %s", tc.body, w.Code, tc.status, w.Body.String())
		}
		if tc.write == nil {
			if repo.updates != nil {
				t.Fatalf("body %s wrote %v", tc.body, repo.updates)
			}
			continue
		}
		if repo.updates["xp"] != tc.write {
			t.Fatalf("body %s wrote %v, want xp=%v", tc.body, repo.updates, tc.write)
		}
	}
}
