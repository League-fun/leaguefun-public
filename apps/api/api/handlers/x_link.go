package handlers

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// HandleSyncXHandle implements POST /users/self/x/sync.
//
// Reconciles `users.x_handle` with the X (Twitter) account PRIVY reports for
// the caller. The request carries no body, and that is the entire point.
//
// The client may not supply the handle: with no unique index (deliberate, so a
// squatter cannot lock out the real owner), a body-supplied handle would let
// any caller be @satoshi on a public leaderboard. Privy only reports an account
// the user authenticated against, so reading it here makes the handle theirs
// by construction.
//
// Three Privy answers, three different writes — collapsing any two loses
// information the column is supposed to hold:
//
//   - a handle            → store it (normalized)
//   - ErrNoXAccount       → nothing linked; clear the column
//   - ("", nil)           → linked but no username. Privy types `username` as
//     `string | null`, so this is reachable. LEAVE THE COLUMN ALONE: wiping a
//     good handle because one snapshot omitted the name is a worse failure
//     than a stale one.
//
// Privy being unreachable or unconfigured is a 503, not a silent success: the
// caller asked us to reconcile and we could not, and answering 200 would let a
// client believe an unlink took effect.
func (app *App) HandleSyncXHandle(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	if app.PrivyWallet == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error": "X linking is unavailable in this deployment",
		})
		return
	}

	ctx := c.Request.Context()

	handle, err := app.PrivyWallet.GetXHandle(ctx, userID)
	switch {
	case errors.Is(err, privy.ErrNoXAccount):
		// Nothing linked. Clearing has to propagate, or the leaderboard goes
		// on naming a player by an account they disconnected.
		if err := app.store.User().SetXHandle(ctx, userID, nil); err != nil {
			c.Error(err)
			return
		}
	case err != nil:
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error": "Could not reach the identity provider",
		})
		return
	case handle == "":
		// Linked, unnamed. Deliberately no write.
	default:
		normalized := NormalizeXHandle(handle)
		if verr := ValidateXHandle(normalized); verr != nil {
			// Privy handed us something that is not a plausible handle. Do not
			// store it, and do not 500 — the caller did nothing wrong.
			c.JSON(http.StatusBadGateway, gin.H{
				"error": "The identity provider returned an unusable handle",
			})
			return
		}
		if err := app.store.User().SetXHandle(ctx, userID, &normalized); err != nil {
			c.Error(err)
			return
		}
	}

	user, err := app.store.User().GetByPrivyID(ctx, userID)
	if err != nil {
		c.Error(err)
		return
	}
	rank, err := app.store.User().GetGlobalRank(ctx, user.XP, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	totalVolume, err := app.store.User().TotalVolume(ctx, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, toSelfResponse(user, int(rank), totalVolume))
}
