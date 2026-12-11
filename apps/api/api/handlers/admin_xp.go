package handlers

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// The Reward Hub operator surface (docs/DECISIONS.md, 2026-11-20, row 18).
// Every write appends admin_audit_log, as every admin mutation does.

// audit writes one admin_audit_log row. On false it has written the error.
func (app *App) audit(c *gin.Context, action string, user *models.User, detail string) bool {
	entry := models.AdminAuditLog{AdminName: c.MustGet("admin_name").(string), Action: action, Detail: &detail}
	if user != nil {
		id, name := user.PrivyUserID, user.Username
		entry.TargetUserID, entry.TargetUsername = &id, &name
	}
	// The write it records has committed, so a client that hangs up must not
	// cancel the audit row.
	if err := app.store.AdminAudit().Insert(context.WithoutCancel(c.Request.Context()), entry); err != nil {
		c.Error(err)
		return false
	}
	return true
}

// HandleAdminListQuests implements GET /admin/quests: every row, disabled ones
// included.
func (app *App) HandleAdminListQuests(c *gin.Context) {
	all, err := app.store.XP().Quests(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}
	out := make([]adminQuestResponse, len(all))
	for i, q := range all {
		out[i] = toAdminQuest(q)
	}
	c.JSON(http.StatusOK, out)
}

// adminQuestResponse serves levels as a JSON object, the shape the PATCH
// takes.
type adminQuestResponse struct {
	models.Quest
	Levels json.RawMessage `json:"levels"`
}

func toAdminQuest(q models.Quest) adminQuestResponse {
	return adminQuestResponse{Quest: q, Levels: json.RawMessage(q.Levels)}
}

// adminQuestPatch is PATCH /admin/quests/:id. An omitted field keeps its
// value. Levels is the ladder's JSON object (pkg/quests.Levels).
type adminQuestPatch struct {
	Title       *string          `json:"title"`
	Description *string          `json:"description"`
	URL         *string          `json:"url"`
	XP          *float64         `json:"xp"`
	Levels      *json.RawMessage `json:"levels"`
	Enabled     *bool            `json:"enabled"`
}

// HandleAdminUpdateQuest implements PATCH /admin/quests/:id. The kind and
// what it verifies stay in code (pkg/quests.Specs).
func (app *App) HandleAdminUpdateQuest(c *gin.Context) {
	var patch adminQuestPatch
	if err := c.ShouldBindJSON(&patch); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	all, err := app.store.XP().Quests(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}
	var q *models.Quest
	for i := range all {
		if all[i].ID == c.Param("id") {
			q = &all[i]
		}
	}
	if q == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "quest_not_found"})
		return
	}
	// The @Leaguedotfun follow quest is the one way to the 100 XP a free
	// league needs. Pausing it, or paying less than 100, locks every new
	// player out; the gate can be turned on later by a deploy, so this holds
	// whatever its state (docs/DECISIONS.md, 2026-11-20, quests row 15).
	if q.ID == "x_follow" && ((patch.Enabled != nil && !*patch.Enabled) || (patch.XP != nil && *patch.XP < FreeLeagueMinXP)) {
		c.JSON(http.StatusConflict, gin.H{"error": "gate_quest_required"})
		return
	}
	changed, err := applyQuestPatch(q, patch)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	updated, err := app.store.XP().UpdateQuest(c.Request.Context(), *q)
	if err != nil {
		c.Error(err)
		return
	}
	if !app.audit(c, "quest_update", nil, strings.Join(append([]string{"quest=" + q.ID}, changed...), " ")) {
		return
	}
	c.JSON(http.StatusOK, toAdminQuest(updated))
}

