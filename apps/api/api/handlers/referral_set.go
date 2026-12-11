package handlers

import (
	"errors"
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// HandleSetReferrer implements POST /users/self/referrer: a player who signed
// up without a referral code adds one later (docs/DECISIONS.md, 2026-10-06).
//
// Attribution is forward-only. The voucher records the referral share at join
// time, so leagues joined before this call pay the new referrer nothing.
//
// Responses:
//   - 200 {referrer_username}
//   - 400 {"error": reason} for a code checkReferrerCode refuses, the same
//     reasons POST /auth/register uses
//   - 404 {"error":"user_not_found"} when the caller has no account
//   - 409 {"error":"referrer_already_set"}
//   - 409 {"error":"invited_player"} when the player signed up with an
//     invite code
//   - 400 {"error":"invite_code_signup_only"} when the code is an invite
//     code, which binds only at signup
func (app *App) HandleSetReferrer(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var request struct {
		Code string `json:"code" binding:"required"`
	}
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	ctx := c.Request.Context()
	self, err := app.store.User().GetByPrivyID(ctx, userID)
	if app.store.IsErrNotFound(err) {
		c.JSON(http.StatusNotFound, gin.H{"error": "user_not_found"})
		return
	} else if err != nil {
		c.Error(err)
		return
	}
	if self.ReferrerUserID != nil {
		c.JSON(http.StatusConflict, gin.H{"error": "referrer_already_set"})
		return
	}
	// A player signs up with one code. An invited player adds no premium code
	// later (docs/DECISIONS.md, 2026-11-21).
	if self.InvitedByUserID != nil {
		c.JSON(http.StatusConflict, gin.H{"error": "invited_player"})
		return
	}

	referrer, kind, reason, err := checkReferrerCode(ctx, app.store, request.Code, userID)
	if err != nil {
		c.Error(err)
		return
	}
	if reason == "" && kind != CodeKindPremium {
		// An invite code is a signup code only. The player typed a real code,
		// so the answer says which kind it is rather than calling it malformed.
		reason = "invite_code_signup_only"
	}
	if reason != "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": reason})
		return
	}

	err = app.store.Referral().SetReferrer(ctx, userID, referrer.PrivyUserID)
	var pgErr *pgconn.PgError
	switch {
	case errors.Is(err, store.ErrReferrerAlreadySet):
		c.JSON(http.StatusConflict, gin.H{"error": "referrer_already_set"})
		return
	case errors.Is(err, store.ErrSelfReferral):
		c.JSON(http.StatusBadRequest, gin.H{"error": "self_referral"})
		return
	case errors.As(err, &pgErr) && pgErr.Code == pgerrcode.ForeignKeyViolation:
		// The referrer row vanished after the lookup.
		c.JSON(http.StatusBadRequest, gin.H{"error": "unknown_referrer_code"})
		return
	case err != nil:
		c.Error(err)
		return
	}

	if err := notifications.EmitReferralSignup(ctx, app.store, app.Pusher, referrer.PrivyUserID, notifications.ReferralSignupPayload{
		RefereeUserID:    self.PrivyUserID,
		RefereeUsername:  self.Username,
		AmountEarnedUSDT: "0",
	}); err != nil {
		// The referrer is already recorded; c.Error here would make
		// ErrorsMiddleware write a second body.
		slog.Warn("HandleSetReferrer: emit referral_signup failed", "referrer", referrer.PrivyUserID, "referee", self.PrivyUserID, "err", err)
	}

	c.JSON(http.StatusOK, gin.H{"referrer_username": referrer.Username})
}
