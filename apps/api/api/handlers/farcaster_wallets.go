package handlers

import (
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// FarcasterWalletsResponse is the body of GET /users/self/farcaster-wallets.
type FarcasterWalletsResponse struct {
	// Addresses holds the caller's Farcaster client wallet, lowercase. Empty
	// when no Farcaster account is linked or the lookup is not configured.
	Addresses []string `json:"addresses"`
}

// HandleGetSelfFarcasterWallets names the caller's Farcaster client wallet.
// The web needs it to tell a prize only the mini app can claim from a locked
// browser wallet: Privy links both with client type "unknown"
// (docs/DECISIONS.md, 2026-10-13).
func (app *App) HandleGetSelfFarcasterWallets(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	out := FarcasterWalletsResponse{Addresses: []string{}}
	if app.FarcasterWallets == nil {
		c.JSON(http.StatusOK, out)
		return
	}
	addrs, err := app.FarcasterWallets.ClientWallets(c.Request.Context(), userID)
	if err != nil {
		slog.Warn("HandleGetSelfFarcasterWallets: lookup failed", "user", userID)
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Farcaster lookup unavailable"})
		return
	}
	for _, addr := range addrs {
		if normalized := wallet.Normalize(addr); normalized != "" {
			out.Addresses = append(out.Addresses, normalized)
		}
	}
	c.JSON(http.StatusOK, out)
}
