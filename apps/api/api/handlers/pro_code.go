package handlers

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/procode"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// PRO codes: single-use codes that grant the PRO badge for free
// (docs/DECISIONS.md, 2026-11-26). A redeemed code grants exactly what a
// purchase grants, so the badge write is scheduler/probought.go's awardPro
// decision.

// errProCodeAlreadyPro rolls the redeem back when the player's PRO is
// already permanent: the code would grant nothing, so it stays free.
var errProCodeAlreadyPro = errors.New("already_pro")

// maxProCodeLabel bounds a batch label. ProCodesPage.tsx in apps/admin
// checks the same bound.
const maxProCodeLabel = 80

type redeemProCodeResponse struct {
	Code         string            `json:"code"`
	ClaimedBadge *models.BadgeTier `json:"claimed_badge"`
	ReferralCode *string           `json:"referral_code"`
}

// HandleRedeemProCode implements POST /pro/redeem {code}.
//
// Errors:
//   - 400 invalid_code — the input cannot be a code.
//   - 404 code_not_found.
//   - 409 code_redeemed, code_revoked.
//   - 409 already_pro — the player's PRO is already permanent (bought, from a
//     code, or dev). The code stays free.
func (app *App) HandleRedeemProCode(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	var req struct {
		Code string `json:"code" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_code"})
		return
	}
	code, valid := procode.Normalize(req.Code)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_code"})
		return
	}
	ctx := c.Request.Context()
	var updated models.User
	err := app.store.WithTx(ctx, func(tx store.Store) error {
		codeStore, ok := tx.(store.ProCodeStore)
		if !ok {
			return fmt.Errorf("pro code store is unavailable")
		}
		if _, err := codeStore.ProCode().Redeem(ctx, code, userID, app.clock()); err != nil {
			return err
		}
		viaDev, viaPurchase := false, true
		decide := func(locked models.User) (store.ClaimDecision, error) {
			if locked.ClaimedBadge != nil && *locked.ClaimedBadge == models.BadgeTierPro && (locked.ProViaPurchase || locked.ProViaDev) {
				return store.ClaimDecision{ErrCode: errProCodeAlreadyPro.Error()}, nil
			}
			return store.ClaimDecision{
				Write: true, Tier: models.BadgeTierPro,
				ProViaDev: &viaDev, ProViaPurchase: &viaPurchase,
				KeepBadgeSince: true,
			}, nil
		}
		user, errCode, err := tx.User().ClaimBadgeAtomicWithReferralCode(ctx, userID, decide, app.clock())
		if err != nil {
			return err
		}
		if errCode != "" {
			return errProCodeAlreadyPro
		}
		updated = user
		return nil
	})
	if status, errCode := proCodeRefusal(err); status != 0 {
		c.JSON(status, gin.H{"error": errCode})
		return
	}
	if err != nil {
		c.Error(err)
		return
	}
	app.onPremiumGained(ctx, userID)
	slog.Info("pro code redeemed", "user", userID, "code", code)
	c.JSON(http.StatusOK, redeemProCodeResponse{
		Code: code, ClaimedBadge: updated.ClaimedBadge, ReferralCode: updated.ReferralCode,
	})
}

// proCodeRefusal maps a refusal to its HTTP answer. status 0 means err is not
// a refusal.
func proCodeRefusal(err error) (int, string) {
	switch {
	case errors.Is(err, store.ErrProCodeNotFound):
		return http.StatusNotFound, "code_not_found"
	case errors.Is(err, store.ErrProCodeRedeemed):
		return http.StatusConflict, "code_redeemed"
	case errors.Is(err, store.ErrProCodeRevoked):
		return http.StatusConflict, "code_revoked"
	case errors.Is(err, store.ErrProCodeUserRedeemed), errors.Is(err, errProCodeAlreadyPro):
		return http.StatusConflict, "already_pro"
	}
	return 0, ""
}

type adminProCode struct {
	Code             string               `json:"code"`
	BatchID          uuid.UUID            `json:"batch_id"`
	BatchLabel       string               `json:"batch_label"`
	Status           models.ProCodeStatus `json:"status"`
	CreatedBy        string               `json:"created_by"`
	CreatedAt        time.Time            `json:"created_at"`
	RedeemedBy       *models.UserID       `json:"redeemed_by"`
	RedeemedUsername *string              `json:"redeemed_username"`
	RedeemedAt       *time.Time           `json:"redeemed_at"`
	RevokedBy        *string              `json:"revoked_by"`
	RevokedAt        *time.Time           `json:"revoked_at"`
}

func toAdminProCode(c models.ProCode, username *string) adminProCode {
	return adminProCode{
		Code: c.Code, BatchID: c.BatchID, BatchLabel: c.BatchLabel, Status: c.Status(),
		CreatedBy: c.CreatedBy, CreatedAt: c.CreatedAt,
		RedeemedBy: c.RedeemedBy, RedeemedUsername: username, RedeemedAt: c.RedeemedAt,
		RevokedBy: c.RevokedBy, RevokedAt: c.RevokedAt,
	}
}

func (app *App) proCodes(c *gin.Context) (store.ProCodeRepo, bool) {
	codeStore, ok := app.store.(store.ProCodeStore)
	if !ok {
		c.Error(fmt.Errorf("pro code store is unavailable"))
		return nil, false
	}
	return codeStore.ProCode(), true
}

// HandleAdminCreateProCodes implements POST /admin/pro-codes {count, label}.
// It answers 201 with the new batch.
func (app *App) HandleAdminCreateProCodes(c *gin.Context) {
	var req struct {
		Count int    `json:"count"`
		Label string `json:"label"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	label := strings.TrimSpace(req.Label)
	if req.Count < 1 || req.Count > procode.MaxBatch {
		c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("count must be from 1 to %d", procode.MaxBatch)})
		return
	}
	if label == "" || utf8.RuneCountInString(label) > maxProCodeLabel {
		c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("label must be 1 to %d characters", maxProCodeLabel)})
		return
	}
	repo, ok := app.proCodes(c)
	if !ok {
		return
	}
	batchID := uuid.New()
	codes, err := repo.CreateBatch(c.Request.Context(), batchID, label, adminName(c), req.Count)
	if err != nil {
		c.Error(err)
		return
	}
	if !app.audit(c, "pro_codes_create", nil, fmt.Sprintf("batch=%s count=%d label=%q", batchID, len(codes), label)) {
		return
	}
	out := make([]adminProCode, len(codes))
	for i, code := range codes {
		out[i] = toAdminProCode(code, nil)
	}
	c.JSON(http.StatusCreated, gin.H{"batch_id": batchID, "label": label, "codes": out})
}

