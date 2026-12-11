package handlers

import (
	"context"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// CodeKind says which kind of code a player signed up with
// (docs/DECISIONS.md, 2026-11-21). The shape alone decides it.
type CodeKind string

const (
	// CodeKindPremium is the referral code of a PRO player or an influencer.
	// It sets users.referrer_user_id, which earns a fee share.
	CodeKindPremium CodeKind = "premium"
	// CodeKindInvite is the free Reward Hub invite code. It sets
	// users.invited_by_user_id and never earns a fee share.
	CodeKindInvite CodeKind = "invite"
)

// checkReferrerCode runs the shape → lookup → self-referral → frozen chain for
// a signup code, shared by HandleRegister (a non-empty reason becomes a 400)
// and HandleVerifyReferralCode ({valid:false, reason}) so a code that verifies
// is guaranteed to register for the same caller.
//
// rawCode is the untrimmed user input; callerID is the Privy user performing the
// action (needed for the self-referral guard). Returns:
//   - (owner, kind,  "",     nil) when the code is valid and usable by callerID
//   - (zero,  "",    reason, nil) when the code is unusable; reason is exactly
//     one of the register error strings: invalid_referrer_code /
//     unknown_referrer_code / self_referral / referrer_code_frozen
//   - (zero,  "",    "",     err) only on an unexpected store failure (caller → 500)
//
// An invite code has no frozen state: it earns XP only.
func checkReferrerCode(ctx context.Context, s store.Store, rawCode string, callerID models.UserID) (models.User, CodeKind, string, error) {
	code := strings.ToUpper(strings.TrimSpace(rawCode))

	var owner models.User
	var err error
	kind := CodeKindPremium
	switch {
	case referral.IsValidCodeShape(code):
		owner, err = s.Referral().GetUserByCode(ctx, code)
	case referral.IsValidInviteCodeShape(code):
		kind = CodeKindInvite
		owner, err = s.XP().InviteCodeOwner(ctx, code)
	default:
		return models.User{}, "", "invalid_referrer_code", nil
	}
	if err != nil {
		if s.IsErrNotFound(err) {
			return models.User{}, "", "unknown_referrer_code", nil
		}
		return models.User{}, "", "", err
	}

	if owner.PrivyUserID == callerID {
		return models.User{}, "", "self_referral", nil
	}

	if kind == CodeKindPremium && !badges.UserReferralActive(owner) {
		return models.User{}, "", "referrer_code_frozen", nil
	}

	return owner, kind, "", nil
}

// HandleVerifyReferralCode implements GET /auth/referral/verify?code=XXXX.
// Public: a user handed a bad code must be able to find out before going
// through Privy login.
//
// With no caller identity the self-referral guard is a no-op, which is correct:
// an unregistered user owns no code.
//
// Responses:
//   - 200 {valid, reason, referrer_username} in the normal case
//   - 400 {"error":"code_required"} when the ?code query param is absent/blank
//   - 500 (via c.Error → ErrorsMiddleware) on an unexpected store failure
//
// On valid, reason is null, referrer_username carries the owner's handle and
// kind says premium or invite.
// On invalid, reason is the machine-readable cause and referrer_username is
// null.
func (app *App) HandleVerifyReferralCode(c *gin.Context) {
	var callerID models.UserID
	if v, ok := c.Get("user_id"); ok {
		callerID = models.UserID(v.(string))
	}

	code := c.Query("code")
	if strings.TrimSpace(code) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "code_required"})
		return
	}

	referrer, kind, reason, err := checkReferrerCode(c.Request.Context(), app.store, code, callerID)
	if err != nil {
		c.Error(err)
		return
	}
	if reason != "" {
		c.JSON(http.StatusOK, apimodels.VerifyReferralCodeResponse{
			Valid:  false,
			Reason: &reason,
		})
		return
	}

	username, kindText := referrer.Username, string(kind)
	c.JSON(http.StatusOK, apimodels.VerifyReferralCodeResponse{
		Valid:            true,
		ReferrerUsername: &username,
		Kind:             &kindText,
	})
}
