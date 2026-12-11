package handlers_test

// admin_auth_test.go drives the FULL admin auth state machine (docs/ADMIN_AUTH.md)
// through real HTTP: login (wrong/right password, disabled, unknown email),
// the unenrolled-session restrictions, enroll → activate → verify with a real
// TOTP code computed in-test, session expiry, logout, rate limiting, the 503
// fail-closed enc-key gate, and the /admin group accepting EITHER a fully
// authenticated session OR the ADMIN_KEYS machine bearer.
//
// Like admin_wallets_test.go this lives in the EXTERNAL handlers_test package:
// api/middleware imports api/handlers, so testing against the REAL
// mw.RequireAdmin() gate (not a stub) requires this layout.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/pquerna/otp/totp"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// testTOTPIssuer is deliberately NOT handlers.DefaultTOTPIssuer: the point of
// admin.totp_issuer is that each deployment carries its own label, so a
// regression to a hardcoded constant must fail here rather than pass by
// coincidence.
const testTOTPIssuer = "League.fun Admin (test-harness)"

// --- in-memory fakes -------------------------------------------------------

type fakeAdminUserRepo struct {
	mu   sync.Mutex
	rows map[uuid.UUID]models.AdminUser
	// afterGetByEmail runs after the login read, standing in for time spent there.
	afterGetByEmail func()
	// afterGetByID runs once after the next session read, standing in for a
	// concurrent request that changes the row in between.
	afterGetByID func()
}

func newFakeAdminUserRepo() *fakeAdminUserRepo {
	return &fakeAdminUserRepo{rows: make(map[uuid.UUID]models.AdminUser)}
}

func (r *fakeAdminUserRepo) Create(_ context.Context, email, passwordHash string) (models.AdminUser, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, existing := range r.rows {
		if existing.Email == email {
			return models.AdminUser{}, &pgconn.PgError{Code: "23505"}
		}
	}
	user := models.AdminUser{ID: uuid.New(), Email: email, PasswordHash: passwordHash, CreatedAt: time.Now()}
	r.rows[user.ID] = user
	return user, nil
}

func (r *fakeAdminUserRepo) GetByEmail(_ context.Context, email string) (models.AdminUser, error) {
	if r.afterGetByEmail != nil {
		defer r.afterGetByEmail()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, u := range r.rows {
		if u.Email == email {
			return u, nil
		}
	}
	return models.AdminUser{}, gorm.ErrRecordNotFound
}

func (r *fakeAdminUserRepo) GetByID(_ context.Context, id uuid.UUID) (models.AdminUser, error) {
	if hook := r.afterGetByID; hook != nil {
		r.afterGetByID = nil
		defer hook()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	u, ok := r.rows[id]
	if !ok {
		return models.AdminUser{}, gorm.ErrRecordNotFound
	}
	return u, nil
}

// The fakes apply the same WHERE guards as the gorm store.
func (r *fakeAdminUserRepo) SetTOTPSecret(_ context.Context, id uuid.UUID, secretEnc string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	u, ok := r.rows[id]
	if !ok || u.TOTPEnrolledAt != nil {
		return store.ErrAdminTOTPEnrollmentChanged
	}
	u.TOTPSecretEnc = &secretEnc
	r.rows[id] = u
	return nil
}

func (r *fakeAdminUserRepo) SetTOTPEnrolled(_ context.Context, id uuid.UUID, secretEnc string, at time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	u, ok := r.rows[id]
	if !ok || u.TOTPEnrolledAt != nil || u.TOTPSecretEnc == nil || *u.TOTPSecretEnc != secretEnc {
		return store.ErrAdminTOTPEnrollmentChanged
	}
	u.TOTPEnrolledAt = &at
	r.rows[id] = u
	return nil
}

func (r *fakeAdminUserRepo) ConsumeTOTPStep(_ context.Context, id uuid.UUID, step int64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	u, ok := r.rows[id]
	if !ok || (u.TOTPLastStep != nil && *u.TOTPLastStep >= step) {
		return store.ErrAdminTOTPStepUsed
	}
	u.TOTPLastStep = &step
	r.rows[id] = u
	return nil
}

// update edits a row directly, for state no handler reaches.
func (r *fakeAdminUserRepo) update(id uuid.UUID, fn func(*models.AdminUser)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	u := r.rows[id]
	fn(&u)
	r.rows[id] = u
}

func (r *fakeAdminUserRepo) Disable(_ context.Context, email string, at time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	for id, u := range r.rows {
		if u.Email == email {
			u.DisabledAt = &at
			r.rows[id] = u
			return nil
		}
	}
	return gorm.ErrRecordNotFound
}

// No handler rotates a password; the CLI does, against the real store.
func (r *fakeAdminUserRepo) RotatePassword(context.Context, string, string) (int64, error) {
	panic("RotatePassword")
}

type fakeAdminSessionRepo struct {
	mu   sync.Mutex
	rows map[string]models.AdminSession
}

func newFakeAdminSessionRepo() *fakeAdminSessionRepo {
	return &fakeAdminSessionRepo{rows: make(map[string]models.AdminSession)}
}

func (r *fakeAdminSessionRepo) Create(_ context.Context, session models.AdminSession) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.rows[session.TokenHash] = session
	return nil
}

func (r *fakeAdminSessionRepo) GetByTokenHash(_ context.Context, tokenHash string) (models.AdminSession, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, ok := r.rows[tokenHash]
	if !ok {
		return models.AdminSession{}, gorm.ErrRecordNotFound
	}
	return s, nil
}

func (r *fakeAdminSessionRepo) SetTOTPVerified(_ context.Context, tokenHash string, expiresAt time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, ok := r.rows[tokenHash]
	if !ok {
		return gorm.ErrRecordNotFound
	}
	s.TOTPVerified = true
	s.ExpiresAt = expiresAt
	r.rows[tokenHash] = s
	return nil
}

func (r *fakeAdminSessionRepo) Delete(_ context.Context, tokenHash string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.rows, tokenHash)
	return nil
}

