package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// proCodeFakeStore keeps one user and the codes in memory. WithTx restores
// both on an error, the way a rolled-back transaction would.
type proCodeFakeStore struct {
	store.Store
	user   models.User
	codes  map[string]models.ProCode
	audits []models.AdminAuditLog
	listed []store.ProCodeFilter
	// keptBadgeSince records the last write's KeepBadgeSince.
	keptBadgeSince bool
}

type proCodeFakeUsers struct {
	store.UserRepo
	s *proCodeFakeStore
}

type proCodeFakeRepo struct {
	store.ProCodeRepo
	s *proCodeFakeStore
}

type proCodeFakeAudit struct {
	store.AdminAuditRepo
	s *proCodeFakeStore
}

func (f *proCodeFakeStore) User() store.UserRepo             { return &proCodeFakeUsers{s: f} }
func (f *proCodeFakeStore) ProCode() store.ProCodeRepo       { return &proCodeFakeRepo{s: f} }
func (f *proCodeFakeStore) AdminAudit() store.AdminAuditRepo { return &proCodeFakeAudit{s: f} }

func (f *proCodeFakeStore) WithTx(_ context.Context, fn func(store.Store) error) error {
	user := f.user
	codes := make(map[string]models.ProCode, len(f.codes))
	for k, v := range f.codes {
		codes[k] = v
	}
	if err := fn(f); err != nil {
		f.user, f.codes = user, codes
		return err
	}
	return nil
}

func (a *proCodeFakeAudit) Insert(_ context.Context, e models.AdminAuditLog) error {
	a.s.audits = append(a.s.audits, e)
	return nil
}

func (u *proCodeFakeUsers) ClaimBadgeAtomicWithReferralCode(_ context.Context, _ models.UserID, decide store.ClaimDecider, _ time.Time) (models.User, string, error) {
	d, err := decide(u.s.user)
	if err != nil || d.ErrCode != "" {
		return models.User{}, d.ErrCode, err
	}
	if d.Write {
		tier := d.Tier
		u.s.user.ClaimedBadge = &tier
		u.s.user.ProViaDev = *d.ProViaDev
		u.s.user.ProViaPurchase = *d.ProViaPurchase
		u.s.keptBadgeSince = d.KeepBadgeSince
		if u.s.user.ReferralCode == nil {
			code := "REFCODE1"
			u.s.user.ReferralCode = &code
		}
	}
	return u.s.user, "", nil
}

func (r *proCodeFakeRepo) Redeem(_ context.Context, code string, userID models.UserID, at time.Time) (models.ProCode, error) {
	row, ok := r.s.codes[code]
	switch {
	case !ok:
		return models.ProCode{}, store.ErrProCodeNotFound
	case row.RedeemedAt != nil:
		return models.ProCode{}, store.ErrProCodeRedeemed
	case row.RevokedAt != nil:
		return models.ProCode{}, store.ErrProCodeRevoked
	}
	row.RedeemedBy, row.RedeemedAt = &userID, &at
	r.s.codes[code] = row
	return row, nil
}

func (r *proCodeFakeRepo) Revoke(_ context.Context, code, by string, at time.Time) (models.ProCode, error) {
	row, ok := r.s.codes[code]
	switch {
	case !ok:
		return models.ProCode{}, store.ErrProCodeNotFound
	case row.RedeemedAt != nil:
		return models.ProCode{}, store.ErrProCodeRedeemed
	case row.RevokedAt != nil:
		return row, nil
	}
	row.RevokedBy, row.RevokedAt = &by, &at
	r.s.codes[code] = row
	return row, nil
}

func (r *proCodeFakeRepo) CreateBatch(_ context.Context, batchID uuid.UUID, label, by string, count int) ([]models.ProCode, error) {
	out := make([]models.ProCode, count)
	for i := range out {
		out[i] = models.ProCode{Code: uuid.NewString(), BatchID: batchID, BatchLabel: label, CreatedBy: by}
		r.s.codes[out[i].Code] = out[i]
	}
	return out, nil
}

const proCodeTestUser = models.UserID("did:privy:code-redeemer")

func newProCodeStore(user models.User, codes ...string) *proCodeFakeStore {
	f := &proCodeFakeStore{user: user, codes: map[string]models.ProCode{}}
	for _, c := range codes {
		f.codes[c] = models.ProCode{Code: c}
	}
	return f
}

