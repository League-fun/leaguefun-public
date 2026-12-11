package handlers

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

func (app *App) HandleRegister(c *gin.Context) {
	userId, ok := authUserID(c)
	if !ok {
		return
	}

	// *int, not int: with `binding:"required"` gin treats a non-pointer 0 as
	// missing, which would reject "user picks avatar #0". The pointer forces the
	// key to be present while allowing 0.
	var request struct {
		Username     string  `json:"username"      binding:"required"`
		PfpIndex     *int    `json:"pfp_index"     binding:"required"`
		ReferrerCode *string `json:"referrer_code"` // optional; pointer so "absent" and "" are distinguishable (D-10)
	}

	// ShouldBindJSON, not BindJSON: BindJSON appends to c.Errors, and
	// ErrorsMiddleware then writes a second JSON body after this handler's own,
	// which no client can parse.
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if err := ValidatePfpIndex(*request.PfpIndex); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// The web app re-sends registration on every page load, so an existing
	// account answers 409.
	if _, err := app.store.User().GetByPrivyID(c.Request.Context(), userId); err == nil {
		c.JSON(http.StatusConflict, gin.H{"error": "User already exists"})
		return
	} else if !app.store.IsErrNotFound(err) {
		c.Error(err)
		return
	}

	// The shape → lookup → self-referral → frozen chain lives in checkReferrerCode,
	// shared with GET /auth/referral/verify so the two paths cannot diverge. This
	// gates signup only; SplitBps attribution (scheduler/sync.go) is separate.
	// A player signs up with one code. A premium code sets referrer_user_id; an
	// invite code sets invited_by_user_id only, so it never earns a fee share
	// (docs/DECISIONS.md, 2026-11-21).
	var referrerID *models.UserID
	var inviter *models.User
	if request.ReferrerCode != nil && strings.TrimSpace(*request.ReferrerCode) != "" {
		owner, kind, reason, err := checkReferrerCode(c.Request.Context(), app.store, *request.ReferrerCode, userId)
		if err != nil {
			c.Error(err)
			return
		}
		if reason != "" {
			c.JSON(http.StatusBadRequest, gin.H{"error": reason})
			return
		}
		if kind == CodeKindInvite {
			inviter = &owner
		} else {
			referrerID = &owner.PrivyUserID
		}
	}

	var user models.User
	var err error
	if inviter != nil {
		user, err = app.store.User().CreateInvited(c.Request.Context(), userId, request.Username, inviter.PrivyUserID)
	} else {
		user, err = app.store.User().Create(c.Request.Context(), userId, request.Username, referrerID)
	}

	// The backstop for two registrations that race past the lookup above.
	if errors.Is(err, store.ErrUserAlreadyRegistered) {
		c.JSON(http.StatusConflict, gin.H{"error": "User already exists"})
		return
	} else if errors.Is(err, store.ErrSelfReferral) {
		// checkReferrerCode already rejects self-referral; this maps the DB CHECK
		// (users_no_self_referral) backstop to the same 400 instead of a 500.
		c.JSON(http.StatusBadRequest, gin.H{"error": "self_referral"})
		return
	} else if err != nil {
		// An FK violation means the referrer row vanished between the pre-check and
		// this INSERT. Same 400 as a lookup miss: the referee did nothing wrong.
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == pgerrcode.ForeignKeyViolation {
			c.JSON(http.StatusBadRequest, gin.H{"error": "unknown_referrer_code"})
			return
		}
		c.Error(err)
		return
	}

	// Create then UpdateProfile keeps UserRepo.Create's signature stable for its
	// other callers; the updated_at bump on a fresh row is harmless.
	updated, err := app.store.User().UpdateProfile(c.Request.Context(), user.PrivyUserID, map[string]any{
		"pfp_index": *request.PfpIndex,
	})
	if err != nil {
		c.Error(err)
		return
	}

	// Resolve the wallet at signup so a user who never joins a league still has a
	// resolvable referrer wallet. Fill-only (SetWalletAddressIfNull): an
	// unconditional overwrite is how a claimable prize gets stranded. Best-effort:
	// a Privy failure must never change the registration status. The bucket only
	// decides whether to schedule the retry below.
	inlineBucket := walletresolve.BucketUnconfigured
	if app.WalletResolve != nil {
		inlineBucket, _ = app.WalletResolve.ResolveNow(c.Request.Context(), updated.PrivyUserID)
	}

	// Amount earned is "0" at signup: the referee has not played yet.
	if referrerID != nil {
		if err := notifications.EmitReferralSignup(c.Request.Context(), app.store, app.Pusher, *referrerID, notifications.ReferralSignupPayload{
			RefereeUserID:    updated.PrivyUserID,
			RefereeUsername:  updated.Username,
			AmountEarnedUSDT: "0",
		}); err != nil {
			// Registration already succeeded; c.Error here would make ErrorsMiddleware
			// write a second body.
			slog.Warn("HandleRegister: emit referral_signup failed", "referrer", *referrerID, "referee", updated.PrivyUserID, "err", err)
		}
	}

	// A fresh user has no league_participants rows, so total_volume is 0 without
	// a query. Every user has a numeric global_rank; zero XP sorts to the bottom.
	rank, err := app.store.User().GetGlobalRank(c.Request.Context(), updated.XP, updated.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusCreated, toSelfResponse(updated, int(rank), 0))

	// Privy provisions the embedded wallet asynchronously (0-3s), so it often does not
	// exist yet when signup completes. The retry runs detached: c.Request.Context() is
	// cancelled the moment Gin flushes this response, and ResolveDetachedWithRetries
	// takes no context so that mistake is unrepresentable. A plain statement after
	// c.JSON, not a defer, so its timing relative to Gin's cancellation is
	// unambiguous.
	if inlineBucket != walletresolve.BucketResolved && app.WalletResolve != nil {
		app.WalletResolve.ResolveDetachedWithRetries(updated.PrivyUserID, walletresolve.RegistrationRetrySchedule)
	}
}
