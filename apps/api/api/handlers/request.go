package handlers

import (
	"net/http"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// parseLeagueID extracts and validates the :league_id path parameter. On an
// invalid UUID it writes a 400 ("Invalid league ID") and returns ok=false; the
// caller must return immediately when ok is false.
func parseLeagueID(c *gin.Context) (uuid.UUID, bool) {
	id, err := uuid.Parse(c.Param("league_id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league ID"})
		return uuid.Nil, false
	}
	return id, true
}

// authUserID returns the authenticated caller's user id from the gin context.
// When "user_id" is absent it writes a 401 ("Unauthorized") and returns
// ok=false; the caller must return immediately when ok is false. For handlers
// mounted behind mw.Authenticated() the !ok branch is defensively unreachable.
//
// Handlers that need a non-standard 401 message (e.g. the "self"/"me"
// resolution paths) or anonymous-fallback semantics (resolveViewer) keep their
// own extraction and do not use this helper.
func authUserID(c *gin.Context) (models.UserID, bool) {
	v, ok := c.Get("user_id")
	if !ok {
		c.JSON(http.StatusUnauthorized, gin.H{"error": "Unauthorized"})
		return "", false
	}
	return models.UserID(v.(string)), true
}
