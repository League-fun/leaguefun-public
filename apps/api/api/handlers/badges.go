package handlers

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// decideClaim is the pure decision logic for a badge claim, kept free of the
// store so the rules are unit-testable without a fake.
//
// Returns (write, errCode):
//   - write=true means: persist target as the new claimed_badge.
//   - write=false + errCode!="" means: domain error (HandleClaimBadge
//     translates to 400 with errCode as the JSON body).
//   - write=false + errCode=="" means: no-op (idempotent same-tier claim).
func decideClaim(current *models.BadgeTier, target models.BadgeTier, streak int, source badges.ClaimSource) (bool, string) {
	// Claiming the already-claimed tier is a no-op: claimed_at must not refresh,
	// or users could extend the multiplier window.
	if current != nil && *current == target {
		return false, ""
	}
	// No-downgrade applies to both sources. Strictly `<`: the same-rank case is
	// the guard above, and the two checks are one invariant — `<=` here without
	// that guard would let a same-rank claim refresh claimed_at.
	if current != nil && badges.RankOf(target) < badges.RankOf(*current) {
		return false, "downgrade_not_allowed"
	}
	// Only an earned claim needs the streak; a purchase bypasses the threshold
	// but not no-downgrade.
	if source == badges.ClaimSourceEarned {
		if streak < badges.ThresholdFor(target) {
			return false, "tier_not_earned"
		}
	}
	return true, ""
}

// claimBadge is the shared claim path. HandleClaimBadge passes
// ClaimSourceEarned; ClaimSourcePurchased is for the paid-pro path.
//
// Returns (updatedUser, errCode, transportErr):
//   - on domain error: (zero User, errCode, nil)        — handler returns 400 errCode
//   - on transport error: (zero User, "", err)          — handler calls c.Error(err)
//   - on idempotent no-op: (existingUser, "", nil)      — handler returns 200 with existing claim
//   - on success: (updatedUser, "", nil)
//
// The decision runs inside the repo's SELECT FOR UPDATE via the ClaimDecider
// callback, so two concurrent claims serialize on the lock instead of racing
// through a read-then-decide window. The streak is walked under the lock with
// the clock read there: a streak expires with the clock, and a streak decided
// before a demotion cleared the badge would restore it. Its inputs are read
// before the lock, because they only grow, so the lock holds no extra queries.
func (app *App) claimBadge(ctx context.Context, userID models.UserID, target models.BadgeTier, source badges.ClaimSource) (models.User, string, error) {
	streak := 0
	var inputs badges.StreakInputs
	if source == badges.ClaimSourceEarned {
		var err error
		if inputs, err = badges.LoadStreakInputs(ctx, app.store, userID); err != nil {
			return models.User{}, "", err
		}
	}

	// The decider sees the locked row, and the repo returns that row verbatim, so
	// even the no-op branch answers from post-lock state.
	//
	// An earned claim clears pro_via_dev and pro_via_purchase: only dev-granted
	// or bought pro is exempt from the scheduler's wave-close demotion, and a
	// badge claimed here was earned. The repo reads these only when Write=true.
	earnedProViaDev := false
	earnedProViaPurchase := false
	decide := func(locked models.User) (store.ClaimDecision, error) {
		if source == badges.ClaimSourceEarned {
			streak = inputs.Walk(app.clock())
		}
		write, errCode := decideClaim(locked.ClaimedBadge, target, streak, source)
		return store.ClaimDecision{
			Write:          write,
			Tier:           target,
			ErrCode:        errCode,
			ProViaDev:      &earnedProViaDev,
			ProViaPurchase: &earnedProViaPurchase,
		}, nil
	}
	// Only Pro earns a referral code, so only a Pro target takes the combined
	// method that writes badge and code in one transaction.
	var (
		updated models.User
		errCode string
		err     error
	)
	if target == models.BadgeTierPro {
		updated, errCode, err = app.store.User().ClaimBadgeAtomicWithReferralCode(ctx, userID, decide, time.Now())
	} else {
		updated, errCode, err = app.store.User().ClaimBadgeAtomic(ctx, userID, decide, time.Now())
	}
	if err != nil {
		return models.User{}, "", err
	}
	if errCode != "" {
		return models.User{}, errCode, nil
	}

	// Hook for every Pro-tier landing; see handlers/referral.go.
	if target == models.BadgeTierPro {
		app.onPremiumGained(ctx, userID)
	}

	slog.Info("badge claimed", "user", userID, "tier", target, "source", source, "streak", streak)

	return updated, "", nil
}

