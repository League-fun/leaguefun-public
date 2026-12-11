package handlers

import (
	"context"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
)

// onPremiumGained is the single hook every "Pro tier just landed" trigger
// routes through. A no-op: ClaimBadgeAtomicWithReferralCode already writes
// claimed_badge and referral_code in one transaction. It exists so that any
// behaviour added later (a welcome notification, an audit row) reaches every
// trigger at once.
func (app *App) onPremiumGained(ctx context.Context, userID models.UserID) {
	_ = ctx
	_ = userID
}

// HandleDevSetInfluencer implements POST /dev/referrals/influencer.
//
// Registered only when cfg.DevAPI is true, for the integration tests. In
// production this operation is the SSH-only CLI at cmd/influencer; no HTTP
// route ships.
//
// Request body: {"user_id": "<privy_id>", "is_influencer": true|false}.
// IsInfluencer is *bool + binding:"required" so absent and false are
// distinguishable.
func (app *App) HandleDevSetInfluencer(c *gin.Context) {
	var req struct {
		UserID       models.UserID `json:"user_id"       binding:"required"`
		IsInfluencer *bool         `json:"is_influencer" binding:"required"`
	}
	// ShouldBindJSON, not BindJSON: see HandleRegister.
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := app.store.Referral().SetInfluencerFlag(c.Request.Context(), req.UserID, *req.IsInfluencer); err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{})
}

// HandleGetReferralStatus returns the caller's referral state. Always 200;
// there is no 404 path.
//
// Response shape:
//
//	referral_code           string | null
//	is_influencer           bool
//	referees_count          int
//	pending_amount          string  (BIGINT atomic units)
//	pending_amount_decimal  string  (formatAtomicAsDecimal)
//	claimed_amount          string  (BIGINT atomic units)
//	claimed_amount_decimal  string  (formatAtomicAsDecimal)
//	current_split_bps       int     (live via referral.SplitBps; 0 if neither Pro nor influencer)
//	last_claim_tx_hash      string | null
//	last_claim_at           timestamp | null
func (app *App) HandleGetReferralStatus(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	userID := models.UserID(user.PrivyUserID)

	refereesCount, err := app.store.Referral().CountReferees(c.Request.Context(), userID)
	if err != nil {
		c.Error(err)
		return
	}

	splitBps := referral.SplitBps(
		badges.UserIsPro(user),
		user.IsInfluencerReferrer,
		refereesCount,
	)

	pendingStr := strconv.FormatInt(user.ReferralEarningsPending, 10)
	claimedStr := strconv.FormatInt(user.ReferralEarningsClaimed, 10)

	c.JSON(http.StatusOK, gin.H{
		"referral_code":          user.ReferralCode,
		"is_influencer":          user.IsInfluencerReferrer,
		"referees_count":         refereesCount,
		"pending_amount":         pendingStr,
		"pending_amount_decimal": formatAtomicAsDecimal(pendingStr, app.TokenDecimals),
		"claimed_amount":         claimedStr,
		"claimed_amount_decimal": formatAtomicAsDecimal(claimedStr, app.TokenDecimals),
		"current_split_bps":      int(splitBps),
		"last_claim_tx_hash":     user.LastClaimTxHash,
		"last_claim_at":          user.LastClaimAt,
		"chains":                 app.solanaReferralChains(c.Request.Context(), userID),
	})
}

// HandleListReferees implements GET /referrals/me/referees: the users who
// signed up with the caller's code, most recent first. Always 200 with an
// array, [] when empty.
//
// Each entry carries public profile fields plus XP, leagues played and volume.
// Referral earnings stay out.
func (app *App) HandleListReferees(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	referees, err := app.store.Referral().ListReferees(c.Request.Context(), userID)
	if err != nil {
		c.Error(err)
		return
	}

	ids := make([]models.UserID, 0, len(referees))
	for _, u := range referees {
		ids = append(ids, u.PrivyUserID)
	}
	volumes, err := app.store.User().TotalVolumeBatch(c.Request.Context(), ids)
	if err != nil {
		c.Error(err)
		return
	}

	// Non-nil so a zero-referee caller serializes as [], never null.
	out := make([]apimodels.RefereeResponse, 0, len(referees))
	for _, u := range referees {
		out = append(out, apimodels.RefereeResponse{
			PrivyUserID:      u.PrivyUserID,
			Username:         u.Username,
			PfpIndex:         u.PfpIndex,
			CreatedAt:        u.CreatedAt,
			XP:               u.XP,
			LeaguesPlayed:    u.LeaguesWon + u.LeaguesLost,
			TotalVolumeCents: volumes[u.PrivyUserID],
		})
	}

	c.JSON(http.StatusOK, out)
}
