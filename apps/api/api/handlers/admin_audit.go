package handlers

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	auditLogDefaultLimit = 50
	auditLogMaxLimit     = 200
)

// adminAuditEntry is one row of GET /admin/audit, the admin_audit_log table
// verbatim. The table is already privacy-scoped at write time: it holds key
// names and emails, never key values, and note lengths, never note contents.
type adminAuditEntry struct {
	ID             string         `json:"id"`
	AdminName      string         `json:"admin_name"`
	Action         string         `json:"action"`
	TargetUserID   *models.UserID `json:"target_user_id"`
	TargetUsername *string        `json:"target_username"`
	Detail         *string        `json:"detail"`
	CreatedAt      time.Time      `json:"created_at"`
}

// HandleListAuditLog implements GET /admin/audit: the audit trail, newest
// first. Query params are limit in [1, 200] (default 50) and offset >= 0
// (default 0); out of range is 400. Success is always 200 with a JSON array,
// `[]` when empty, never null.
func (app *App) HandleListAuditLog(c *gin.Context) {
	limit := auditLogDefaultLimit
	if v := c.Query("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 1 || parsed > auditLogMaxLimit {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid limit"})
			return
		}
		limit = parsed
	}
	offset := 0
	if v := c.Query("offset"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid offset"})
			return
		}
		offset = parsed
	}

	rows, err := app.store.AdminAudit().List(c.Request.Context(), limit, offset)
	if err != nil {
		c.Error(err)
		return
	}

	entries := make([]adminAuditEntry, 0, len(rows))
	for _, row := range rows {
		entries = append(entries, adminAuditEntry{
			ID:             row.ID.String(),
			AdminName:      row.AdminName,
			Action:         row.Action,
			TargetUserID:   row.TargetUserID,
			TargetUsername: row.TargetUsername,
			Detail:         row.Detail,
			CreatedAt:      row.CreatedAt,
		})
	}
	c.JSON(http.StatusOK, entries)
}