func (r *fakeAdminSessionRepo) DeleteExpiredBefore(_ context.Context, cutoff time.Time) (int64, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	var n int64
	for hash, s := range r.rows {
		if s.ExpiresAt.Before(cutoff) {
			delete(r.rows, hash)
			n++
		}
	}
	return n, nil
}

// adminAuthFakeStore exposes only the admin-auth repos; every other accessor
// panics via the embedded nil interface (the established convention).
type adminAuthFakeStore struct {
	store.Store
	users     *fakeAdminUserRepo
	sessions  *fakeAdminSessionRepo
	auditRows []models.AdminAuditLog
}

type adminCreationAuditRepo struct {
	store.AdminAuditRepo
	parent *adminAuthFakeStore
}

func (r adminCreationAuditRepo) Insert(_ context.Context, row models.AdminAuditLog) error {
	r.parent.auditRows = append(r.parent.auditRows, row)
	return nil
}
func (f *adminAuthFakeStore) AdminAudit() store.AdminAuditRepo {
	return adminCreationAuditRepo{parent: f}
}
func (f *adminAuthFakeStore) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return fn(f)
}
func (f *adminAuthFakeStore) AdminUser() store.AdminUserRepo       { return f.users }
func (f *adminAuthFakeStore) AdminSession() store.AdminSessionRepo { return f.sessions }
func (f *adminAuthFakeStore) IsErrNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound)
}

// --- harness ---------------------------------------------------------------

var testEncKey = bytes.Repeat([]byte{0x5a}, 32)

type authHarness struct {
	t         *testing.T
	engine    *gin.Engine
	adminAuth *handlers.AdminAuth
	users     *fakeAdminUserRepo
	sessions  *fakeAdminSessionRepo
}

// newAuthHarness wires the real /admin/auth handler set plus a /admin/ping
// route behind the REAL mw.RequireAdmin() gate (adminKeys {"testkey":"ops"}),
// all over the in-memory fakes. encKey nil exercises the 503 fail-closed gate.
func newAuthHarness(t *testing.T, encKey []byte) *authHarness {
	t.Helper()
	return newAuthHarnessWithIssuer(t, encKey, testTOTPIssuer)
}

// newAuthHarnessWithIssuer exists so the default-issuer case can be driven
// through the real enroll endpoint instead of reaching into the handler.
func newAuthHarnessWithIssuer(t *testing.T, encKey []byte, issuer string) *authHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)

	users := newFakeAdminUserRepo()
	sessions := newFakeAdminSessionRepo()
	fs := &adminAuthFakeStore{users: users, sessions: sessions}

	adminAuth := handlers.NewAdminAuth(fs, encKey, issuer)
	mgr := middleware.New(fs, config.Privy{}, map[string]string{"testkey": "ops"}, nil)

	engine := gin.New()
	auth := engine.Group("/admin/auth")
	auth.POST("/login", adminAuth.HandleLogin)
	auth.POST("/totp/enroll", adminAuth.HandleTOTPEnroll)
	auth.POST("/totp/activate", adminAuth.HandleTOTPActivate)
	auth.POST("/totp/verify", adminAuth.HandleTOTPVerify)
	auth.GET("/session", adminAuth.HandleSession)
	auth.POST("/logout", adminAuth.HandleLogout)

	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.POST("/admins", adminAuth.HandleCreateAdmin)
	admin.GET("/ping", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"admin_name": c.MustGet("admin_name")})
	})

	return &authHarness{t: t, engine: engine, adminAuth: adminAuth, users: users, sessions: sessions}
}

// createAdmin provisions an admin the way cmd/adminuser does and returns the
// plaintext password.
func (h *authHarness) createAdmin(email string) string {
	h.t.Helper()
	password, err := adminauth.GeneratePassword()
	if err != nil {
		h.t.Fatalf("GeneratePassword: %v", err)
	}
	hash, err := adminauth.HashPassword(password)
	if err != nil {
		h.t.Fatalf("HashPassword: %v", err)
	}
	if _, err := h.users.Create(context.Background(), email, hash); err != nil {
		h.t.Fatalf("users.Create: %v", err)
	}
	return password
}

