package handlers

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

// HandleCompleteOnboarding implements POST /users/self/onboarding/complete.
//
// Marks the first-run onboarding carousel as seen (docs/DECISIONS.md #61 A1):
// once per account, on the
// first login. Finishing the last slide and skipping both call it; both mean
// "do not open this over my dashboard again".
//
// An action endpoint rather than a field on POST /users/self: the value is a
// timestamp, and the only honest source for it is the database's clock.
//
// Idempotent and write-once by SQL: MarkOnboardedIfNull matches only while the
// column is NULL, so a retry or replay affects 0 rows and returns 200.
//
// mw.Authenticated() guarantees the row exists, so there is no not-found
// branch.
//
// Responses:
//
//	200 — the updated UserResponse (the client re-reads `onboarded_at` from it)
//	500 — surfaced through c.Error, like every other store failure
func (app *App) HandleCompleteOnboarding(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	ctx := c.Request.Context()
	if err := app.store.User().MarkOnboardedIfNull(ctx, userID); err != nil {
		c.Error(err)
		return
	}

	// Re-read rather than trusting the write: the UPDATE deliberately affects
	// 0 rows when the account was already onboarded, so the stamp the client
	// must see is whatever is in the row now — not NOW().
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