func serveProCode(app *App, method, path string, body any) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		c.Set("user_id", string(proCodeTestUser))
		c.Set("admin_name", "ops@league.fun")
	})
	engine.POST("/pro/redeem", app.HandleRedeemProCode)
	engine.GET("/admin/pro-codes", app.HandleAdminListProCodes)
	engine.GET("/admin/pro-codes/batches", app.HandleAdminListProCodeBatches)
	engine.POST("/admin/pro-codes", app.HandleAdminCreateProCodes)
	engine.POST("/admin/pro-codes/:code/revoke", app.HandleAdminRevokeProCode)
	raw, _ := json.Marshal(body)
	req := httptest.NewRequest(method, path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

func redeem(app *App, code string) *httptest.ResponseRecorder {
	return serveProCode(app, http.MethodPost, "/pro/redeem", map[string]string{"code": code})
}

func errorOf(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	return body.Error
}

// A redeemed code grants what a purchase grants: PRO, exempt from demotion,
// with a referral code.
func TestRedeemProCodeGrantsPaidPro(t *testing.T) {
	fs := newProCodeStore(models.User{PrivyUserID: proCodeTestUser}, "PRO-ABCDE-12345")
	app := &App{store: fs}

	w := redeem(app, " pro-abcde-12345 ")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	if fs.user.ClaimedBadge == nil || *fs.user.ClaimedBadge != models.BadgeTierPro {
		t.Fatalf("claimed_badge = %v, want pro", fs.user.ClaimedBadge)
	}
	if !fs.user.ProViaPurchase || fs.user.ProViaDev {
		t.Fatalf("pro_via_purchase=%v pro_via_dev=%v, want true false", fs.user.ProViaPurchase, fs.user.ProViaDev)
	}
	// A redeem over a held badge must not drop its XP multiplier
	// (docs/DECISIONS.md, 2026-11-27).
	if !fs.keptBadgeSince {
		t.Fatal("the redeem did not ask to keep badge_since")
	}
	if fs.codes["PRO-ABCDE-12345"].RedeemedBy == nil {
		t.Fatal("code was not stamped as redeemed")
	}
	var body redeemProCodeResponse
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if body.ReferralCode == nil || body.Code != "PRO-ABCDE-12345" {
		t.Fatalf("response = %+v, want the code and a referral code", body)
	}
}

// An earned PRO can be demoted by a broken streak, so a code still adds
// something: it makes the badge permanent.
func TestRedeemProCodeMakesEarnedProPermanent(t *testing.T) {
	pro := models.BadgeTierPro
	fs := newProCodeStore(models.User{PrivyUserID: proCodeTestUser, ClaimedBadge: &pro}, "PRO-ABCDE-12345")
	if w := redeem(&App{store: fs}, "PRO-ABCDE-12345"); w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	if !fs.user.ProViaPurchase {
		t.Fatal("earned PRO did not become exempt from demotion")
	}
}

// A code would grant nothing to a player whose PRO is already permanent, so
// the redeem is refused and the code stays free for someone else.
func TestRedeemProCodeRefusesPermanentProAndKeepsTheCode(t *testing.T) {
	pro := models.BadgeTierPro
	for name, user := range map[string]models.User{
		"bought": {PrivyUserID: proCodeTestUser, ClaimedBadge: &pro, ProViaPurchase: true},
		"dev":    {PrivyUserID: proCodeTestUser, ClaimedBadge: &pro, ProViaDev: true},
	} {
		t.Run(name, func(t *testing.T) {
			fs := newProCodeStore(user, "PRO-ABCDE-12345")
			w := redeem(&App{store: fs}, "PRO-ABCDE-12345")
			if w.Code != http.StatusConflict || errorOf(t, w) != "already_pro" {
				t.Fatalf("got %d %q, want 409 already_pro", w.Code, errorOf(t, w))
			}
			if fs.codes["PRO-ABCDE-12345"].RedeemedAt != nil {
				t.Fatal("the refused redeem consumed the code")
			}
		})
	}
}

func TestRedeemProCodeRefusals(t *testing.T) {
	at := time.Now()
	cases := []struct {
		name, input string
		code        models.ProCode
		status      int
		errCode     string
	}{
		{"bad shape", "ABCD1234", models.ProCode{}, http.StatusBadRequest, "invalid_code"},
		{"unknown", "PRO-ZZZZZ-ZZZZZ", models.ProCode{}, http.StatusNotFound, "code_not_found"},
		{"used", "PRO-ABCDE-12345", models.ProCode{Code: "PRO-ABCDE-12345", RedeemedAt: &at}, http.StatusConflict, "code_redeemed"},
		{"revoked", "PRO-ABCDE-12345", models.ProCode{Code: "PRO-ABCDE-12345", RevokedAt: &at}, http.StatusConflict, "code_revoked"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fs := newProCodeStore(models.User{PrivyUserID: proCodeTestUser})
			if tc.code.Code != "" {
				fs.codes[tc.code.Code] = tc.code
			}
			w := redeem(&App{store: fs}, tc.input)
			if w.Code != tc.status || errorOf(t, w) != tc.errCode {
				t.Fatalf("got %d %q, want %d %q", w.Code, errorOf(t, w), tc.status, tc.errCode)
			}
			if fs.user.ClaimedBadge != nil {
				t.Fatal("a refused redeem granted a badge")
			}
		})
	}
}