// do issues a request. body non-nil is JSON-encoded; cookies are attached
// verbatim; bearer non-empty becomes an Authorization header.
func (h *authHarness) do(method, path string, body any, cookies []*http.Cookie, bearer string) *httptest.ResponseRecorder {
	h.t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			h.t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	for _, cookie := range cookies {
		req.AddCookie(cookie)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	rec := httptest.NewRecorder()
	h.engine.ServeHTTP(rec, req)
	return rec
}

// login performs a login and returns the recorder plus the session cookie (nil
// when none was set).
func (h *authHarness) login(email, password string) (*httptest.ResponseRecorder, *http.Cookie) {
	h.t.Helper()
	rec := h.do(http.MethodPost, "/admin/auth/login", gin.H{"email": email, "password": password}, nil, "")
	for _, cookie := range rec.Result().Cookies() {
		if cookie.Name == handlers.AdminSessionCookie {
			return rec, cookie
		}
	}
	return rec, nil
}

// enrollAndActivate walks a fresh session through enroll → activate with a
// real TOTP code and returns the shared secret for later verify calls.
func (h *authHarness) enrollAndActivate(cookie *http.Cookie) string {
	h.t.Helper()
	rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, []*http.Cookie{cookie}, "")
	if rec.Code != http.StatusOK {
		h.t.Fatalf("enroll: status %d body %s", rec.Code, rec.Body.String())
	}
	var body struct {
		OtpauthURL string `json:"otpauth_url"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		h.t.Fatalf("enroll body: %v", err)
	}
	secret := totpSecretFromURL(h.t, body.OtpauthURL)

	code := totpCode(h.t, secret)
	rec = h.do(http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": code}, []*http.Cookie{cookie}, "")
	if rec.Code != http.StatusOK {
		h.t.Fatalf("activate: status %d body %s", rec.Code, rec.Body.String())
	}
	return secret
}

func totpSecretFromURL(t *testing.T, otpauthURL string) string {
	t.Helper()
	u, err := url.Parse(otpauthURL)
	if err != nil {
		t.Fatalf("parse otpauth url %q: %v", otpauthURL, err)
	}
	secret := u.Query().Get("secret")
	if secret == "" {
		t.Fatalf("otpauth url %q has no secret param", otpauthURL)
	}
	return secret
}

func totpCode(t *testing.T, secret string) string {
	t.Helper()
	return totpCodeAt(t, secret, time.Now())
}

func totpCodeAt(t *testing.T, secret string, at time.Time) string {
	t.Helper()
	code, err := totp.GenerateCode(secret, at)
	if err != nil {
		t.Fatalf("GenerateCode: %v", err)
	}
	return code
}

// --- tests -----------------------------------------------------------------

// TestAdminAuthLogin covers the password step: unknown email, wrong password,
// and disabled account all collapse into 401 invalid_credentials; a correct
// login sets the full-attribute session cookie, creates a totp_verified=false
// row, and reports enrollment state.
func TestAdminAuthLogin(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")

	// Unknown email.
	rec, _ := h.login("nobody@example.com", "whatever")
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("unknown email: status %d, want 401", rec.Code)
	}

	// Wrong password.
	rec, cookie := h.login("alice@example.com", "wrong-password")
	if rec.Code != http.StatusUnauthorized || cookie != nil {
		t.Errorf("wrong password: status %d cookie %v, want 401 and no cookie", rec.Code, cookie)
	}

	// Right password.
	rec, cookie = h.login("alice@example.com", password)
	if rec.Code != http.StatusOK {
		t.Fatalf("login: status %d body %s", rec.Code, rec.Body.String())
	}
	if cookie == nil {
		t.Fatal("login set no session cookie")
	}
	if !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/" {
		t.Errorf("cookie attributes = HttpOnly:%v Secure:%v SameSite:%v Path:%q, want HttpOnly/Secure/Strict//", cookie.HttpOnly, cookie.Secure, cookie.SameSite, cookie.Path)
	}
	var body struct {
		TOTPEnrolled bool `json:"totp_enrolled"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.TOTPEnrolled {
		t.Errorf("login body = %s (err %v), want totp_enrolled=false", rec.Body.String(), err)
	}

	// The stored session is NOT the cookie value, and is not yet verified.
	if _, ok := h.sessions.rows[cookie.Value]; ok {
		t.Error("session stored under the raw cookie value — must store the hash")
	}
	stored, err := h.sessions.GetByTokenHash(context.Background(), adminauth.HashSessionToken(cookie.Value))
	if err != nil {
		t.Fatalf("stored session not found by token hash: %v", err)
	}
	if stored.TOTPVerified {
		t.Error("fresh session already totp_verified — passwords alone must never authenticate")
	}

	// Disabled account.
	if err := h.users.Disable(context.Background(), "alice@example.com", time.Now()); err != nil {
		t.Fatalf("Disable: %v", err)
	}
	rec, _ = h.login("alice@example.com", password)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("disabled user login: status %d, want 401", rec.Code)
	}
}