// adminProCodesResponse is GET /admin/pro-codes's body. Total counts every
// code that matches the filter, not the page, so the client can paginate.
type adminProCodesResponse struct {
	Total int            `json:"total"`
	Codes []adminProCode `json:"codes"`
}

// HandleAdminListProCodes implements
// GET /admin/pro-codes?status=&batch=&q=&limit=&offset=. status is free,
// redeemed, revoked, or empty for all. q matches part of a code or of the
// redeemer's username.
func (app *App) HandleAdminListProCodes(c *gin.Context) {
	limit, offset, ok := parseAdminPagination(c)
	if !ok {
		return
	}
	filter := store.ProCodeFilter{Query: c.Query("q"), Limit: limit, Offset: offset}
	switch s := models.ProCodeStatus(c.Query("status")); s {
	case "", models.ProCodeFree, models.ProCodeRedeemed, models.ProCodeRevoked:
		filter.Status = s
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "status must be free, redeemed or revoked"})
		return
	}
	if raw := c.Query("batch"); raw != "" {
		id, err := uuid.Parse(raw)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "batch is not a uuid"})
			return
		}
		filter.BatchID = &id
	}
	repo, ok := app.proCodes(c)
	if !ok {
		return
	}
	rows, total, err := repo.List(c.Request.Context(), filter)
	if err != nil {
		c.Error(err)
		return
	}
	out := adminProCodesResponse{Total: total, Codes: make([]adminProCode, len(rows))}
	for i, r := range rows {
		out.Codes[i] = toAdminProCode(r.ProCode, r.RedeemedUsername)
	}
	c.JSON(http.StatusOK, out)
}

// HandleAdminListProCodeBatches implements GET /admin/pro-codes/batches: every
// batch with its codes counted by state, newest first.
func (app *App) HandleAdminListProCodeBatches(c *gin.Context) {
	repo, ok := app.proCodes(c)
	if !ok {
		return
	}
	batches, err := repo.Batches(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}
	if batches == nil {
		batches = []store.ProCodeBatchSummary{}
	}
	c.JSON(http.StatusOK, batches)
}

// HandleAdminRevokeProCode implements POST /admin/pro-codes/:code/revoke. A
// redeemed code cannot be revoked (409 code_redeemed): revoking does not take
// the badge back.
func (app *App) HandleAdminRevokeProCode(c *gin.Context) {
	code, valid := procode.Normalize(c.Param("code"))
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_code"})
		return
	}
	repo, ok := app.proCodes(c)
	if !ok {
		return
	}
	row, err := repo.Revoke(c.Request.Context(), code, adminName(c), app.clock())
	if status, errCode := proCodeRefusal(err); status != 0 {
		c.JSON(status, gin.H{"error": errCode})
		return
	}
	if err != nil {
		c.Error(err)
		return
	}
	if !app.audit(c, "pro_code_revoke", nil, "code="+code) {
		return
	}
	c.JSON(http.StatusOK, toAdminProCode(row, nil))
}