// applyQuestPatch validates and applies a patch. It returns each field whose
// value changed, as name=value for the audit log. The panel sends every field, so a field that kept its value
// is left out, and an operator reads what an edit set, such as a new link.
func applyQuestPatch(q *models.Quest, p adminQuestPatch) ([]string, error) {
	var changed []string
	set := func(name string, old, next any) {
		if old != next {
			changed = append(changed, name+"="+auditValue(next))
		}
	}
	if p.Title != nil {
		title := strings.TrimSpace(*p.Title)
		if title == "" {
			return nil, errors.New("title must not be empty")
		}
		set("title", q.Title, title)
		q.Title = title
	}
	if p.Description != nil {
		description := strings.TrimSpace(*p.Description)
		set("description", q.Description, description)
		q.Description = description
	}
	if p.URL != nil {
		u := strings.TrimSpace(*p.URL)
		if !validQuestURL(u) {
			return nil, errors.New("url must be empty, a path that starts with /, or an https URL")
		}
		set("url", q.URL, u)
		q.URL = u
	}
	if p.XP != nil {
		if *p.XP < 0 || math.IsNaN(*p.XP) || math.IsInf(*p.XP, 0) {
			return nil, errors.New("xp must be 0 or more")
		}
		set("xp", q.XP, *p.XP)
		q.XP = *p.XP
	}
	if p.Levels != nil {
		if q.Kind != models.QuestKindWinLadder {
			return nil, errors.New("only a ladder quest has levels")
		}
		next, err := quests.ParseLevels(string(*p.Levels))
		if err != nil {
			return nil, err
		}
		if err := keepsPaidLevels(q.Levels, next); err != nil {
			return nil, err
		}
		set("levels", q.Levels, string(*p.Levels))
		q.Levels = string(*p.Levels)
	}
	if p.Enabled != nil {
		set("enabled", q.Enabled, *p.Enabled)
		q.Enabled = *p.Enabled
	}
	return changed, nil
}

// auditValue writes one audit value. A string is quoted, so a space, quote or
// control character in an operator's input cannot fake another field.
func auditValue(v any) string {
	switch v := v.(type) {
	case string:
		return strconv.Quote(v)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	}
	return fmt.Sprint(v)
}

// validQuestURL admits an empty URL, a same-origin path, or an https URL. A
// browser reads a backslash as a slash and drops a tab or newline, so "/\host"
// and "/\t/host" resolve to another site; a quest link holds neither.
// questLink in packages/core applies the same path rule.
func validQuestURL(u string) bool {
	if u == "" {
		return true
	}
	if strings.ContainsRune(u, '\\') || strings.IndexFunc(u, unicode.IsSpace) >= 0 ||
		strings.IndexFunc(u, unicode.IsControl) >= 0 {
		return false
	}
	if strings.HasPrefix(u, "/") {
		return !strings.HasPrefix(u, "//")
	}
	parsed, err := url.Parse(u)
	return err == nil && parsed.Scheme == "https" && parsed.Host != ""
}

// minGrantXP and maxGrantXP bound one grant. 0.0001 is the ledger's smallest
// unit; XPPage.tsx in apps/admin checks the same bounds.
const (
	minGrantXP = 0.0001
	maxGrantXP = 1e9
)

// adminGrantRequest is POST /admin/xp/grants. GrantID makes a repeated
// request pay once; the panel makes one per form. Exactly one of UserID and
// AllUsers is set. Note goes to the audit log only.
type adminGrantRequest struct {
	GrantID  uuid.UUID      `json:"grant_id" binding:"required"`
	UserID   *models.UserID `json:"user_id"`
	AllUsers bool           `json:"all_users"`
	XP       float64        `json:"xp"`
	Note     string         `json:"note"`
}

// HandleAdminGrantXP implements POST /admin/xp/grants. A grant to every user
// (the Featured grant) skips banned players. A grant to one banned player is
// refused.
func (app *App) HandleAdminGrantXP(c *gin.Context) {
	var req adminGrantRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if (req.UserID == nil) == !req.AllUsers || req.GrantID == uuid.Nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "set grant_id, and exactly one of user_id and all_users"})
		return
	}
	// xp_ledger.delta is numeric(20,4): a smaller grant stores 0 and pays nothing.
	if req.XP < minGrantXP || math.IsInf(req.XP, 0) || req.XP > maxGrantXP {
		c.JSON(http.StatusBadRequest, gin.H{"error": "xp must be from 0.0001 to 1000000000"})
		return
	}
	ctx := c.Request.Context()
	var target *models.User
	if req.UserID != nil {
		user, ok := app.adminUser(c, *req.UserID)
		if !ok {
			return
		}
		if user.XPBannedAt != nil {
			c.JSON(http.StatusConflict, gin.H{"error": "xp_banned"})
			return
		}
		target = &user
	}
	payload, err := json.Marshal(models.XPAwardedPayload{Source: models.XPSourceGrant, XP: req.XP})
	if err != nil {
		c.Error(err)
		return
	}
	paid, err := app.store.XP().Grant(ctx, store.XPGrant{ID: req.GrantID, UserID: req.UserID, XP: req.XP, Payload: payload})
	if err != nil {
		c.Error(err)
		return
	}
	detail := fmt.Sprintf("grant=%s xp=%s paid=%d all_users=%t note=%q", req.GrantID, strconv.FormatFloat(req.XP, 'f', -1, 64), len(paid), req.AllUsers, req.Note)
	if !app.audit(c, "xp_grant", target, detail) {
		return
	}
	notifications.DeliverTo(app.Pusher, models.NotifXPAwarded, paid, payload)
	c.JSON(http.StatusOK, gin.H{"grant_id": req.GrantID, "paid": len(paid)})
}

