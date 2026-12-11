package handlers_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/gin-gonic/gin"
)

type scheduleDiscord struct{}

func (scheduleDiscord) BotUser(context.Context) (discord.User, error) {
	return discord.User{ID: "92345678901234567"}, nil
}

func (scheduleDiscord) BotGuilds(context.Context) ([]discord.Guild, error) {
	return []discord.Guild{{ID: "12345678901234567", Name: "League Guild"}}, nil
}
func (scheduleDiscord) GuildRoles(context.Context, string) ([]discord.Role, error) {
	return []discord.Role{{ID: "12345678901234567", Name: "@everyone", Permissions: "19457"}, {ID: "22345678901234567", Name: "Captain"}}, nil
}
func (scheduleDiscord) GuildChannels(context.Context, string) ([]discord.Channel, error) {
	return []discord.Channel{{ID: "32345678901234567", Name: "league", Type: 0}}, nil
}
func (scheduleDiscord) GuildMember(context.Context, string, string) (discord.Member, error) {
	return discord.Member{UserID: "92345678901234567"}, nil
}
func (scheduleDiscord) CreateInvite(context.Context, string) (string, error) {
	return "https://discord.gg/league", nil
}

func newDiscordScheduleEngine(fs *fakeScheduleStore) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	app.ConfigureChains(testChainConfig())
	app.ConfigureDiscord(scheduleDiscord{}, "discord-app", 30, true)
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)
	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.POST("/schedules", app.HandleAdminCreateSchedule)
	admin.PATCH("/schedules/:id", app.HandleAdminUpdateSchedule)
	admin.POST("/leagues", app.HandleAdminCreateOneOffLeague)
	return engine
}

func discordGateRequest() map[string]any {
	return map[string]any{
		"guild_id":   "12345678901234567",
		"role_ids":   []string{"22345678901234567"},
		"channel_id": "32345678901234567",
	}
}

func assertStoredDiscordGate(t *testing.T, jobGuildID, jobGuildName *string, roleNames []string, channelID, inviteURL *string, unlisted bool) {
	t.Helper()
	if jobGuildID == nil || *jobGuildID != "12345678901234567" || jobGuildName == nil || *jobGuildName != "League Guild" {
		t.Fatalf("stored guild = %v %v", jobGuildID, jobGuildName)
	}
	if len(roleNames) != 1 || roleNames[0] != "Captain" {
		t.Fatalf("stored role names = %v", roleNames)
	}
	if channelID == nil || *channelID != "32345678901234567" || inviteURL == nil || *inviteURL != "https://discord.gg/league" {
		t.Fatalf("stored channel/invite = %v %v", channelID, inviteURL)
	}
	if !unlisted {
		t.Fatal("unlisted was not stored")
	}
}

func TestAdminCreateScheduleStoresDiscordGateAndUnlisted(t *testing.T) {
	fs := newScheduleStore()
	request := body("Discord Weekly", 108, "discord", false)
	request["discord_gate"] = discordGateRequest()
	request["unlisted"] = true
	rec := send(newDiscordScheduleEngine(fs), http.MethodPost, "/admin/schedules", request)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	job := fs.scheduleRepo.created
	assertStoredDiscordGate(t, job.DiscordGuildID, job.DiscordGuildName, job.DiscordRoleNames, job.DiscordChannelID, job.DiscordInviteURL, job.Unlisted)
}

func TestAdminCreateOneOffStoresDiscordGateAndUnlisted(t *testing.T) {
	fs := newScheduleStore()
	request := map[string]any{
		"name": "Discord Special", "enrollment_seconds": 3600, "league_seconds": 7200, "round_seconds": 1800,
		"entry_fee_cents": 0, "sponsor_amount_cents": 1000, "coin_pool_size": 20,
		"winner_share_bps": 3000, "payout_alpha_bps": 6500, "fixed_prize_split_bps": []int{},
		"discord_gate": discordGateRequest(), "unlisted": true,
	}
	rec := send(newDiscordScheduleEngine(fs), http.MethodPost, "/admin/leagues", request)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	job := fs.scheduleRepo.created
	assertStoredDiscordGate(t, job.DiscordGuildID, job.DiscordGuildName, job.DiscordRoleNames, job.DiscordChannelID, job.DiscordInviteURL, job.Unlisted)
}

func TestAdminScheduleRequiresDiscordGateField(t *testing.T) {
	fs := newScheduleStore()
	request := body("Missing Gate Field", 108, "discord", false)
	delete(request, "discord_gate")
	rec := send(newDiscordScheduleEngine(fs), http.MethodPost, "/admin/schedules", request)
	if rec.Code != http.StatusBadRequest || fs.scheduleRepo.created != nil {
		t.Fatalf("status=%d created=%v body=%s", rec.Code, fs.scheduleRepo.created, rec.Body.String())
	}
}