// TestAdminAuthUnenrolledSessionRestrictions proves a password-only session of
// an UNENROLLED user can only progress through enroll/activate: /admin is
// walled off, and totp/verify (the enrolled-user path) is a 409.
func TestAdminAuthUnenrolledSessionRestrictions(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	cookies := []*http.Cookie{cookie}

	if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("/admin/ping with unenrolled session: status %d, want 401", rec.Code)
	}
	if rec := h.do(http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": "123456"}, cookies, ""); rec.Code != http.StatusConflict {
		t.Errorf("verify while unenrolled: status %d, want 409", rec.Code)
	}
	// Activate before enroll (no pending secret) is also a 409.
	if rec := h.do(http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": "123456"}, cookies, ""); rec.Code != http.StatusConflict {
		t.Errorf("activate before enroll: status %d, want 409", rec.Code)
	}
	// No session at all → 401 on enroll.
	if rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, nil, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("enroll without session: status %d, want 401", rec.Code)
	}
}

// TestAdminAuthEnrollActivateFlow walks the happy path with a REAL TOTP code:
// enroll returns an otpauth:// URI, a wrong code is rejected, the right code
// finalizes enrollment AND promotes the session, and /admin then attributes
// actions to the session email.
func TestAdminAuthEnrollActivateFlow(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	cookies := []*http.Cookie{cookie}

	rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, cookies, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("enroll: status %d body %s", rec.Code, rec.Body.String())
	}
	var enrollBody struct {
		OtpauthURL string `json:"otpauth_url"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &enrollBody); err != nil {
		t.Fatalf("enroll body: %v", err)
	}
	if !strings.HasPrefix(enrollBody.OtpauthURL, "otpauth://totp/") || !strings.Contains(enrollBody.OtpauthURL, "alice@example.com") {
		t.Errorf("otpauth url %q malformed", enrollBody.OtpauthURL)
	}
	secret := totpSecretFromURL(t, enrollBody.OtpauthURL)

	// The seed is stored ENCRYPTED — never the base32 plaintext — and decrypts
	// back to it under the configured key (encryption round-trip through the
	// full handler path).
	user, err := h.users.GetByEmail(context.Background(), "alice@example.com")
	if err != nil || user.TOTPSecretEnc == nil {
		t.Fatalf("user after enroll: %+v err %v", user, err)
	}
	if strings.Contains(*user.TOTPSecretEnc, secret) {
		t.Error("stored TOTP seed contains the plaintext secret")
	}
	decrypted, err := adminauth.DecryptSecret(testEncKey, *user.TOTPSecretEnc)
	if err != nil || decrypted != secret {
		t.Errorf("stored seed decrypts to %q (err %v), want %q", decrypted, err, secret)
	}
	if user.TOTPEnrolledAt != nil {
		t.Error("enroll alone marked the user enrolled — only activate may")
	}

	// Wrong code: rejected, still unenrolled.
	rec = h.do(http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": "000000"}, cookies, "")
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("activate with wrong code: status %d, want 401", rec.Code)
	}

	// Real code: enrolled + session promoted.
	rec = h.do(http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": totpCode(t, secret)}, cookies, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("activate: status %d body %s", rec.Code, rec.Body.String())
	}
	user, _ = h.users.GetByEmail(context.Background(), "alice@example.com")
	if user.TOTPEnrolledAt == nil {
		t.Error("activate did not set totp_enrolled_at")
	}

	rec = h.do(http.MethodGet, "/admin/ping", nil, cookies, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("/admin/ping after activate: status %d body %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "alice@example.com") {
		t.Errorf("audit attribution: /admin/ping body %s, want the session email", rec.Body.String())
	}

	// Re-enrolling once enrolled is refused.
	if rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, cookies, ""); rec.Code != http.StatusConflict {
		t.Errorf("re-enroll after activation: status %d, want 409", rec.Code)
	}
}

// TestAdminAuthVerifyFlow covers the returning-operator path: login again
// after enrollment reports totp_enrolled=true, /admin stays walled off until
// verify, a wrong code is rejected, and the right code opens the gate.
func TestAdminAuthVerifyFlow(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	secret := h.enrollAndActivate(cookie)

	// Fresh login: enrolled, but the NEW session is unverified.
	rec, cookie2 := h.login("alice@example.com", password)
	var body struct {
		TOTPEnrolled bool `json:"totp_enrolled"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || !body.TOTPEnrolled {
		t.Errorf("second login body = %s (err %v), want totp_enrolled=true", rec.Body.String(), err)
	}
	cookies := []*http.Cookie{cookie2}

	if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("/admin/ping before verify: status %d, want 401", rec.Code)
	}
	if rec := h.do(http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": "000000"}, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("verify with wrong code: status %d, want 401", rec.Code)
	}
	// The next step's code: activate already used the current one.
	next := totpCodeAt(t, secret, time.Now().Add(adminauth.TOTPPeriod*time.Second))
	if rec := h.do(http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": next}, cookies, ""); rec.Code != http.StatusOK {
		t.Errorf("verify with real code: status %d body %s", rec.Code, rec.Body.String())
	}
	if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != http.StatusOK {
		t.Errorf("/admin/ping after verify: status %d, want 200", rec.Code)
	}
}