// HandleGetSelfStreak implements GET /users/self/streak (D-21).
//
// Re-fetches the user row even though mw.Authenticated() already loaded one,
// so the response carries current claimed_badge / claimed_at rather than the
// middleware's snapshot.
func (app *App) HandleGetSelfStreak(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	ctx := c.Request.Context()

	// Lazy demotion and promotion back-fill: this handler fires on every profile
	// open, so it is where a `badges_lost` notification surfaces. Idempotent on
	// users.last_notified_streak; a notification miss must not break /streak.
	if err := notifications.MaybeEmitBadgeTransitions(ctx, app.store, app.Pusher, userID, time.Now()); err != nil {
		slog.Warn("HandleGetSelfStreak: badge transitions failed", "user", userID, "err", err)
	}

	streak, err := badges.ComputeStreak(ctx, app.store, userID, time.Now())
	if err != nil {
		c.Error(err)
		return
	}
	user, err := app.store.User().GetByPrivyID(ctx, userID)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "User not found"})
			return
		}
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.StreakResponse{
		CurrentStreak: streak,
		EarnedBadges:  badges.EarnedTiers(streak),
		ClaimedBadge:  user.ClaimedBadge,
		ClaimedAt:     user.ClaimedAt,
	})
}

// HandleClaimBadge implements POST /users/self/badge/claim (D-22).
func (app *App) HandleClaimBadge(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var req apimodels.ClaimBadgeRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	ctx := c.Request.Context()
	updated, errCode, err := app.claimBadge(ctx, userID, req.Tier, badges.ClaimSourceEarned)
	if err != nil {
		c.Error(err)
		return
	}
	if errCode != "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": errCode})
		return
	}

	// A streak that grew between the claim write and this read is still a valid
	// post-claim state, since joins are monotonic.
	streak, err := badges.ComputeStreak(ctx, app.store, userID, time.Now())
	if err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.StreakResponse{
		CurrentStreak: streak,
		EarnedBadges:  badges.EarnedTiers(streak),
		ClaimedBadge:  updated.ClaimedBadge,
		ClaimedAt:     updated.ClaimedAt,
	})
}

// HandleDevBecomePro implements POST /dev/user/become_pro.
//
// DEV-ONLY: bypasses no-downgrade and earned-tier rules. The route is
// registered only when cfg.DevAPI is true (api/main.go).
//
// Writes through the badge-scoped ClaimBadgeAtomic, not UserRepo.Update, so
// the dev path cannot touch username, pfp_index, or any column added later.
func (app *App) HandleDevBecomePro(c *gin.Context) {
	user := c.MustGet("user").(models.User)

	// pro_via_dev exempts this user from the scheduler's wave-close demotion, so
	// a frontend pro fixture stays stable.
	devProViaDev := true
	devProViaPurchase := false
	devDecide := func(_ models.User) (store.ClaimDecision, error) {
		return store.ClaimDecision{
			Write:          true,
			Tier:           models.BadgeTierPro,
			ProViaDev:      &devProViaDev,
			ProViaPurchase: &devProViaPurchase,
		}, nil
	}
	// The combined method also issues the referral_code; integration fixtures
	// rely on it.
	if _, _, err := app.store.User().ClaimBadgeAtomicWithReferralCode(c.Request.Context(), user.PrivyUserID, devDecide, time.Now()); err != nil {
		c.Error(err)
		return
	}
	// Same hook as the production path.
	app.onPremiumGained(c.Request.Context(), user.PrivyUserID)
	c.JSON(http.StatusOK, gin.H{})
}

// HandleDevRemovePro implements POST /dev/user/remove_pro.
//
// DEV-ONLY: clears claimed_badge and claimed_at. Bypasses no-downgrade and
// earned-tier rules.
//
// ClearClaimedBadge is badge-scoped, so the dev path cannot touch the rest of
// the users row.
func (app *App) HandleDevRemovePro(c *gin.Context) {
	user := c.MustGet("user").(models.User)

	if _, err := app.store.User().ClearClaimedBadge(c.Request.Context(), user.PrivyUserID); err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{})
}
