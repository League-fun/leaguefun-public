package handlers

import (
	"context"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// xFollowRequired names the leagues behind the follow gate: free and public.
// A private league's entry code is already the invitation, and it pays no
// treasury prize (docs/DECISIONS.md, 2026-11-03).
func xFollowRequired(league models.League) bool {
	return league.EntryFee == 0 && league.EntryCode == nil
}

// FreeLeagueMinXP is the XP a free public league needs, on top of the follow
// (docs/DECISIONS.md, 2026-11-20, row 1). The follow quest pays it.
const FreeLeagueMinXP = 100

// leagueMinXP is the XP a league needs to enter: its own minimum, raised to
// FreeLeagueMinXP for a free public league where the follow gate is on. With
// the gate off, the follow quests that pay the 100 XP are off too, so the
// floor would leave a new player no way in.
func (app *App) leagueMinXP(league models.League) int {
	if app.XFollow != nil && xFollowRequired(league) {
		return max(league.MinXP, FreeLeagueMinXP)
	}
	return league.MinXP
}

// gateXP is the XP a free public league needs on this box: 0 with the
// follow gate off.
func (app *App) gateXP() int {
	if app.XFollow == nil {
		return 0
	}
	return FreeLeagueMinXP
}

// requireXFollow returns true when the caller may join. On false it has
// written the 403. Both join paths call it on a fresh join only, after their
// other checks: each call can cost a Privy and a vendor round trip, and a
// replay of a join already in flight must not be refused mid-payment.
func (app *App) requireXFollow(c *gin.Context, league models.League, did models.UserID) bool {
	status := app.xFollowStatus(c.Request.Context(), league, did, false)
	if status == xfollow.Pass {
		return true
	}
	c.JSON(http.StatusForbidden, gin.H{"error": string(status)})
	return false
}

// xFollowStatus is the one place the join and the draft page's check decide.
func (app *App) xFollowStatus(ctx context.Context, league models.League, did models.UserID, recheck bool) xfollow.Status {
	if app.XFollow == nil || !xFollowRequired(league) {
		return xfollow.Pass
	}
	return app.XFollow.Check(ctx, did, xfollow.Handle, recheck).Status
}

// XFollowResponse is GET /leagues/:league_id/x-follow. Status is pass
// wherever the gate does not apply.
type XFollowResponse struct {
	Status xfollow.Status `json:"status"`
	Handle string         `json:"handle"`
}

// HandleGetXFollow lets the draft page ask before the player builds a team.
// Linking X leaves the page, and a drafted team does not survive that.
// ?recheck=1 is "I followed": it asks X again over a cached refusal.
func (app *App) HandleGetXFollow(c *gin.Context) {
	did, ok := authUserID(c)
	if !ok {
		return
	}
	leagueID, ok := parseLeagueID(c)
	if !ok {
		return
	}
	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueID), nil)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}
	if league.Hidden {
		c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
		return
	}
	c.JSON(http.StatusOK, XFollowResponse{
		Status: app.xFollowStatus(c.Request.Context(), league, did, c.Query("recheck") == "1"),
		Handle: xfollow.Handle,
	})
}

type devSetXFollowRequest struct {
	Status string `json:"status" binding:"required"`
	// Handle, when set, is the X handle the dev gate reports, so a suite can
	// give two players one X account.
	Handle string `json:"handle"`
}

// HandleDevSetXFollow implements POST /dev/user/x-follow, a test seam that
// sets what the dev gate answers for the caller.
func (app *App) HandleDevSetXFollow(c *gin.Context) {
	did, ok := authUserID(c)
	if !ok {
		return
	}
	var req devSetXFollowRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	status, ok := xfollow.ParseStatus(req.Status)
	if !ok {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_status"})
		return
	}
	gate, ok := app.XFollow.(*xfollow.DevGate)
	if !ok {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "dev_x_follow_gate_unavailable"})
		return
	}
	gate.Set(did, status)
	if req.Handle != "" {
		gate.SetHandle(did, req.Handle)
	}
	c.JSON(http.StatusOK, gin.H{"status": status})
}
