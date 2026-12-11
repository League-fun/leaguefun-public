package handlers

import (
	"bytes"
	"context"
	"encoding/csv"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

type adminXPStore struct {
	store.Store
	users  *adminXPUsers
	audits *adminXPAudit
	xp     *adminXPRepo
}

func (s *adminXPStore) XP() store.XPRepo { return s.xp }

func (s *adminXPStore) User() store.UserRepo             { return s.users }
func (s *adminXPStore) AdminAudit() store.AdminAuditRepo { return s.audits }
func (s *adminXPStore) IsErrNotFound(err error) bool     { return err == gorm.ErrRecordNotFound }

type adminXPUsers struct {
	store.UserRepo
	users map[models.UserID]models.User
}

func (u *adminXPUsers) GetByPrivyID(_ context.Context, id models.UserID) (models.User, error) {
	user, ok := u.users[id]
	if !ok {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return user, nil
}

func (u *adminXPUsers) UpdateProfile(_ context.Context, id models.UserID, fields map[string]any) (models.User, error) {
	user := u.users[id]
	switch v := fields["xp_banned_at"].(type) {
	case time.Time:
		user.XPBannedAt = &v
	case *time.Time:
		user.XPBannedAt = v
	}
	u.users[id] = user
	return user, nil
}

type adminXPAudit struct {
	store.AdminAuditRepo
	rows []models.AdminAuditLog
}

func (a *adminXPAudit) Insert(_ context.Context, e models.AdminAuditLog) error {
	a.rows = append(a.rows, e)
	return nil
}

type adminXPRepo struct {
	rhXP
	grants []store.XPGrant
	ledger []store.LedgerRow
	update *models.Quest
	// reposts and approveErr serve admin_invites_test.go.
	reposts    []models.RepostPost
	approveErr error
}

func (r *adminXPRepo) Grant(_ context.Context, g store.XPGrant) ([]models.UserID, error) {
	r.grants = append(r.grants, g)
	return []models.UserID{"did:privy:a"}, nil
}

func (r *adminXPRepo) UpdateQuest(_ context.Context, q models.Quest) (models.Quest, error) {
	r.update = &q
	return q, nil
}

func (r *adminXPRepo) EachLedgerRow(_ context.Context, _ *models.UserID, fn func(store.LedgerRow) error) error {
	for _, row := range r.ledger {
		if err := fn(row); err != nil {
			return err
		}
	}
	return nil
}

type adminXPHarness struct {
	engine *gin.Engine
	repo   *adminXPRepo
	users  *adminXPUsers
	audits *adminXPAudit
}

func newAdminXPHarness(gate ...xfollow.Gate) *adminXPHarness {
	gin.SetMode(gin.TestMode)
	banned := time.Now()
	h := &adminXPHarness{
		repo: &adminXPRepo{rhXP: rhXP{quests: seededQuests()}},
		users: &adminXPUsers{users: map[models.UserID]models.User{
			"did:privy:a":      {PrivyUserID: "did:privy:a", Username: "a"},
			"did:privy:banned": {PrivyUserID: "did:privy:banned", Username: "b", XPBannedAt: &banned},
		}},
		audits: &adminXPAudit{},
	}
	app := &App{store: &adminXPStore{users: h.users, audits: h.audits, xp: h.repo}}
	if len(gate) > 0 {
		app.XFollow = gate[0]
	}
	r := gin.New()
	r.Use(func(c *gin.Context) { c.Set("admin_name", "ops@league.fun") })
	r.PATCH("/admin/quests/:id", app.HandleAdminUpdateQuest)
	r.POST("/admin/xp/grants", app.HandleAdminGrantXP)
	r.POST("/admin/users/xp-ban", app.HandleAdminSetXPBan)
	r.GET("/admin/xp/ledger.csv", app.HandleAdminLedgerCSV)
	r.PUT("/admin/repost-post", app.HandleAdminSetRepostPost)
	r.POST("/admin/invites/:friend/approve", app.HandleAdminApproveInvite)
	h.engine = r
	return h
}

func (h *adminXPHarness) do(method, path, body string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	h.engine.ServeHTTP(rec, req)
	return rec
}

func TestAdminGrantXP(t *testing.T) {
	grant := uuid.NewString()
	cases := []struct {
		name, body string
		status     int
	}{
		{"both targets", `{"grant_id":"` + grant + `","user_id":"did:privy:a","all_users":true,"xp":10}`, http.StatusBadRequest},
		{"no target", `{"grant_id":"` + grant + `","xp":10}`, http.StatusBadRequest},
		{"no grant ID", `{"user_id":"did:privy:a","xp":10}`, http.StatusBadRequest},
		{"zero XP", `{"grant_id":"` + grant + `","user_id":"did:privy:a","xp":0}`, http.StatusBadRequest},
		{"XP under the ledger's unit", `{"grant_id":"` + grant + `","user_id":"did:privy:a","xp":0.00001}`, http.StatusBadRequest},
		{"XP over the cap", `{"grant_id":"` + grant + `","user_id":"did:privy:a","xp":1000000001}`, http.StatusBadRequest},
		{"unknown user", `{"grant_id":"` + grant + `","user_id":"did:privy:nobody","xp":10}`, http.StatusNotFound},
		{"banned user", `{"grant_id":"` + grant + `","user_id":"did:privy:banned","xp":10}`, http.StatusConflict},
	}
	for _, tc := range cases {
		h := newAdminXPHarness()
		if rec := h.do(http.MethodPost, "/admin/xp/grants", tc.body); rec.Code != tc.status || len(h.repo.grants)+len(h.audits.rows) != 0 {
			t.Errorf("%s: %d %s, %d grants; want %d and nothing written", tc.name, rec.Code, rec.Body, len(h.repo.grants), tc.status)
		}
	}

	h := newAdminXPHarness()
	rec := h.do(http.MethodPost, "/admin/xp/grants", `{"grant_id":"`+grant+`","all_users":true,"xp":25,"note":"launch"}`)
	if rec.Code != http.StatusOK || len(h.repo.grants) != 1 || h.repo.grants[0].UserID != nil || h.repo.grants[0].ID.String() != grant {
		t.Fatalf("featured grant: %d %s, %+v", rec.Code, rec.Body, h.repo.grants)
	}
	if len(h.audits.rows) != 1 || h.audits.rows[0].Action != "xp_grant" || !strings.Contains(*h.audits.rows[0].Detail, `note="launch"`) {
		t.Fatalf("audit = %+v", h.audits.rows)
	}
}

func TestAdminSetXPBan(t *testing.T) {
	h := newAdminXPHarness()
	if rec := h.do(http.MethodPost, "/admin/users/xp-ban", `{"user_id":"did:privy:a","banned":true}`); rec.Code != http.StatusOK {
		t.Fatalf("ban = %d %s", rec.Code, rec.Body)
	}
	if h.users.users["did:privy:a"].XPBannedAt == nil {
		t.Fatal("the ban was not written")
	}
	if rec := h.do(http.MethodPost, "/admin/users/xp-ban", `{"user_id":"did:privy:a","banned":false}`); rec.Code != http.StatusOK {
		t.Fatalf("unban = %d %s", rec.Code, rec.Body)
	}
	if h.users.users["did:privy:a"].XPBannedAt != nil {
		t.Fatal("the unban was not written")
	}
	if len(h.audits.rows) != 2 || h.audits.rows[0].Action != "xp_ban" || h.audits.rows[1].Action != "xp_unban" {
		t.Fatalf("audit = %+v", h.audits.rows)
	}
	if rec := h.do(http.MethodPost, "/admin/users/xp-ban", `{"user_id":"did:privy:a"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("missing banned = %d", rec.Code)
	}
}

func TestAdminUpdateQuest(t *testing.T) {
	cases := []struct {
		name, id, body string
		status         int
	}{
		{"unknown", "repost", `{"xp":5}`, http.StatusNotFound},
		{"empty title", "x_follow", `{"title":"  "}`, http.StatusBadRequest},
		{"negative XP", "profile", `{"xp":-1}`, http.StatusBadRequest},
		{"bad url", "x_follow", `{"url":"javascript:alert(1)"}`, http.StatusBadRequest},
		{"backslash path", "profile", `{"url":"/\\evil.example/"}`, http.StatusBadRequest},
		{"tab in path", "profile", `{"url":"/\t/evil.example/"}`, http.StatusBadRequest},
		{"newline in https url", "x_follow", `{"url":"https://x.com/a\nb"}`, http.StatusBadRequest},
		{"levels on a one-time quest", "x_follow", `{"levels":{"steps":[{"at":1,"xp":5}]}}`, http.StatusBadRequest},
		{"bad ladder", "win", `{"levels":{"steps":[{"at":5,"xp":5},{"at":2,"xp":5}]}}`, http.StatusBadRequest},
		{"moved step", "win", `{"levels":{"steps":[{"at":1,"xp":50},{"at":5,"xp":300}],"every":25,"every_xp":2000}}`, http.StatusBadRequest},
		{"changed interval", "win", `{"levels":{"steps":[{"at":1,"xp":50},{"at":6,"xp":300}],"every":20,"every_xp":2000}}`, http.StatusBadRequest},
		{"step above the last", "win", `{"levels":{"steps":[{"at":1,"xp":50},{"at":6,"xp":300},{"at":9,"xp":400}],"every":25,"every_xp":2000}}`, http.StatusBadRequest},
	}
	for _, tc := range cases {
		h := newAdminXPHarness()
		if rec := h.do(http.MethodPatch, "/admin/quests/"+tc.id, tc.body); rec.Code != tc.status || h.repo.update != nil {
			t.Errorf("%s: %d %s; want %d and no write", tc.name, rec.Code, rec.Body, tc.status)
		}
	}
	// The follow quest pays the free-league XP, so it cannot be paused or
	// paid under 100, whatever the gate's state (docs/DECISIONS.md,
	// 2026-11-20, quests row 15).
	gated := newAdminXPHarness(xfollow.NewDevGate())
	if rec := gated.do(http.MethodPatch, "/admin/quests/x_follow", `{"enabled":false}`); rec.Code != http.StatusConflict || gated.repo.update != nil {
		t.Errorf("pause x_follow with the gate on: %d %s; want 409 and no write", rec.Code, rec.Body)
	}
	for _, body := range []string{`{"enabled":false}`, `{"xp":50}`} {
		h := newAdminXPHarness()
		if rec := h.do(http.MethodPatch, "/admin/quests/x_follow", body); rec.Code != http.StatusConflict || h.repo.update != nil {
			t.Errorf("x_follow %s with the gate off: %d %s; want 409 and no write", body, rec.Code, rec.Body)
		}
	}
	h := newAdminXPHarness()
	// Adding a step and changing XP keep every level players may hold.
	rec := h.do(http.MethodPatch, "/admin/quests/win", `{"enabled":false,"levels":{"steps":[{"at":1,"xp":60},{"at":3,"xp":100},{"at":6,"xp":300}],"every":25,"every_xp":2000}}`)
	if rec.Code != http.StatusOK || h.repo.update == nil || h.repo.update.Enabled || !strings.Contains(h.repo.update.Levels, `"at":3`) {
		t.Fatalf("update: %d %s, %+v", rec.Code, rec.Body, h.repo.update)
	}
	if !strings.Contains(rec.Body.String(), `"levels":{"steps"`) {
		t.Fatalf("levels are not served as an object: %s", rec.Body)
	}
	want := `quest=win levels="{\"steps\":[{\"at\":1,\"xp\":60},{\"at\":3,\"xp\":100},{\"at\":6,\"xp\":300}],\"every\":25,\"every_xp\":2000}" enabled=false`
	// post_migrate.sql's one-time quest pause reads this action and the
	// "quest=<id>" first word of the detail.
	if len(h.audits.rows) != 1 || h.audits.rows[0].Action != "quest_update" || *h.audits.rows[0].Detail != want {
		t.Fatalf("audit = %q %q, want quest_update %q", h.audits.rows[0].Action, *h.audits.rows[0].Detail, want)
	}

	// A panel save sends every field. The audit names only what changed, with
	// its new value, so an operator can read which link was set.
	h = newAdminXPHarness()
	body := `{"description":"","xp":15,"enabled":true,"url":"/profile?from=hub"}`
	if rec := h.do(http.MethodPatch, "/admin/quests/profile", body); rec.Code != http.StatusOK {
		t.Fatalf("profile edit: %d %s", rec.Code, rec.Body)
	}
	if got := *h.audits.rows[0].Detail; got != `quest=profile url="/profile?from=hub"` {
		t.Fatalf("audit = %q", got)
	}
}

func TestAdminLedgerCSVEscapesFormulas(t *testing.T) {
	h := newAdminXPHarness()
	h.repo.ledger = []store.LedgerRow{{
		XPLedgerEntry: models.XPLedgerEntry{UserID: "did:privy:a", Source: models.XPSourceQuest, RefID: "x_follow:1", Delta: 100, CreatedAt: time.Unix(0, 0)},
		Username:      "=HYPERLINK(1)",
	}}
	rec := h.do(http.MethodGet, "/admin/xp/ledger.csv", "")
	rows, err := csv.NewReader(rec.Body).ReadAll()
	if err != nil || len(rows) != 2 {
		t.Fatalf("csv = %v, %v", rows, err)
	}
	if rows[1][2] != "'=HYPERLINK(1)" || rows[1][5] != "100" {
		t.Fatalf("row = %v", rows[1])
	}
}
