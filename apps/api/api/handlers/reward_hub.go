package handlers

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// RewardHubResponse is GET /users/self/reward-hub. GateXP is the XP a free
// public league needs.
type RewardHubResponse struct {
	XP     float64         `json:"xp"`
	GateXP int             `json:"gate_xp"`
	Banned bool            `json:"banned"`
	Bar    RewardHubBar    `json:"bar"`
	Quests []QuestResponse `json:"quests"`
	Invite RewardHubInvite `json:"invite"`
}

// RewardHubInvite is the player's free invite code and the friends who signed
// up with it (docs/DECISIONS.md, 2026-11-21). The premium referral code is
// not here: it stays on /referral.
// Friends holds at most 200 rows; FriendsCount counts them all.
type RewardHubInvite struct {
	Code         string         `json:"code"`
	InviterXP    float64        `json:"inviter_xp"`
	FriendXP     float64        `json:"friend_xp"`
	Friends      []InviteFriend `json:"friends"`
	FriendsCount int            `json:"friends_count"`
}

// InviteFriend is one invited friend. Status is joined, played, rewarded or
// in_review. A void reason is never shown to the player.
type InviteFriend struct {
	Username string             `json:"username"`
	JoinedAt time.Time          `json:"joined_at"`
	Status   store.InviteStatus `json:"status"`
}

// RewardHubBar is the paid-league bar. Completed counts the bar leagues the
// player finished. The next milestone pays XPPer at NextAt leagues.
type RewardHubBar struct {
	Completed int     `json:"completed"`
	Per       int     `json:"per"`
	XPPer     float64 `json:"xp_per"`
	NextAt    int     `json:"next_at"`
}

// QuestResponse is one quest as the player sees it (pkg/quests.Status).
type QuestResponse struct {
	ID          string           `json:"id"`
	Kind        models.QuestKind `json:"kind"`
	Title       string           `json:"title"`
	Description string           `json:"description"`
	URL         string           `json:"url"`
	XP          float64          `json:"xp"`
	State       quests.State     `json:"state"`
	Level       int              `json:"level"`
	Progress    int              `json:"progress"`
	Target      int              `json:"target"`
	// PostID is the repost quest's current tweet ID, as a string because it
	// exceeds 2^53. The claim sends it back. Null for another quest.
	PostID *string `json:"post_id"`
}

// questEnv says which external checks this server can run. The Reward Hub
// read makes no Privy, vendor or Discord call: an X or Discord quest shows
// available until a claim verifies it.
func (app *App) questEnv() quests.Env {
	return quests.Env{
		XFollow: app.XFollow != nil,
		Discord: app.DiscordCommunityGuildID != "" && app.PrivyDiscord != nil && app.discordMembers != nil,
	}
}