// TestAdminAuthSessionExpiry proves expiry at both layers: the auth endpoints
// (handler clock, frozen forward) and the /admin gate (a verified-but-expired
// session row is rejected).
func TestAdminAuthSessionExpiry(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	cookies := []*http.Cookie{cookie}

	if rec := h.do(http.MethodGet, "/admin/auth/session", nil, cookies, ""); rec.Code != http.StatusOK {
		t.Fatalf("session before expiry: status %d", rec.Code)
	}

	// Jump the handler clock past the 15-minute pre-TOTP window.
	h.adminAuth.SetNowFunc(func() time.Time { return time.Now().Add(16 * time.Minute) })
	if rec := h.do(http.MethodGet, "/admin/auth/session", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("session after expiry: status %d, want 401", rec.Code)
	}
	if rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("enroll on expired session: status %d, want 401", rec.Code)
	}

	// Middleware layer: a fully verified session whose expires_at has passed.
	user, err := h.users.GetByEmail(context.Background(), "alice@example.com")
	if err != nil {
		t.Fatalf("GetByEmail: %v", err)
	}
	enrolledAt := time.Now().Add(-time.Hour)
	h.users.update(user.ID, func(u *models.AdminUser) { u.TOTPEnrolledAt = &enrolledAt })
	token, tokenHash, err := adminauth.NewSessionToken()
	if err != nil {
		t.Fatalf("NewSessionToken: %v", err)
	}
	if err := h.sessions.Create(context.Background(), models.AdminSession{
		TokenHash:    tokenHash,
		AdminUserID:  user.ID,
		CreatedAt:    time.Now().Add(-24 * time.Hour),
		ExpiresAt:    time.Now().Add(-time.Minute),
		CreatedIP:    "192.0.2.1",
		TOTPVerified: true,
	}); err != nil {
		t.Fatalf("sessions.Create: %v", err)
	}
	expiredCookie := &http.Cookie{Name: handlers.AdminSessionCookie, Value: token}
	if rec := h.do(http.MethodGet, "/admin/ping", nil, []*http.Cookie{expiredCookie}, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("/admin/ping with expired verified session: status %d, want 401", rec.Code)
	}
}

// TestAdminAuthDisabledUserSessionRevoked proves disabling an admin kills
// their LIVE fully-authenticated session on the next request — no grace.
func TestAdminAuthDisabledUserSessionRevoked(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	h.enrollAndActivate(cookie)
	cookies := []*http.Cookie{cookie}

	if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != http.StatusOK {
		t.Fatalf("/admin/ping before disable: status %d", rec.Code)
	}
	if err := h.users.Disable(context.Background(), "alice@example.com", time.Now()); err != nil {
		t.Fatalf("Disable: %v", err)
	}
	if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("/admin/ping after disable: status %d, want 401", rec.Code)
	}
	if rec := h.do(http.MethodGet, "/admin/auth/session", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("session probe after disable: status %d, want 401", rec.Code)
	}
}

// TestAdminAuthRotationRevokesOlderSessions proves both session checks refuse
// a session created at or before password_rotated_at, and pass a newer one.
func TestAdminAuthRotationRevokesOlderSessions(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	h.enrollAndActivate(cookie)
	cookies := []*http.Cookie{cookie}

	session, err := h.sessions.GetByTokenHash(context.Background(), adminauth.HashSessionToken(cookie.Value))
	if err != nil {
		t.Fatalf("GetByTokenHash: %v", err)
	}
	user, err := h.users.GetByEmail(context.Background(), "alice@example.com")
	if err != nil {
		t.Fatalf("GetByEmail: %v", err)
	}
	setRotatedAt := func(at *time.Time) {
		h.users.mu.Lock()
		defer h.users.mu.Unlock()
		u := h.users.rows[user.ID]
		u.PasswordRotatedAt = at
		h.users.rows[user.ID] = u
	}
	before := session.CreatedAt.Add(-time.Second)
	equal := session.CreatedAt
	after := session.CreatedAt.Add(time.Second)

	for _, tc := range []struct {
		name      string
		rotatedAt *time.Time
		want      int
	}{
		{"never rotated", nil, http.StatusOK},
		{"rotated before the session", &before, http.StatusOK},
		{"rotated at the session's creation", &equal, http.StatusUnauthorized},
		{"rotated after the session", &after, http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setRotatedAt(tc.rotatedAt)
			if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != tc.want {
				t.Errorf("/admin/ping: status %d, want %d", rec.Code, tc.want)
			}
			if rec := h.do(http.MethodGet, "/admin/auth/session", nil, cookies, ""); rec.Code != tc.want {
				t.Errorf("/admin/auth/session: status %d, want %d", rec.Code, tc.want)
			}
		})
	}
}

