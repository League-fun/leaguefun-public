package handlers

import (
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/pquerna/otp/totp"

	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// AdminSessionCookie names the admin panel's session cookie. The value is an
// opaque 256-bit random token and only its SHA-256 hash is stored
// (admin_sessions.token_hash). The admin panel reverse-proxies the API under
// its own origin at /api/*, so a first-party SameSite=Strict cookie covers
// every call.
const AdminSessionCookie = "lf_admin_session"

const (
	// preTOTPSessionTTL bounds the password-only window: a session that has not
	// presented a TOTP code reaches only the /admin/auth/* endpoints, and only
	// for this long.
	preTOTPSessionTTL = 15 * time.Minute
	// fullSessionTTL is the lifetime after TOTP verification.
	fullSessionTTL = 12 * time.Hour
	// DefaultTOTPIssuer labels the enrollment when admin.totp_issuer is unset.
	// It names the product with no environment, which suits production only.
	DefaultTOTPIssuer = "League.fun Admin"
)

// AdminAuth serves the /admin/auth/* session endpoints (docs/ADMIN_AUTH.md):
// email and password login, mandatory TOTP enrollment and verification, and
// logout. It stays separate from App so admin auth never accretes into
// user-facing handlers.
type AdminAuth struct {
	store store.Store
	// encKey is the AES-256-GCM key for TOTP seeds. nil makes every
	// /admin/auth/* endpoint answer 503 (fail-closed); the ADMIN_KEYS bearer
	// path is unaffected.
	encKey []byte
	// limiter throttles the credential-guessing surfaces per (client IP, email)
	// at 5/min, in-memory and per-instance.
	limiter *adminauth.Limiter
	// totpIssuer is what an authenticator app displays for this deployment. It
	// is per-environment because the issuer and the admin's email are all an
	// authenticator shows, so a shared issuer gives one operator two identical
	// entries.
	totpIssuer string
	// now is the clock seam; tests freeze it to drive session expiry.
	now func() time.Time
}

// NewAdminAuth wires the admin session-auth handler set. encKey may be nil,
// which disables the surface with 503.
func NewAdminAuth(st store.Store, encKey []byte, totpIssuer string) *AdminAuth {
	if strings.TrimSpace(totpIssuer) == "" {
		totpIssuer = DefaultTOTPIssuer
	}
	return &AdminAuth{
		store:      st,
		encKey:     encKey,
		totpIssuer: totpIssuer,
		limiter:    adminauth.NewLimiter(5, time.Minute),
		now:        time.Now,
	}
}

// SetNowFunc overrides the handler clock for tests (and the embedded
// limiter's, so rate-limit windows follow the same frozen time).
func (a *AdminAuth) SetNowFunc(now func() time.Time) {
	a.now = now
	a.limiter.SetNowFunc(now)
}

// available answers the fail-closed gate: without admin_totp_enc_key there is
// no safe way to store TOTP seeds, so the whole session-auth surface answers
// 503 rather than running partly up without two-factor auth.
func (a *AdminAuth) available(c *gin.Context) bool {
	if len(a.encKey) == 0 {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "admin_auth_unavailable"})
		return false
	}
	return true
}

// dummyHash is a valid argon2id hash of an unguessable throwaway password.
// Login verifies against it on an unknown email so the "no such user" and
// "wrong password" paths cost the same time and cannot enumerate users.
var (
	dummyHashOnce sync.Once
	dummyHash     string
)

func loginDummyHash() string {
	dummyHashOnce.Do(func() {
		pw, err := adminauth.GeneratePassword()
		if err != nil {
			// On a rand failure a fixed string still costs comparable verify time
			// and always fails.
			pw = "dummy"
		}
		h, err := adminauth.HashPassword(pw)
		if err != nil {
			h = ""
		}
		dummyHash = h
	})
	return dummyHash
}

