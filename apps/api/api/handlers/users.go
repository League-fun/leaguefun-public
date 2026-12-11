package handlers

import (
	"bytes"
	"encoding/json"
	"net/http"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// toUserResponse maps models.User to the wire DTO, shared by HandleGetUser and
// HandleUpdateSelf so the two shapes cannot differ.
//
// globalRank is passed in because deriving it takes a COUNT query. Every user
// has one; callers must always pass it.
//
// win_rate is null when leagues_won + leagues_lost == 0, otherwise full
// precision; the frontend rounds for display.
func toUserResponse(u models.User, globalRank int, totalVolume uint64) apimodels.UserResponse {
	var winRate *float64
	if u.LeaguesWon+u.LeaguesLost > 0 {
		wr := float64(u.LeaguesWon) / float64(u.LeaguesWon+u.LeaguesLost)
		winRate = &wr
	}
	return apimodels.UserResponse{
		PrivyUserID:     u.PrivyUserID,
		Username:        u.Username,
		CreatedAt:       u.CreatedAt,
		UpdatedAt:       u.UpdatedAt,
		ClaimedBadge:    u.ClaimedBadge,
		ClaimedAt:       u.ClaimedAt,
		PfpIndex:        u.PfpIndex,
		Status:          u.Status,
		XHandle:         u.PublicXHandle(),
		PrefersUsername: u.PrefersUsername,
		RankChange:      rankChange(u.PreviousGlobalRank, globalRank),
		OnboardedAt:     u.OnboardedAt,
		TotalVolume:     totalVolume,
		XP:              u.XP,
		GlobalRank:      globalRank,
		LeaguesWon:      u.LeaguesWon,
		LeaguesLost:     u.LeaguesLost,
		WinRate:         winRate,
	}
}

// toSelfResponse is toUserResponse for the caller's own profile. Only this
// view carries the recorded wallet, because GET /users/:id is public
// (docs/DECISIONS.md, 2026-09-14).
func toSelfResponse(u models.User, globalRank int, totalVolume uint64) apimodels.UserResponse {
	resp := toUserResponse(u, globalRank, totalVolume)
	resp.WalletAddress = u.WalletAddress
	resp.LeagueWalletAddress = u.LeagueWalletAddress
	hasReferrer := u.ReferrerUserID != nil
	resp.HasReferrer = &hasReferrer
	invited := u.InvitedByUserID != nil
	resp.Invited = &invited
	// The owner sees the linked handle either way, so the profile can offer
	// the choice.
	resp.XHandle = u.XHandle
	return resp
}

// HandleGetUser implements GET /users/:id.
//
//   - :id is a Privy user ID: public, no JWT required.
//   - :id == "self": 401 unless mw.Optional() resolved a caller.
//
// 404 when the resolved Privy ID has no row.
func (app *App) HandleGetUser(c *gin.Context) {
	idParam := c.Param("id")

	var lookupID models.UserID
	if idParam == "self" {
		uidVal, ok := c.Get("user_id")
		if !ok {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "Authentication required to resolve 'self'"})
			return
		}
		lookupID = models.UserID(uidVal.(string))
	} else {
		lookupID = models.UserID(idParam)
	}

	user, err := app.store.User().GetByPrivyID(c.Request.Context(), lookupID)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "User not found"})
			return
		}
		c.Error(err)
		return
	}

	// Every user has a rank; zero-XP users sort to the bottom, so no > 0 guard.
	rank, err := app.store.User().GetGlobalRank(c.Request.Context(), user.XP, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	globalRank := int(rank)

	totalVolume, err := app.store.User().TotalVolume(c.Request.Context(), user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}

	if idParam == "self" {
		c.JSON(http.StatusOK, toSelfResponse(user, globalRank, totalVolume))
		return
	}
	c.JSON(http.StatusOK, toUserResponse(user, globalRank, totalVolume))
}

// updateSelfPayload uses json.RawMessage so each field has three states:
// omitted, explicit null, present with a value. With *int or *string an
// explicit null is indistinguishable from omitted, and a null on a
// non-nullable field must be a 400, not a silent no-op.
type updateSelfPayload struct {
	Username json.RawMessage `json:"username"`
	PfpIndex json.RawMessage `json:"pfp_index"`
	Status   json.RawMessage `json:"status"`
	// PrefersUsername names the player by username instead of the X handle.
	PrefersUsername json.RawMessage `json:"prefers_username"`
}

// isExplicitJSONNull reports whether raw represents the JSON literal `null`
// (after any whitespace produced by the encoder). len(raw)==0 means the field
// was OMITTED, which is NOT an explicit null.
func isExplicitJSONNull(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

// HandleUpdateSelf implements POST /users/self.
//
// Body semantics:
//   - Empty body {} → no-op, return current row.
//   - Field omitted → column unchanged.
//   - status present and explicit null → SQL NULL.
//   - pfp_index / username / prefers_username present and explicit null → 400
//     (cannot be cleared).
//   - Field present with value → validate, then write.
//   - Unknown keys → ignored.
func (app *App) HandleUpdateSelf(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var payload updateSelfPayload
	if err := c.ShouldBindJSON(&payload); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// Keys are set only for fields the caller sent; UpdateProfile relies on that.
	fields := make(map[string]any, 4)

	// username is NOT NULL, so an explicit null is rejected. Validation mirrors
	// HandleRegister.
	if len(payload.Username) > 0 {
		if isExplicitJSONNull(payload.Username) {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "username cannot be null",
				"field": "username",
			})
			return
		}
		var u string
		if err := json.Unmarshal(payload.Username, &u); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "username must be a string",
				"field": "username",
			})
			return
		}
		if err := ValidateUsername(u); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		fields["username"] = u
	}

	if len(payload.PfpIndex) > 0 {
		if isExplicitJSONNull(payload.PfpIndex) {
			// pfp_index has no nullable representation; clearing it is meaningless.
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "pfp_index cannot be null",
				"field": "pfp_index",
			})
			return
		}
		var pfpVal int
		if err := json.Unmarshal(payload.PfpIndex, &pfpVal); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "pfp_index must be an integer",
				"field": "pfp_index",
			})
			return
		}
		if err := ValidatePfpIndex(pfpVal); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		fields["pfp_index"] = pfpVal
	}

	if len(payload.Status) > 0 {
		if isExplicitJSONNull(payload.Status) {
			// Explicit null → clear the column to SQL NULL.
			fields["status"] = (*string)(nil)
		} else {
			var s string
			if err := json.Unmarshal(payload.Status, &s); err != nil {
				c.JSON(http.StatusBadRequest, gin.H{"error": "status must be a string or null"})
				return
			}
			if err := ValidateStatus(s); err != nil {
				c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
				return
			}
			fields["status"] = s
		}
	}

	if len(payload.PrefersUsername) > 0 {
		var prefers bool
		if isExplicitJSONNull(payload.PrefersUsername) || json.Unmarshal(payload.PrefersUsername, &prefers) != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": "prefers_username must be a boolean",
				"field": "prefers_username",
			})
			return
		}
		fields["prefers_username"] = prefers
	}

	updated, err := app.store.User().UpdateProfile(c.Request.Context(), userID, fields)
	if err != nil {
		c.Error(err)
		return
	}

	totalVolume, err := app.store.User().TotalVolume(c.Request.Context(), updated.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}

	rank, err := app.store.User().GetGlobalRank(c.Request.Context(), updated.XP, updated.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, toSelfResponse(updated, int(rank), totalVolume))
}