func (app *App) adminUser(c *gin.Context, id models.UserID) (models.User, bool) {
	user, err := app.store.User().GetByPrivyID(c.Request.Context(), id)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "user_not_found"})
			return models.User{}, false
		}
		c.Error(err)
		return models.User{}, false
	}
	return user, true
}

// HandleAdminSetXPBan implements POST /admin/users/xp-ban {user_id, banned}.
// A ban stops new XP and keeps the XP the player has (docs/DECISIONS.md,
// 2026-11-20, row 14).
func (app *App) HandleAdminSetXPBan(c *gin.Context) {
	var req struct {
		UserID models.UserID `json:"user_id" binding:"required"`
		Banned *bool         `json:"banned" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if _, ok := app.adminUser(c, req.UserID); !ok {
		return
	}
	value, action := any((*time.Time)(nil)), "xp_unban"
	if *req.Banned {
		value, action = app.clock().UTC(), "xp_ban"
	}
	updated, err := app.store.User().UpdateProfile(c.Request.Context(), req.UserID, map[string]any{"xp_banned_at": value})
	if err != nil {
		c.Error(err)
		return
	}
	if !app.audit(c, action, &updated, action) {
		return
	}
	c.JSON(http.StatusOK, gin.H{"user_id": updated.PrivyUserID, "username": updated.Username, "xp_banned_at": updated.XPBannedAt})
}

// HandleAdminLedgerCSV implements GET /admin/xp/ledger.csv?user_id=. It
// streams the ledger oldest first.
func (app *App) HandleAdminLedgerCSV(c *gin.Context) {
	var userID *models.UserID
	if id := c.Query("user_id"); id != "" {
		userID = &id
	}
	c.Header("Content-Type", "text/csv; charset=utf-8")
	c.Header("Content-Disposition", `attachment; filename="xp-ledger.csv"`)
	w := csv.NewWriter(c.Writer)
	_ = w.Write([]string{"created_at", "user_id", "username", "source", "ref_id", "xp"})
	err := app.store.XP().EachLedgerRow(c.Request.Context(), userID, func(r store.LedgerRow) error {
		return w.Write([]string{
			r.CreatedAt.UTC().Format(time.RFC3339Nano), r.UserID, csvSafe(r.Username), string(r.Source), r.RefID,
			strconv.FormatFloat(r.Delta, 'f', -1, 64),
		})
	})
	w.Flush()
	if err != nil {
		// The status line is already sent, so the error goes to the logs only.
		_ = c.Error(err)
	}
}

// csvSafe stops a spreadsheet from running a player-chosen username as a
// formula.
func csvSafe(s string) string {
	if s != "" && strings.ContainsRune("=+-@\t\r", rune(s[0])) {
		return "'" + s
	}
	return s
}

// keepsPaidLevels refuses a ladder edit that removes or moves a step, changes
// the repeat interval, or adds a step above the last one of a repeating
// ladder. A level is paid once per win count (its at),
// so a moved count would pay players who hold the old one a second time. An
// edit may add steps and change XP (docs/DECISIONS.md, 2026-11-20, quests
// row 13).
func keepsPaidLevels(stored string, next quests.Levels) error {
	prev, err := quests.ParseLevels(stored)
	if err != nil {
		return nil
	}
	ats := make(map[int]bool, len(next.Steps))
	for _, s := range next.Steps {
		ats[s.At] = true
	}
	for _, s := range prev.Steps {
		if !ats[s.At] {
			return fmt.Errorf("a step at %d wins cannot be removed or moved, because players may hold it; add steps or change XP instead", s.At)
		}
	}
	if next.Every != prev.Every {
		return errors.New("the repeat interval cannot change, because players may hold its levels")
	}
	// The repeat levels count from the last step, so a step above it would
	// move every repeat level.
	if prev.Every > 0 && len(prev.Steps) > 0 {
		last := prev.Steps[len(prev.Steps)-1].At
		for _, s := range next.Steps {
			if s.At > last {
				return fmt.Errorf("a step above %d wins would move the repeat levels, because players may hold them", last)
			}
		}
	}
	return nil
}