// HandleGetRewardHub implements GET /users/self/reward-hub.
func (app *App) HandleGetRewardHub(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	ctx := c.Request.Context()
	all, err := app.store.XP().Quests(ctx)
	if err != nil {
		c.Error(err)
		return
	}
	facts, err := app.store.XP().QuestFacts(ctx, user)
	if err != nil {
		c.Error(err)
		return
	}
	code, err := app.inviteCode(ctx, user)
	if err != nil {
		c.Error(err)
		return
	}
	friends, err := app.store.XP().InvitedFriends(ctx, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	env := app.questEnv()
	out := RewardHubResponse{
		XP:     user.XP,
		GateXP: app.gateXP(),
		Banned: user.XPBannedAt != nil,
		Bar: RewardHubBar{
			Completed: facts.BarLeagues,
			Per:       models.BarLeaguesPerMilestone,
			XPPer:     models.BarMilestoneXP,
			NextAt:    (facts.BarLeagues/models.BarLeaguesPerMilestone + 1) * models.BarLeaguesPerMilestone,
		},
		Quests: []QuestResponse{},
		Invite: RewardHubInvite{
			Code: code, InviterXP: models.InviteInviterXP, FriendXP: models.InviteFriendXP,
			Friends: make([]InviteFriend, 0, len(friends)),
		},
	}
	if len(friends) > 0 {
		out.Invite.FriendsCount = friends[0].Total
	}
	for _, f := range friends {
		out.Invite.Friends = append(out.Invite.Friends, InviteFriend{Username: f.Username, JoinedAt: f.CreatedAt, Status: f.Status})
	}
	for _, q := range all {
		if !q.Enabled {
			continue
		}
		st, ok := quests.Evaluate(q, facts, env)
		if !ok {
			continue
		}
		resp := QuestResponse{
			ID: q.ID, Kind: q.Kind, Title: q.Title, Description: q.Description, URL: q.URL,
			XP: st.XP, State: st.State, Level: st.Level, Progress: st.Progress, Target: st.Target,
		}
		if q.Kind == models.QuestKindRepost && facts.Repost != nil {
			id := strconv.FormatInt(facts.Repost.TweetID, 10)
			resp.PostID, resp.URL = &id, facts.Repost.URL
		}
		out.Quests = append(out.Quests, resp)
	}
	c.JSON(http.StatusOK, out)
}

// inviteCode returns the player's invite code. The auth middleware reads the
// full user row, and a code never changes once it is set, so only a player
// with no code yet costs a store call.
func (app *App) inviteCode(ctx context.Context, user models.User) (string, error) {
	if user.InviteCode != nil && *user.InviteCode != "" {
		return *user.InviteCode, nil
	}
	return app.store.XP().EnsureInviteCode(ctx, user.PrivyUserID)
}

// ClaimQuestResponse is POST /users/self/quests/:id/claim. XP is what the
// claim paid.
type ClaimQuestResponse struct {
	QuestID string  `json:"quest_id"`
	XP      float64 `json:"xp"`
}

// HandleClaimQuest implements POST /users/self/quests/:id/claim. The local
// refusals run first, so a repeated claim spends no paid X or Discord call.
// The external checks run outside the store transaction.
func (app *App) HandleClaimQuest(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	ctx := c.Request.Context()
	q, ok := app.enabledQuest(c, c.Param("id"))
	if !ok {
		return
	}
	if user.XPBannedAt != nil {
		c.JSON(http.StatusForbidden, gin.H{"error": "xp_banned"})
		return
	}
	facts, err := app.store.XP().QuestFacts(ctx, user)
	if err != nil {
		c.Error(err)
		return
	}
	st, _ := quests.Evaluate(q, facts, app.questEnv())
	postID, ok := repostClaimPost(c, q, st)
	if !ok {
		return
	}
	switch st.State {
	case quests.Completed:
		c.JSON(http.StatusConflict, gin.H{"error": "quest_claimed"})
		return
	case quests.Locked:
		c.JSON(http.StatusConflict, gin.H{"error": "quest_locked"})
		return
	case quests.Unavailable:
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "quest_unavailable"})
		return
	}
	account, ok := app.verifyQuestAccount(c, q, user.PrivyUserID)
	if !ok {
		return
	}
	paid, n, err := app.store.XP().ClaimQuest(ctx, store.QuestClaim{UserID: user.PrivyUserID, Quest: q, Pay: st.Pay, AccountKind: quests.AccountKind(quests.Specs[q.ID].Kind), AccountID: account, PostID: postID})
	switch {
	case errors.Is(err, store.ErrXPBanned):
		c.JSON(http.StatusForbidden, gin.H{"error": "xp_banned"})
		return
	case errors.Is(err, store.ErrQuestClaimed):
		c.JSON(http.StatusConflict, gin.H{"error": "quest_claimed"})
		return
	case errors.Is(err, store.ErrQuestPostReplaced):
		c.JSON(http.StatusConflict, gin.H{"error": "quest_post_replaced"})
		return
	case errors.Is(err, store.ErrQuestAccountUsed):
		c.JSON(http.StatusConflict, gin.H{"error": "quest_account_used"})
		return
	case err != nil:
		c.Error(err)
		return
	}
	if n.ID != uuid.Nil {
		notifications.Deliver(app.Pusher, n)
	}
	c.JSON(http.StatusOK, ClaimQuestResponse{QuestID: q.ID, XP: paid})
}