// TestAdminAuthLoginStampsSessionBeforeRead proves login takes the session's
// created_at before it reads the hash. A later stamp lets a login that read
// the old hash outlive a rotation that commits during the argon2 verify.
func TestAdminAuthLoginStampsSessionBeforeRead(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")

	readAt := time.Now()
	clock := readAt
	h.adminAuth.SetNowFunc(func() time.Time { return clock })
	h.users.afterGetByEmail = func() { clock = readAt.Add(time.Minute) }

	_, cookie := h.login("alice@example.com", password)
	if cookie == nil {
		t.Fatal("login set no session cookie")
	}
	session, err := h.sessions.GetByTokenHash(context.Background(), adminauth.HashSessionToken(cookie.Value))
	if err != nil {
		t.Fatalf("GetByTokenHash: %v", err)
	}
	if !session.CreatedAt.Equal(readAt) {
		t.Errorf("session created_at = %v, want the pre-read time %v", session.CreatedAt, readAt)
	}
}

// TestAdminAuthLogout proves logout revokes server-side (the row is gone, not
// just the cookie) and expires the cookie.
func TestAdminAuthLogout(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	h.enrollAndActivate(cookie)
	cookies := []*http.Cookie{cookie}

	rec := h.do(http.MethodPost, "/admin/auth/logout", nil, cookies, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("logout: status %d, want 204", rec.Code)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == handlers.AdminSessionCookie && c.MaxAge >= 0 {
			t.Errorf("logout cookie MaxAge = %d, want negative (delete)", c.MaxAge)
		}
	}
	if _, err := h.sessions.GetByTokenHash(context.Background(), adminauth.HashSessionToken(cookie.Value)); err == nil {
		t.Error("session row survived logout — revocation must be server-side")
	}
	if rec := h.do(http.MethodGet, "/admin/ping", nil, cookies, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("/admin/ping after logout: status %d, want 401", rec.Code)
	}
}

// TestAdminAuthLoginRateLimit proves the per-(IP,email) token bucket: the 6th
// attempt inside a minute is 429 — even with the CORRECT password — while a
// different email from the same IP is unaffected. The clock is pinned because
// each attempt runs argon2id: on a loaded machine the five attempts take long
// enough in wall time to refill a token.
func TestAdminAuthLoginRateLimit(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	h.createAdmin("bob@example.com")
	now := time.Now()
	h.adminAuth.SetNowFunc(func() time.Time { return now })

	for i := 0; i < 5; i++ {
		rec, _ := h.login("alice@example.com", "wrong-password")
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: status %d, want 401", i+1, rec.Code)
		}
	}
	rec, _ := h.login("alice@example.com", password)
	if rec.Code != http.StatusTooManyRequests {
		t.Errorf("6th attempt: status %d, want 429 (correct password must not bypass the limiter)", rec.Code)
	}
	rec, _ = h.login("bob@example.com", "also-wrong")
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("different email same IP: status %d, want 401 (not rate limited)", rec.Code)
	}

	// Only the injected clock refills the bucket: 5/min is one token per 12s.
	now = now.Add(12 * time.Second)
	if rec, _ := h.login("alice@example.com", password); rec.Code != http.StatusOK {
		t.Errorf("after a 12s clock advance: status %d, want 200 (limiter must read the handler clock)", rec.Code)
	}
	if rec, _ := h.login("alice@example.com", password); rec.Code != http.StatusTooManyRequests {
		t.Errorf("second attempt after one refill: status %d, want 429", rec.Code)
	}
}

// TestAdminAuthBearerPathStillWorks proves the ADMIN_KEYS machine path is
// untouched by session auth: a valid bearer passes with its key NAME as the
// audit identity, an unknown bearer still 401s, and a bearer NEVER falls
// through to the cookie path.
func TestAdminAuthBearerPathStillWorks(t *testing.T) {
	h := newAuthHarness(t, testEncKey)

	rec := h.do(http.MethodGet, "/admin/ping", nil, nil, "testkey")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "ops") {
		t.Errorf("bearer path: status %d body %s, want 200 with admin_name ops", rec.Code, rec.Body.String())
	}
	if rec := h.do(http.MethodGet, "/admin/ping", nil, nil, "wrong-key"); rec.Code != http.StatusUnauthorized {
		t.Errorf("unknown bearer: status %d, want 401", rec.Code)
	}

	// A valid session cookie AND an invalid bearer: the presented bearer wins
	// (and fails) — credentials are never mixed.
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	h.enrollAndActivate(cookie)
	if rec := h.do(http.MethodGet, "/admin/ping", nil, []*http.Cookie{cookie}, "wrong-key"); rec.Code != http.StatusUnauthorized {
		t.Errorf("bad bearer + good cookie: status %d, want 401", rec.Code)
	}
}

// TestAdminAuthEncKeyFailClosed proves the 503 gate: with no
// admin_totp_enc_key every /admin/auth endpoint except logout is down, no
// cookie is ever set, and the bearer path keeps working.
func TestAdminAuthEncKeyFailClosed(t *testing.T) {
	h := newAuthHarness(t, nil)
	h.createAdmin("alice@example.com")

	for _, probe := range []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/admin/auth/login", gin.H{"email": "alice@example.com", "password": "x"}},
		{http.MethodPost, "/admin/auth/totp/enroll", nil},
		{http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": "123456"}},
		{http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": "123456"}},
		{http.MethodGet, "/admin/auth/session", nil},
	} {
		rec := h.do(probe.method, probe.path, probe.body, nil, "")
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("%s %s without enc key: status %d, want 503", probe.method, probe.path, rec.Code)
		}
		for _, c := range rec.Result().Cookies() {
			if c.Name == handlers.AdminSessionCookie {
				t.Errorf("%s %s set a session cookie while disabled", probe.method, probe.path)
			}
		}
	}

	// Logout still answers (revocation must survive key rotation).
	if rec := h.do(http.MethodPost, "/admin/auth/logout", nil, nil, ""); rec.Code != http.StatusNoContent {
		t.Errorf("logout without enc key: status %d, want 204", rec.Code)
	}
	// Machine access unaffected.
	if rec := h.do(http.MethodGet, "/admin/ping", nil, nil, "testkey"); rec.Code != http.StatusOK {
		t.Errorf("bearer without enc key: status %d, want 200", rec.Code)
	}
}

