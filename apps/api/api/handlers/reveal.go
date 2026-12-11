package handlers

import (
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// HandleRevealLeague implements POST /leagues/:league_id/reveal.
//
// It records that the player opened the winners reveal of a finished league.
// The dashboard hides a revealed league on every device (docs/DECISIONS.md,
// 2026-09-14).
//
//	204 — recorded, or already recorded
//	403 — not a participant of this league
//	404 — league not found, or not visible to the caller
//	409 — the league has not ended
func (app *App) HandleRevealLeague(c *gin.Context) {
	leagueID, ok := parseLeagueID(c)
	if !ok {
		return
	}

	// Unreachable behind mw.Authenticated(); defensive.
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	u := c.MustGet("user").(models.User)
	league, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueID), &u)
	if !ok {
		return
	}

	ctx := c.Request.Context()
	participates, err := app.store.LeagueParticipant().Exists(ctx, league.ID, userID)
	if err != nil {
		c.Error(err)
		return
	}
	if !participates {
		c.JSON(http.StatusForbidden, gin.H{"error": "Not a participant of this league"})
		return
	}

	// A stamp written early would hide the league the moment it ends, before
	// the player has seen a result. The boundary matches core's leaguePhase.
	if time.Now().Before(league.EndTime) {
		c.JSON(http.StatusConflict, gin.H{"error": "League has not ended"})
		return
	}

	if err := app.store.LeagueParticipant().MarkRevealedIfNull(ctx, league.ID, userID); err != nil {
		c.Error(err)
		return
	}

	c.Status(http.StatusNoContent)
}