func TestAdminCreateProCodes(t *testing.T) {
	fs := newProCodeStore(models.User{})
	app := &App{store: fs}

	for _, bad := range []map[string]any{
		{"count": 0, "label": "x"},
		{"count": 501, "label": "x"},
		{"count": 5, "label": "  "},
	} {
		if w := serveProCode(app, http.MethodPost, "/admin/pro-codes", bad); w.Code != http.StatusBadRequest {
			t.Fatalf("%v: status = %d, want 400", bad, w.Code)
		}
	}

	w := serveProCode(app, http.MethodPost, "/admin/pro-codes", map[string]any{"count": 20, "label": " CCG contest "})
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	var body struct {
		Label string         `json:"label"`
		Codes []adminProCode `json:"codes"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if len(body.Codes) != 20 || body.Label != "CCG contest" || body.Codes[0].CreatedBy != "ops@league.fun" {
		t.Fatalf("batch = %d codes, label %q, by %q", len(body.Codes), body.Label, body.Codes[0].CreatedBy)
	}
	if len(fs.audits) != 1 || fs.audits[0].Action != "pro_codes_create" {
		t.Fatalf("audits = %+v, want one pro_codes_create", fs.audits)
	}
}

// Revoking does not take a badge back, so a redeemed code refuses it.
func TestAdminRevokeProCode(t *testing.T) {
	at := time.Now()
	fs := newProCodeStore(models.User{}, "PRO-ABCDE-12345")
	fs.codes["PRO-ZZZZZ-ZZZZZ"] = models.ProCode{Code: "PRO-ZZZZZ-ZZZZZ", RedeemedAt: &at}
	app := &App{store: fs}

	w := serveProCode(app, http.MethodPost, "/admin/pro-codes/pro-abcde-12345/revoke", nil)
	if w.Code != http.StatusOK || fs.codes["PRO-ABCDE-12345"].RevokedAt == nil {
		t.Fatalf("revoke free code: status %d, body %s", w.Code, w.Body)
	}
	w = serveProCode(app, http.MethodPost, "/admin/pro-codes/PRO-ZZZZZ-ZZZZZ/revoke", nil)
	if w.Code != http.StatusConflict || errorOf(t, w) != "code_redeemed" {
		t.Fatalf("revoke redeemed code: got %d %q, want 409 code_redeemed", w.Code, errorOf(t, w))
	}
	if len(fs.audits) != 1 {
		t.Fatalf("audits = %d, want 1", len(fs.audits))
	}
}

func (r *proCodeFakeRepo) List(_ context.Context, f store.ProCodeFilter) ([]store.ProCodeRow, int, error) {
	r.s.listed = append(r.s.listed, f)
	return []store.ProCodeRow{{ProCode: models.ProCode{Code: "PRO-ABCDE-12345"}}}, 120, nil
}

func (r *proCodeFakeRepo) Batches(context.Context) ([]store.ProCodeBatchSummary, error) {
	return nil, nil
}

// The list is paged on the server, so a batch larger than one page still
// shows its true total and every code can be reached.
func TestAdminListProCodesPassesThePageAndTheFilter(t *testing.T) {
	fs := newProCodeStore(models.User{})
	app := &App{store: fs}

	w := serveProCode(app, http.MethodGet, "/admin/pro-codes?limit=50&offset=100&status=free&q=winner&batch=6f1d1c2e-1111-4222-8333-944455556666", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", w.Code, w.Body)
	}
	var body adminProCodesResponse
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if body.Total != 120 || len(body.Codes) != 1 {
		t.Fatalf("body = %+v, want total 120 and one code", body)
	}
	f := fs.listed[0]
	if f.Limit != 50 || f.Offset != 100 || f.Status != models.ProCodeFree || f.Query != "winner" || f.BatchID == nil {
		t.Fatalf("filter = %+v", f)
	}

	for _, bad := range []string{"limit=0", "limit=201", "offset=-1", "status=used", "batch=nope"} {
		if w := serveProCode(app, http.MethodGet, "/admin/pro-codes?"+bad, nil); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", bad, w.Code)
		}
	}
}

func TestAdminListProCodeBatchesAnswersAnEmptyArray(t *testing.T) {
	app := &App{store: newProCodeStore(models.User{})}
	w := serveProCode(app, http.MethodGet, "/admin/pro-codes/batches", nil)
	if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != "[]" {
		t.Fatalf("got %d %s, want 200 []", w.Code, w.Body)
	}
}