// TestAdminAuthTOTPIssuerIsPerDeployment pins the authenticator label to
// configuration.
//
// The issuer and the account name are ALL an authenticator app displays. A
// hardcoded issuer makes test and production two identical entries for the
// same operator — indistinguishable in the app, and choosing wrong costs a
// 401 plus one of the five attempts per minute that (IP, email) bucket
// allows. Nothing else in this file catches it: the other tests assert the
// URL parses and carries the email, which a shared issuer does too.
func TestAdminAuthTOTPIssuerIsPerDeployment(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)

	rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, []*http.Cookie{cookie}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("enroll: status %d body %s", rec.Code, rec.Body.String())
	}
	var body struct {
		OtpauthURL string `json:"otpauth_url"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("enroll body: %v", err)
	}

	u, err := url.Parse(body.OtpauthURL)
	if err != nil {
		t.Fatalf("parse otpauth url %q: %v", body.OtpauthURL, err)
	}
	// Both halves matter: the `issuer` query parameter is what most apps read,
	// and the label path segment is what the rest fall back to.
	if got := u.Query().Get("issuer"); got != testTOTPIssuer {
		t.Errorf("issuer param = %q, want %q", got, testTOTPIssuer)
	}
	if !strings.HasPrefix(u.Path, "/"+testTOTPIssuer+":") {
		t.Errorf("otpauth label %q does not carry issuer %q", u.Path, testTOTPIssuer)
	}
}

// TestAdminAuthTOTPIssuerDefaults covers the other side: an unset
// admin.totp_issuer must fall back rather than emit an empty label, which
// pquerna/otp rejects outright — turning a cosmetic config omission into a 500
// on enrollment.
func TestAdminAuthTOTPIssuerDefaults(t *testing.T) {
	for _, blank := range []string{"", "   "} {
		h := newAuthHarnessWithIssuer(t, testEncKey, blank)
		password := h.createAdmin("alice@example.com")
		_, cookie := h.login("alice@example.com", password)

		rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, []*http.Cookie{cookie}, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("enroll with issuer %q: status %d body %s", blank, rec.Code, rec.Body.String())
		}
		var body struct {
			OtpauthURL string `json:"otpauth_url"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("enroll body: %v", err)
		}
		u, err := url.Parse(body.OtpauthURL)
		if err != nil {
			t.Fatalf("parse otpauth url %q: %v", body.OtpauthURL, err)
		}
		if got := u.Query().Get("issuer"); got != handlers.DefaultTOTPIssuer {
			t.Errorf("issuer for %q = %q, want %q", blank, got, handlers.DefaultTOTPIssuer)
		}
	}
}

