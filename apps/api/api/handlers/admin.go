package handlers

import (
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// HandleListReferralAdmin implements GET /admin/referrals. The /admin group
// gate (mw.RequireAdmin) is the access control, so no per-handler check exists.
//
// Returns one row per user, not only referrers, so an operator can promote
// anyone via POST /admin/users/influencer. A user with no code has
// referral_code "" and zeroed referral stats. The store orders by
// fees_generated DESC then username ASC. Always 200 with a JSON array, `[]`
// when empty, never null. DB errors reach ErrorsMiddleware via c.Error → 500.
//
// Optional time-range filter:
//   - `since=<RFC3339>` — inclusive lower bound (created_at >= since).
//   - `last=<N><unit>` — relative to now; unit is h|d|w|mo|y (months are "mo",
//     never "m" — see resolveReferralWindow).
//   - Both supplied → since wins. Neither supplied → all-time.
//   - Malformed since/last → 400 {"error": "..."}, never a silent all-time
//     fallback.
//
// Windowing (see store.ReferrerStats for the full table): fees_generated,
// fees_assigned, fees_claimed and referees_count scope to the window.
// fees_pending never windows — it is a live balance, not a flow.
// current_split_bps and referrals_to_next_split always derive from the
// all-time referee count; see buildReferralAdminRows.
func (app *App) HandleListReferralAdmin(c *gin.Context) {
	since, err := resolveReferralWindow(c.Query("since"), c.Query("last"), time.Now())
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	rows, err := app.store.Referral().ListReferrerStats(c.Request.Context(), since)
	if err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, buildReferralAdminRows(rows, app.TokenDecimals))
}

// HandleReferralSummary implements GET /admin/referrals/summary: platform-wide
// referral totals. Both amounts are payment-token atomic strings with a
// *_decimal companion. Accepts the same `since`/`last` params as
// HandleListReferralAdmin. Always 200; DB errors → 500 via c.Error.
func (app *App) HandleReferralSummary(c *gin.Context) {
	since, err := resolveReferralWindow(c.Query("since"), c.Query("last"), time.Now())
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	totals, err := app.store.Referral().ReferralTotals(c.Request.Context(), since)
	if err != nil {
		c.Error(err)
		return
	}

	genStr := strconv.FormatInt(totals.TotalFeesGenerated, 10)
	paidStr := strconv.FormatInt(totals.TotalPaidOutInSplits, 10)

	c.JSON(http.StatusOK, apimodels.ReferralAdminSummary{
		MissingFeeCount:             totals.MissingFeeCount,
		TotalFeesGenerated:          genStr,
		TotalFeesGeneratedDecimal:   formatAtomicAsDecimal(genStr, app.TokenDecimals),
		TotalPaidOutInSplits:        paidStr,
		TotalPaidOutInSplitsDecimal: formatAtomicAsDecimal(paidStr, app.TokenDecimals),
	})
}

// HandleSetInfluencer implements POST /admin/users/influencer. The target is
// the privy id from the referrer row: a username is mutable and not unique, so
// it could resolve to another account.
//
// Body: {"user_id": "<privy id>", "is_influencer": true|false}. IsInfluencer is
// *bool + binding:"required" so absent is distinguishable from false.
//
// The admin_audit_log row is written after the flag flip and attributes the
// action to the admin identity RequireAdmin resolved. An audit insert failure
// surfaces as 500: an unlogged privileged mutation is worse than an error.
func (app *App) HandleSetInfluencer(c *gin.Context) {
	var req struct {
		UserID       models.UserID `json:"user_id"       binding:"required"`
		IsInfluencer *bool         `json:"is_influencer" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	ctx := c.Request.Context()

	user, err := app.store.User().GetByPrivyID(ctx, req.UserID)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "user_not_found"})
			return
		}
		c.Error(err)
		return
	}

	if err := app.store.Referral().SetInfluencerFlag(ctx, user.PrivyUserID, *req.IsInfluencer); err != nil {
		c.Error(err)
		return
	}

	// SetInfluencerFlag lazily mints a referral_code when promoting, so read back
	// to carry the possibly new code.
	updated, err := app.store.User().GetByPrivyID(ctx, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}

	// RequireAdmin always sets admin_name, so MustGet cannot panic here.
	adminName := c.MustGet("admin_name").(string)
	detail := fmt.Sprintf("is_influencer=%v", *req.IsInfluencer)
	targetID := updated.PrivyUserID
	targetUsername := updated.Username
	if err := app.store.AdminAudit().Insert(ctx, models.AdminAuditLog{
		AdminName:      adminName,
		Action:         "set_influencer",
		TargetUserID:   &targetID,
		TargetUsername: &targetUsername,
		Detail:         &detail,
	}); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.SetInfluencerResponse{
		UserID:       updated.PrivyUserID,
		Username:     updated.Username,
		IsInfluencer: updated.IsInfluencerReferrer,
		ReferralCode: updated.ReferralCode,
	})
}

// HandleSetNote implements POST /admin/users/note: write or clear the internal
// admin note on a user identified by privy id, for the reason HandleSetInfluencer
// gives.
//
// Body: {"user_id": "<privy id>", "note": "<text>"}. "" clears the note; the column
// is NOT NULL, so a note is never null. An omitted or null JSON note decodes to
// "" and clears, which is why note carries no binding:"required".
//
// The admin_audit_log row is written after the mutation; an insert failure
// surfaces as 500 rather than reporting success for an unlogged privileged
// mutation. The note content stays out of the audit detail because it can be
// sensitive — only set-versus-cleared and length are recorded.
func (app *App) HandleSetNote(c *gin.Context) {
	var req struct {
		UserID models.UserID `json:"user_id" binding:"required"`
		Note   string        `json:"note"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	ctx := c.Request.Context()

	user, err := app.store.User().GetByPrivyID(ctx, req.UserID)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "user_not_found"})
			return
		}
		c.Error(err)
		return
	}

	updated, err := app.store.User().SetNote(ctx, user.PrivyUserID, req.Note)
	if err != nil {
		c.Error(err)
		return
	}

	// RequireAdmin always sets admin_name, so MustGet cannot panic here.
	adminName := c.MustGet("admin_name").(string)
	var detail string
	if req.Note == "" {
		detail = "note_cleared"
	} else {
		detail = fmt.Sprintf("note_set len=%d", len(req.Note))
	}
	targetID := updated.PrivyUserID
	targetUsername := updated.Username
	if err := app.store.AdminAudit().Insert(ctx, models.AdminAuditLog{
		AdminName:      adminName,
		Action:         "set_note",
		TargetUserID:   &targetID,
		TargetUsername: &targetUsername,
		Detail:         &detail,
	}); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.SetNoteResponse{
		UserID:   updated.PrivyUserID,
		Username: updated.Username,
		Note:     updated.Note,
	})
}
