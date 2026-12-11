package handlers

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// The repost and invite operator surface (docs/DECISIONS.md, 2026-11-21).

// adminRepostPost is the repost quest's post as the admin panel sees it. The
// tweet ID is a string because it exceeds 2^53.
type adminRepostPost struct {
	TweetID     string              `json:"tweet_id"`
	URL         string              `json:"url"`
	Source      models.RepostSource `json:"source"`
	ActivatedAt time.Time           `json:"activated_at"`
	SetBy       string              `json:"set_by"`
}

func toAdminRepostPost(p models.RepostPost) adminRepostPost {
	return adminRepostPost{
		TweetID: strconv.FormatInt(p.TweetID, 10), URL: p.URL, Source: p.Source,
		ActivatedAt: p.ActivatedAt, SetBy: p.SetBy,
	}
}

// HandleAdminGetRepostPost implements GET /admin/repost-post. It answers
// {"post": null} when there is no post.
func (app *App) HandleAdminGetRepostPost(c *gin.Context) {
	post, err := app.store.XP().CurrentRepostPost(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}
	if post == nil {
		c.JSON(http.StatusOK, gin.H{"post": nil})
		return
	}
	c.JSON(http.StatusOK, gin.H{"post": toAdminRepostPost(*post)})
}

// HandleAdminSetRepostPost implements PUT /admin/repost-post {url}. The post
// is current from now. The next newer post that the poll finds replaces it.
// The stored URL is built from the parsed ID, so only a post on X is linked.
func (app *App) HandleAdminSetRepostPost(c *gin.Context) {
	var req struct {
		URL string `json:"url" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	handle, id, err := xfollow.ParseStatusURL(req.URL)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_post_url"})
		return
	}
	post, err := app.store.XP().SetRepostPost(c.Request.Context(), models.RepostPost{
		TweetID: id, URL: xfollow.StatusURL(handle, id), SetBy: c.MustGet("admin_name").(string),
	})
	if err != nil {
		c.Error(err)
		return
	}
	if !app.audit(c, "repost_post_set", nil, "tweet="+strconv.FormatInt(id, 10)) {
		return
	}
	c.JSON(http.StatusOK, gin.H{"post": toAdminRepostPost(post)})
}

// adminInviteVoid is one void invite. Evidence names the address that voided
// it.
type adminInviteVoid struct {
	FriendUserID    models.UserID           `json:"friend_user_id"`
	FriendUsername  string                  `json:"friend_username"`
	InviterUserID   models.UserID           `json:"inviter_user_id"`
	InviterUsername string                  `json:"inviter_username"`
	Reason          models.InviteVoidReason `json:"reason"`
	Evidence        json.RawMessage         `json:"evidence"`
	VoidedAt        time.Time               `json:"voided_at"`
	OverriddenAt    *time.Time              `json:"overridden_at"`
	OverriddenBy    string                  `json:"overridden_by"`
}

// HandleAdminListInvites implements GET /admin/invites?status=void|approved.
func (app *App) HandleAdminListInvites(c *gin.Context) {
	var overridden bool
	switch c.DefaultQuery("status", "void") {
	case "void":
	case "approved":
		overridden = true
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "status must be void or approved"})
		return
	}
	rows, err := app.store.XP().InviteVoids(c.Request.Context(), overridden, 200)
	if err != nil {
		c.Error(err)
		return
	}
	out := make([]adminInviteVoid, len(rows))
	for i, r := range rows {
		out[i] = adminInviteVoid{
			FriendUserID: r.FriendUserID, FriendUsername: r.FriendUsername,
			InviterUserID: r.InviterUserID, InviterUsername: r.InviterUsername,
			Reason: r.Reason, Evidence: json.RawMessage(r.Evidence), VoidedAt: r.VoidedAt,
			OverriddenAt: r.OverriddenAt, OverriddenBy: r.OverriddenBy,
		}
	}
	c.JSON(http.StatusOK, out)
}

// HandleAdminApproveInvite implements POST /admin/invites/:friend/approve. It
// pays the inviter a reward that the funding check withheld. It refuses an
// invite that is not void (409 invite_not_void) and a banned inviter (409
// xp_banned).
func (app *App) HandleAdminApproveInvite(c *gin.Context) {
	friend, ok := app.adminUser(c, models.UserID(c.Param("friend")))
	if !ok {
		return
	}
	n, err := app.store.XP().ApproveInvite(c.Request.Context(), friend.PrivyUserID, c.MustGet("admin_name").(string))
	switch {
	case errors.Is(err, store.ErrInviteNotVoid):
		c.JSON(http.StatusConflict, gin.H{"error": "invite_not_void"})
		return
	case errors.Is(err, store.ErrXPBanned):
		c.JSON(http.StatusConflict, gin.H{"error": "xp_banned"})
		return
	case err != nil:
		c.Error(err)
		return
	}
	if !app.audit(c, "invite_approve", &friend, fmt.Sprintf("inviter=%s xp=%v", n.UserID, models.InviteInviterXP)) {
		return
	}
	if n.ID != uuid.Nil {
		notifications.Deliver(app.Pusher, n)
	}
	c.JSON(http.StatusOK, gin.H{"inviter_user_id": n.UserID, "xp": models.InviteInviterXP})
}
