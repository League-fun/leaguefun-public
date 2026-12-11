package handlers

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// walletOwnershipChecker is the slice of *walletmembership.Checker the handlers
// depend on, so a test can inject a spy.
type walletOwnershipChecker interface {
	IsOwned(ctx context.Context, did models.UserID, address string) (bool, walletmembership.Source)
	ResolveSet(ctx context.Context, did models.UserID) ([]string, walletmembership.Source, error)
	Invalidate(did models.UserID)
}

// errWalletNotOwned is the one rejection code for every wallet-ownership
// refusal. It covers "not one of yours", "you have no wallets" and "we could
// not resolve your wallets" alike: distinguishing them would make the endpoint
// an enumeration oracle for other users' addresses. snake_case because the
// client branches on it.
const errWalletNotOwned = "wallet_not_owned"

// requireWalletOwnership returns true when the caller may bind address to a
// state-changing write. On false it has already written the 403; the caller
// must return.
//
// A nil App.WalletMembership refuses: a missing authorization control must not
// become a silent bypass.
func (app *App) requireWalletOwnership(c *gin.Context, did models.UserID, address string) bool {
	if app.WalletMembership == nil {
		slog.Error("requireWalletOwnership: App.WalletMembership is nil — refusing (wiring bug)", "user", did)
		c.JSON(http.StatusForbidden, gin.H{"error": errWalletNotOwned})
		return false
	}

	owned, src := app.WalletMembership.IsOwned(c.Request.Context(), did, address)
	if !owned {
		// The address the caller sent is loggable; the resolved wallet set is not
		// (enumeration).
		slog.Warn("wallet ownership refused", "user", did, "source", string(src), "requested_wallet", address)
		c.JSON(http.StatusForbidden, gin.H{"error": errWalletNotOwned})
		return false
	}
	return true
}
