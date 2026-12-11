package middleware

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

type Manager struct {
	store             store.Store
	privyAppID        string
	privyVerifKey     string
	privyTestVerifKey string
	// adminKeys maps an admin API key to that admin's display name and backs
	// RequireAdmin. It is independent of Privy and the users table. An empty map
	// disables the admin surface, so every /admin request 401s.
	adminKeys map[string]string
	// walletResolve is the shared wallet-resolution policy engine, used by
	// authParam(true) to fire a cooldown-gated detached re-resolution after
	// loading the user row. It may be nil when privyWallet is unconfigured;
	// every Core method is nil-receiver-safe.
	walletResolve *walletresolve.Core
}

func New(store store.Store, privy config.Privy, adminKeys map[string]string, walletResolve *walletresolve.Core) *Manager {
	return &Manager{
		store:             store,
		privyAppID:        privy.AppID,
		privyVerifKey:     privy.VerificationKey,
		privyTestVerifKey: privy.TestVerificationKey,
		adminKeys:         adminKeys,
		walletResolve:     walletResolve,
	}
}

// Authenticated requires a verified token AND an existing user row. It
// guarantees downstream handlers a user_id and a user in the context.
func (m *Manager) Authenticated() gin.HandlerFunc {
	return m.authParam(true)
}

// AuthenticatedRegistration verifies the Privy token the same way Authenticated
// does but does not require a user row, because the caller has not registered
// yet. It guarantees downstream handlers a user_id.
func (m *Manager) AuthenticatedRegistration() gin.HandlerFunc {
	return m.authParam(false)
}

// Optional attempts auth and proceeds either way. It sets user_id only when
// auth succeeds, so a handler must treat it as absent.
func (m *Manager) Optional() gin.HandlerFunc {
	return func(c *gin.Context) {
		userID, err := m.verifyToken(c)
		if err == nil {
			c.Set("user_id", userID)
		}

		c.Next()
	}
}

func (m *Manager) authParam(requireUserExists bool) gin.HandlerFunc {
	return func(c *gin.Context) {
		userID, err := m.verifyToken(c)
		if err != nil {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Invalid token"})
			c.Abort()
			return
		}

		c.Set("user_id", userID)

		if requireUserExists {
			user, err := m.store.User().GetByPrivyID(c.Request.Context(), models.UserID(userID))
			if err != nil {
				c.JSON(http.StatusUnauthorized, gin.H{"error": "User not found"})
				c.Abort()
				return
			}

			c.Set("user", user)

			// Lazy wallet re-resolution. GetByPrivyID above is a full-row Find with
			// no Select, so the NULL check and the cooldown check cost no extra
			// query. Narrowing GetByPrivyID with a Select must keep the three
			// wallet_resolution_* columns, or that stops holding.
			//
			// It is fire-and-forget: it must never delay the request, change the
			// response, or turn a Privy failure into a user-facing error. A 10s
			// third-party call in front of every authenticated request would make
			// a Privy slowdown read as a total API outage.
			//
			// The cooldown reads persisted per-user state rather than an in-memory
			// cache. Without a gate, a user with no embedded wallet would generate
			// one Privy call per authenticated request forever and get the app
			// rate-limited. Persisting it survives restarts and stays correct
			// across more than one API replica.
			if user.WalletAddress == nil && m.walletResolve != nil &&
				walletresolve.IsDue(user.WalletResolutionAttempts, user.WalletResolutionLastAttemptAt, time.Now()) {
				m.walletResolve.ResolveDetached(user.PrivyUserID)
			}
		}

		c.Next()
	}
}

// verifyToken extracts the bearer token and returns the verified Privy DID.
func (m *Manager) verifyToken(c *gin.Context) (string, error) {
	accessToken := strings.TrimPrefix(c.GetHeader("Authorization"), "Bearer ")

	if accessToken == "" || accessToken == c.GetHeader("Authorization") {
		return "", fmt.Errorf("no token provided")
	}

	return handlers.VerifyPrivyAccessToken(accessToken, m.privyAppID, m.privyVerifKey, m.privyTestVerifKey)
}