// setSessionCookie writes the session cookie with the full attribute set
// (HttpOnly, Secure, SameSite=Strict, Path=/). maxAge <= 0 deletes it. It calls
// http.SetCookie rather than gin's c.SetCookie so SameSite is set per cookie
// instead of through gin's context-global mode.
func setSessionCookie(c *gin.Context, token string, maxAge int) {
	http.SetCookie(c.Writer, &http.Cookie{
		Name:     AdminSessionCookie,
		Value:    token,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

// HandleLogin implements POST /admin/auth/login {email, password}.
//
// On success it creates a session with totp_verified=false and a short
// pre-TOTP expiry: a password alone never authenticates, because TOTP is
// mandatory. It reports whether the account still needs TOTP enrollment so the
// SPA can route to enroll or verify. Every credential failure — unknown email,
// wrong password, disabled account — collapses into one 401
// invalid_credentials, so nothing enumerates. Rate limited per (IP, email).
func (a *AdminAuth) HandleLogin(c *gin.Context) {
	if !a.available(c) {
		return
	}

	var req struct {
		Email    string `json:"email"    binding:"required"`
		Password string `json:"password" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	email := strings.ToLower(strings.TrimSpace(req.Email))

	if !a.limiter.Allow(c.ClientIP() + "|" + email) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "rate_limited"})
		return
	}

	// Stamped before the hash is read, so a rotation that commits during the
	// argon2 verify still revokes this session.
	now := a.now()
	ctx := c.Request.Context()
	user, err := a.store.AdminUser().GetByEmail(ctx, email)
	if err != nil {
		if a.store.IsErrNotFound(err) {
			// Spend the same argon2 cost as a real verification, for timing parity.
			adminauth.VerifyPassword(req.Password, loginDummyHash())
			c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid_credentials"})
			return
		}
		c.Error(err)
		return
	}

	if !adminauth.VerifyPassword(req.Password, user.PasswordHash) || user.DisabledAt != nil {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid_credentials"})
		return
	}

	token, tokenHash, err := adminauth.NewSessionToken()
	if err != nil {
		c.Error(err)
		return
	}
	session := models.AdminSession{
		TokenHash:    tokenHash,
		AdminUserID:  user.ID,
		CreatedAt:    now,
		ExpiresAt:    now.Add(preTOTPSessionTTL),
		CreatedIP:    c.ClientIP(),
		TOTPVerified: false,
	}
	if err := a.store.AdminSession().Create(ctx, session); err != nil {
		c.Error(err)
		return
	}

	setSessionCookie(c, token, int(fullSessionTTL.Seconds()))
	c.JSON(http.StatusOK, gin.H{
		"totp_enrolled": user.TOTPEnrolledAt != nil,
	})
}

// sessionUser resolves and validates the caller's session cookie: cookie
// present, session row exists, not expired, user exists, not disabled, and
// session newer than the last password rotation. It does not check TOTP state,
// because each endpoint enforces its own spot in the state machine. On failure
// it writes 401 and returns ok=false.
func (a *AdminAuth) sessionUser(c *gin.Context) (models.AdminSession, models.AdminUser, bool) {
	fail := func() (models.AdminSession, models.AdminUser, bool) {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		return models.AdminSession{}, models.AdminUser{}, false
	}

	token, err := c.Cookie(AdminSessionCookie)
	if err != nil || token == "" {
		return fail()
	}

	ctx := c.Request.Context()
	session, err := a.store.AdminSession().GetByTokenHash(ctx, adminauth.HashSessionToken(token))
	if err != nil {
		if a.store.IsErrNotFound(err) {
			return fail()
		}
		c.Error(err)
		return models.AdminSession{}, models.AdminUser{}, false
	}
	if !a.now().Before(session.ExpiresAt) {
		return fail()
	}

	user, err := a.store.AdminUser().GetByID(ctx, session.AdminUserID)
	if err != nil {
		if a.store.IsErrNotFound(err) {
			return fail()
		}
		c.Error(err)
		return models.AdminSession{}, models.AdminUser{}, false
	}
	if user.DisabledAt != nil || adminauth.SessionRevokedByRotation(session.CreatedAt, user.PasswordRotatedAt) {
		return fail()
	}

	return session, user, true
}

// HandleTOTPEnroll implements POST /admin/auth/totp/enroll. It requires a
// session on an account that is not yet enrolled. It generates a TOTP seed,
// stores it encrypted under admin_totp_enc_key, and returns the otpauth://
// provisioning URI for the SPA to render as a QR code. Enrollment completes
// only when activate proves possession, so calling enroll again before that
// rotates the pending seed and recovers a lost QR code.
func (a *AdminAuth) HandleTOTPEnroll(c *gin.Context) {
	if !a.available(c) {
		return
	}
	_, user, ok := a.sessionUser(c)
	if !ok {
		return
	}
	if user.TOTPEnrolledAt != nil {
		c.JSON(http.StatusConflict, gin.H{"error": "already_enrolled"})
		return
	}

	key, err := totp.Generate(totp.GenerateOpts{
		Issuer:      a.totpIssuer,
		AccountName: user.Email,
	})
	if err != nil {
		c.Error(err)
		return
	}

	secretEnc, err := adminauth.EncryptSecret(a.encKey, key.Secret())
	if err != nil {
		c.Error(err)
		return
	}
	if err := a.store.AdminUser().SetTOTPSecret(c.Request.Context(), user.ID, secretEnc); err != nil {
		if errors.Is(err, store.ErrAdminTOTPEnrollmentChanged) {
			c.JSON(http.StatusConflict, gin.H{"error": "already_enrolled"})
			return
		}
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{"otpauth_url": key.URL()})
}

// HandleTOTPActivate implements POST /admin/auth/totp/activate {code}. It
// requires a session, an account that is not yet enrolled, and a seed pending
// from enroll. A valid code proves the authenticator holds the seed, so the
// same step finalizes enrollment and promotes the session to fully
// authenticated: the code presented is itself the second factor. Rate limited
// per (IP, email), because codes are only 6 digits.
func (a *AdminAuth) HandleTOTPActivate(c *gin.Context) {
	if !a.available(c) {
		return
	}
	session, user, ok := a.sessionUser(c)
	if !ok {
		return
	}
	if user.TOTPEnrolledAt != nil {
		c.JSON(http.StatusConflict, gin.H{"error": "already_enrolled"})
		return
	}
	if user.TOTPSecretEnc == nil {
		c.JSON(http.StatusConflict, gin.H{"error": "not_enrolling"})
		return
	}
	a.consumeTOTP(c, session, user, true)
}

// HandleTOTPVerify implements POST /admin/auth/totp/verify {code}. It requires
// a session on an enrolled account, sets totp_verified=true, and extends the
// session to the full lifetime. Rate limited per (IP, email).
func (a *AdminAuth) HandleTOTPVerify(c *gin.Context) {
	if !a.available(c) {
		return
	}
	session, user, ok := a.sessionUser(c)
	if !ok {
		return
	}
	if user.TOTPEnrolledAt == nil || user.TOTPSecretEnc == nil {
		c.JSON(http.StatusConflict, gin.H{"error": "not_enrolled"})
		return
	}
	a.consumeTOTP(c, session, user, false)
}

// consumeTOTP is the shared tail of activate and verify: bind {code},
// rate-limit, decrypt the seed, validate the code, consume its step, then
// promote the session. Activate finalizes enrollment first.
func (a *AdminAuth) consumeTOTP(c *gin.Context, session models.AdminSession, user models.AdminUser, finalizeEnrollment bool) {
	var req struct {
		Code string `json:"code" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if !a.limiter.Allow(c.ClientIP() + "|" + user.Email) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "rate_limited"})
		return
	}

	secret, err := adminauth.DecryptSecret(a.encKey, *user.TOTPSecretEnc)
	if err != nil {
		c.Error(err)
		return
	}
	now := a.now()
	step, ok := adminauth.MatchTOTPStep(strings.TrimSpace(req.Code), secret, now)
	if !ok {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid_code"})
		return
	}

	ctx := c.Request.Context()
	// Atomic per account: a second session presenting the same code loses.
	if err := a.store.AdminUser().ConsumeTOTPStep(ctx, user.ID, step); err != nil {
		if errors.Is(err, store.ErrAdminTOTPStepUsed) {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid_code"})
			return
		}
		c.Error(err)
		return
	}
	if finalizeEnrollment {
		// Bound to the seed the code was checked against, so a concurrent
		// enroll that replaced it cannot be activated by this code.
		if err := a.store.AdminUser().SetTOTPEnrolled(ctx, user.ID, *user.TOTPSecretEnc, now); err != nil {
			if errors.Is(err, store.ErrAdminTOTPEnrollmentChanged) {
				c.JSON(http.StatusConflict, gin.H{"error": "enrollment_changed"})
				return
			}
			c.Error(err)
			return
		}
	}
	if err := a.store.AdminSession().SetTOTPVerified(ctx, session.TokenHash, now.Add(fullSessionTTL)); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{"ok": true})
}

// HandleSession implements GET /admin/auth/session, the SPA's identity probe
// on load. It answers 401 when no valid session exists, and otherwise reports
// the state-machine position so the SPA can route to enroll, verify, or the
// app itself.
func (a *AdminAuth) HandleSession(c *gin.Context) {
	if !a.available(c) {
		return
	}
	session, user, ok := a.sessionUser(c)
	if !ok {
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"email":         user.Email,
		"totp_enrolled": user.TOTPEnrolledAt != nil,
		"totp_verified": session.TOTPVerified,
	})
}

// HandleLogout implements POST /admin/auth/logout: it deletes the session row,
// which revokes server-side rather than only clearing the cookie, and expires
// the cookie. Always 204, because logging out of nothing is valid. It sits
// outside the 503 enc-key gate so revocation still works during a key rotation.
func (a *AdminAuth) HandleLogout(c *gin.Context) {
	if token, err := c.Cookie(AdminSessionCookie); err == nil && token != "" {
		if err := a.store.AdminSession().Delete(c.Request.Context(), adminauth.HashSessionToken(token)); err != nil {
			c.Error(err)
			return
		}
	}
	setSessionCookie(c, "", -1)
	c.Status(http.StatusNoContent)
}
