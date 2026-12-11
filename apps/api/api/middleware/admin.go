package middleware

import (
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
)

// RequireAdmin gates the /admin surface on either of two independent
// credentials:
//
//  1. An ADMIN_KEYS bearer key for machine access: a membership check against
//     the in-memory m.adminKeys map built at boot, with no token verification
//     and no DB lookup. An empty map rejects every bearer request.
//
//  2. A fully authenticated admin session cookie for the admin panel
//     (docs/ADMIN_AUTH.md). Fully authenticated is strict: the session row
//     exists, is unexpired and has totp_verified=true, and its admin user is
//     TOTP-enrolled, not disabled, and has rotated no password since the
//     session was created. A password-only session or an unenrolled
//     account never passes; those states reach only the /admin/auth/*
//     endpoints that finish authenticating.
//
// On success it sets "admin_name" in the gin context — the key name for bearer
// access, the admin user's email for session access — which handlers read for
// admin_audit_log attribution. Any failure responds 401 and aborts, so no admin
// handler is reached.
//
// The bearer path uses a plain map lookup rather than a constant-time compare:
// the keys are long, rotatable, high-entropy secrets, not user passwords, so
// the timing-oracle surface is negligible. Key and cookie values are never
// logged.
func (m *Manager) RequireAdmin() gin.HandlerFunc {
	return func(c *gin.Context) {
		authHeader := c.GetHeader("Authorization")
		key := strings.TrimPrefix(authHeader, "Bearer ")
		// TrimPrefix returns the input unchanged when the prefix is absent, so
		// key != authHeader means a "Bearer "-prefixed token was presented.
		if key != "" && key != authHeader {
			if name, ok := m.adminKeys[key]; ok {
				c.Set("admin_name", name)
				c.Next()
				return
			}
			// A presented but unknown bearer key fails here and never falls
			// through to the cookie path: mixing credentials is never valid.
			c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
			c.Abort()
			return
		}

		// m.store is nil in tests that exercise only the bearer path, which
		// means no session support.
		if m.store != nil {
			if email, ok := m.adminSessionEmail(c); ok {
				c.Set("admin_name", email)
				c.Next()
				return
			}
		}

		c.JSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
		c.Abort()
	}
}

// adminSessionEmail validates the request's admin session cookie against the
// full authentication predicate in RequireAdmin's doc and returns the admin
// user's email for audit attribution. Every failure — missing cookie, unknown
// or expired session, unverified TOTP, unenrolled or disabled user, a session
// older than the last password rotation, or a DB error — returns ok=false, so
// a lookup error never grants access.
func (m *Manager) adminSessionEmail(c *gin.Context) (string, bool) {
	token, err := c.Cookie(handlers.AdminSessionCookie)
	if err != nil || token == "" {
		return "", false
	}

	ctx := c.Request.Context()
	session, err := m.store.AdminSession().GetByTokenHash(ctx, adminauth.HashSessionToken(token))
	if err != nil {
		return "", false
	}
	if !session.TOTPVerified || !time.Now().Before(session.ExpiresAt) {
		return "", false
	}

	user, err := m.store.AdminUser().GetByID(ctx, session.AdminUserID)
	if err != nil {
		return "", false
	}
	if user.DisabledAt != nil || user.TOTPEnrolledAt == nil ||
		adminauth.SessionRevokedByRotation(session.CreatedAt, user.PasswordRotatedAt) {
		return "", false
	}

	return user.Email, true
}