func TestCreateAdminRequiresVerifiedHumanSession(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("owner@example.com")
	for _, bearer := range []string{"", "testkey"} {
		rec := h.do(http.MethodPost, "/admin/admins", gin.H{"email": "new@example.com"}, nil, bearer)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("bearer %q: %d", bearer, rec.Code)
		}
	}
	_, cookie := h.login("owner@example.com", password)
	rec := h.do(http.MethodPost, "/admin/admins", gin.H{"email": "new@example.com"}, []*http.Cookie{cookie}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unverified: %d", rec.Code)
	}
	h.enrollAndActivate(cookie)
	rec = h.do(http.MethodPost, "/admin/admins", gin.H{"email": " NEW@EXAMPLE.COM "}, []*http.Cookie{cookie}, "")
	if rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("credentials must not be cached")
	}
	var body struct {
		Email    string `json:"email"`
		Password string `json:"initial_password"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Email != "new@example.com" || body.Password == "" {
		t.Fatal("missing credentials")
	}
	login, newCookie := h.login(body.Email, body.Password)
	if login.Code != http.StatusOK {
		t.Fatalf("new login: %d", login.Code)
	}
	ping := h.do(http.MethodGet, "/admin/ping", nil, []*http.Cookie{newCookie}, "")
	if ping.Code != http.StatusUnauthorized {
		t.Fatal("new admin bypassed TOTP")
	}
	duplicate := h.do(http.MethodPost, "/admin/admins", gin.H{"email": body.Email}, []*http.Cookie{cookie}, "")
	if duplicate.Code != http.StatusConflict {
		t.Fatalf("duplicate: %d", duplicate.Code)
	}
	invalid := h.do(http.MethodPost, "/admin/admins", gin.H{"email": "bad"}, []*http.Cookie{cookie}, "")
	if invalid.Code != http.StatusBadRequest {
		t.Fatalf("invalid email: %d", invalid.Code)
	}
}

// One TOTP code authenticates one session. A second session that presents the
// same code, or a code from an earlier step, is refused.
func TestAdminAuthTOTPCodeWorksOnce(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	clock := time.Unix(1_800_000_000, 0)
	h.adminAuth.SetNowFunc(func() time.Time { return clock })

	_, first := h.login("alice@example.com", password)
	rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, []*http.Cookie{first}, "")
	var enrollBody struct {
		OtpauthURL string `json:"otpauth_url"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &enrollBody); err != nil {
		t.Fatalf("enroll: %d %s", rec.Code, rec.Body.String())
	}
	secret := totpSecretFromURL(t, enrollBody.OtpauthURL)
	if rec := h.do(http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": totpCodeAt(t, secret, clock)}, []*http.Cookie{first}, ""); rec.Code != http.StatusOK {
		t.Fatalf("activate: %d %s", rec.Code, rec.Body.String())
	}

	// Two minutes on, so the rate limiter has refilled.
	clock = clock.Add(2 * time.Minute)
	_, second := h.login("alice@example.com", password)
	_, third := h.login("alice@example.com", password)
	code := totpCodeAt(t, secret, clock)

	if rec := h.do(http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": code}, []*http.Cookie{second}, ""); rec.Code != http.StatusOK {
		t.Fatalf("first use: %d %s", rec.Code, rec.Body.String())
	}
	if rec := h.do(http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": code}, []*http.Cookie{third}, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("replay on another session: %d, want 401", rec.Code)
	}
	earlier := totpCodeAt(t, secret, clock.Add(-adminauth.TOTPPeriod*time.Second))
	if rec := h.do(http.MethodPost, "/admin/auth/totp/verify", gin.H{"code": earlier}, []*http.Cookie{third}, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("earlier step: %d, want 401", rec.Code)
	}
	if rec := h.do(http.MethodGet, "/admin/ping", nil, []*http.Cookie{third}, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("replayed session reached /admin: %d", rec.Code)
	}
}

// An enroll that passed its enrolled check before a concurrent activation must
// not replace the seed afterward.
func TestAdminAuthEnrollRefusedOnceActivated(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	h.enrollAndActivate(cookie)
	user, _ := h.users.GetByEmail(context.Background(), "alice@example.com")
	seed := *user.TOTPSecretEnc

	// Make the next session read report the account as unenrolled.
	_, other := h.login("alice@example.com", password)
	enrolledAt := *user.TOTPEnrolledAt
	h.users.update(user.ID, func(u *models.AdminUser) { u.TOTPEnrolledAt = nil })
	h.users.afterGetByID = func() {
		h.users.update(user.ID, func(u *models.AdminUser) { u.TOTPEnrolledAt = &enrolledAt })
	}

	if rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, []*http.Cookie{other}, ""); rec.Code != http.StatusConflict {
		t.Fatalf("enroll racing activation: %d %s, want 409", rec.Code, rec.Body.String())
	}
	after, _ := h.users.GetByEmail(context.Background(), "alice@example.com")
	if *after.TOTPSecretEnc != seed {
		t.Fatal("the seed changed after activation")
	}
}

// Activation completes only against the seed its code was checked with. A
// concurrent enroll that replaced the seed makes it fail.
func TestAdminAuthActivateRefusedWhenSeedReplaced(t *testing.T) {
	h := newAuthHarness(t, testEncKey)
	password := h.createAdmin("alice@example.com")
	_, cookie := h.login("alice@example.com", password)
	rec := h.do(http.MethodPost, "/admin/auth/totp/enroll", nil, []*http.Cookie{cookie}, "")
	var enrollBody struct {
		OtpauthURL string `json:"otpauth_url"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &enrollBody); err != nil {
		t.Fatalf("enroll: %d %s", rec.Code, rec.Body.String())
	}
	secret := totpSecretFromURL(t, enrollBody.OtpauthURL)
	user, _ := h.users.GetByEmail(context.Background(), "alice@example.com")

	h.users.afterGetByID = func() {
		if err := h.users.SetTOTPSecret(context.Background(), user.ID, "replaced-seed"); err != nil {
			t.Errorf("concurrent enroll: %v", err)
		}
	}
	if rec := h.do(http.MethodPost, "/admin/auth/totp/activate", gin.H{"code": totpCode(t, secret)}, []*http.Cookie{cookie}, ""); rec.Code != http.StatusConflict {
		t.Fatalf("activate after seed replaced: %d %s, want 409", rec.Code, rec.Body.String())
	}
	after, _ := h.users.GetByEmail(context.Background(), "alice@example.com")
	if after.TOTPEnrolledAt != nil {
		t.Fatal("enrollment completed against a replaced seed")
	}
	session, _ := h.sessions.GetByTokenHash(context.Background(), adminauth.HashSessionToken(cookie.Value))
	if session.TOTPVerified {
		t.Fatal("session promoted against a replaced seed")
	}
}