// repostClaimPost reads the post a repost claim names. The player saw that
// post, so a claim for a post that a newer one replaced pays nothing: 409
// quest_post_replaced. It returns 0 for another quest. On false it has
// written the response.
func repostClaimPost(c *gin.Context, q models.Quest, st quests.Status) (int64, bool) {
	if q.Kind != models.QuestKindRepost {
		return 0, true
	}
	var body struct {
		PostID string `json:"post_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "post_id_required"})
		return 0, false
	}
	id, err := strconv.ParseInt(body.PostID, 10, 64)
	if err != nil || id <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "post_id_required"})
		return 0, false
	}
	if st.State == quests.Unavailable || (len(st.Pay) == 1 && int64(st.Pay[0].Level) != id) {
		c.JSON(http.StatusConflict, gin.H{"error": "quest_post_replaced"})
		return 0, false
	}
	return id, true
}

// enabledQuest answers 404 for an unknown or disabled quest, and for a row
// the code has no spec for.
func (app *App) enabledQuest(c *gin.Context, id string) (models.Quest, bool) {
	all, err := app.store.XP().Quests(c.Request.Context())
	if err != nil {
		c.Error(err)
		return models.Quest{}, false
	}
	for _, q := range all {
		if spec, known := quests.Specs[q.ID]; q.ID == id && q.Enabled && known && spec.Kind == q.Kind {
			return q, true
		}
	}
	c.JSON(http.StatusNotFound, gin.H{"error": "quest_not_found"})
	return models.Quest{}, false
}

// verifyQuestAccount runs the quest's external check and returns the account
// it read, or "" for a quest with none. On false it has written the response.
func (app *App) verifyQuestAccount(c *gin.Context, q models.Quest, did models.UserID) (string, bool) {
	spec := quests.Specs[q.ID]
	switch spec.Kind {
	case models.QuestKindXFollow:
		// A claim is the player's "I followed", so it asks X again over a
		// cached refusal.
		res := app.XFollow.Check(c.Request.Context(), did, spec.Target, true)
		if res.Status != xfollow.Pass {
			c.JSON(http.StatusForbidden, gin.H{"error": string(res.Status)})
			return "", false
		}
		return res.AccountID, true
	case models.QuestKindDiscordJoin:
		id, refusal, err := app.discordQuestAccount(c.Request.Context(), did)
		switch {
		case err != nil:
			// A bot that left the community server fails every claim, so this
			// reports, as the join's Discord check does.
			slog.Warn("discord quest: check failed", "user", did, "err", err)
			errtrack.CaptureMessageWithFingerprint(c.Request.Context(), "discord quest has no answer: "+err.Error(), []string{"discord_quest"}, nil)
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": string(RefusalDiscordUnavailable)})
			return "", false
		case refusal != "":
			c.JSON(http.StatusForbidden, gin.H{"error": string(refusal)})
			return "", false
		}
		return id, true
	}
	return "", true
}

func (app *App) discordQuestAccount(ctx context.Context, did models.UserID) (string, Refusal, error) {
	id, err := app.PrivyDiscord.GetDiscordUserID(ctx, did)
	if errors.Is(err, privy.ErrNoDiscordAccount) {
		return "", RefusalDiscordNotLinked, nil
	}
	if err != nil {
		return "", "", fmt.Errorf("read the Discord account from Privy: %w", err)
	}
	_, err = app.discordMembers.GuildMember(ctx, app.DiscordCommunityGuildID, id)
	if errors.Is(err, discord.ErrNotMember) {
		return "", RefusalDiscordNotMember, nil
	}
	if err != nil {
		return "", "", fmt.Errorf("read the community guild member: %w", err)
	}
	return id, "", nil
}

// xpHistoryPage is the page size of GET /users/self/xp-history.
const xpHistoryPage = 50

// XPHistoryResponse is GET /users/self/xp-history. EarlierXP is the XP the
// player earned before the ledger, which has no rows (docs/DECISIONS.md,
// 2026-11-20, row 22). NextCursor is null on the last page.
type XPHistoryResponse struct {
	Rows       []XPHistoryRow `json:"rows"`
	EarlierXP  float64        `json:"earlier_xp"`
	NextCursor *string        `json:"next_cursor"`
}

// XPHistoryRow is one ledger row. The league fields are set for a league row,
// the quest fields for a quest row.
type XPHistoryRow struct {
	ID         uuid.UUID       `json:"id"`
	Source     models.XPSource `json:"source"`
	RefID      string          `json:"ref_id"`
	XP         float64         `json:"xp"`
	CreatedAt  time.Time       `json:"created_at"`
	LeagueName *string         `json:"league_name"`
	LP         *float64        `json:"lp"`
	Multiplier *float64        `json:"multiplier"`
	QuestTitle *string         `json:"quest_title"`
	Level      *int            `json:"level"`
}

// HandleGetXPHistory implements GET /users/self/xp-history?cursor=.
func (app *App) HandleGetXPHistory(c *gin.Context) {
	did, ok := authUserID(c)
	if !ok {
		return
	}
	var before *store.XPCursor
	if raw := c.Query("cursor"); raw != "" {
		cursor, err := parseXPCursor(raw)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_cursor"})
			return
		}
		before = &cursor
	}
	rows, earlier, err := app.store.XP().XPHistory(c.Request.Context(), did, before, xpHistoryPage+1)
	if err != nil {
		c.Error(err)
		return
	}
	out := XPHistoryResponse{Rows: make([]XPHistoryRow, 0, len(rows)), EarlierXP: math.Max(earlier, 0)}
	if len(rows) > xpHistoryPage {
		rows = rows[:xpHistoryPage]
		last := rows[len(rows)-1]
		next := formatXPCursor(store.XPCursor{CreatedAt: last.CreatedAt, ID: last.ID})
		out.NextCursor = &next
	}
	for _, r := range rows {
		row := XPHistoryRow{
			ID: r.ID, Source: r.Source, RefID: r.RefID, XP: r.Delta, CreatedAt: r.CreatedAt,
			LeagueName: r.LeagueName, LP: r.LpEarned, Multiplier: r.Multiplier, QuestTitle: r.QuestTitle,
		}
		if r.Source == models.XPSourceQuest {
			// A repost row's level is a tweet ID, not a level.
			if id, level, ok := quests.ParseRefID(r.RefID); ok && id != "repost" {
				row.Level = &level
			}
		}
		out.Rows = append(out.Rows, row)
	}
	c.JSON(http.StatusOK, out)
}

// A cursor is "<created_at in Unix microseconds>_<row id>". PostgreSQL keeps
// microseconds, so the round trip is exact.
func formatXPCursor(cur store.XPCursor) string {
	return strconv.FormatInt(cur.CreatedAt.UnixMicro(), 10) + "_" + cur.ID.String()
}

func parseXPCursor(raw string) (store.XPCursor, error) {
	at, id, ok := strings.Cut(raw, "_")
	if !ok {
		return store.XPCursor{}, errors.New("cursor has no separator")
	}
	micros, err := strconv.ParseInt(at, 10, 64)
	if err != nil {
		return store.XPCursor{}, err
	}
	parsed, err := uuid.Parse(id)
	if err != nil {
		return store.XPCursor{}, err
	}
	return store.XPCursor{CreatedAt: time.UnixMicro(micros), ID: parsed}, nil
}

// CheckDiscordCommunityGuild returns an error when the bot cannot see the
// community server. Discord answers 404 for a server the bot is not in, and a
// member read maps that to "not a member", so every Discord quest claim would
// refuse the player and none would report it.
func (app *App) CheckDiscordCommunityGuild(ctx context.Context) error {
	if app.DiscordCommunityGuildID == "" || app.discordAdmin == nil {
		return nil
	}
	guilds, err := app.discordAdmin.BotGuilds(ctx)
	if err != nil {
		return fmt.Errorf("discord quest: list the bot's servers: %w", err)
	}
	for _, g := range guilds {
		if g.ID == app.DiscordCommunityGuildID {
			return nil
		}
	}
	return fmt.Errorf("discord quest: the bot is not in community server %s, so every Discord quest claim is refused", app.DiscordCommunityGuildID)
}
