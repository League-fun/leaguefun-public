package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/gin-gonic/gin"
)

type fakeAdminDiscord struct {
	guilds        []discord.Guild
	roles         []discord.Role
	channels      []discord.Channel
	botUser       discord.User
	member        discord.Member
	invite        string
	inviteChannel string
	err           error
}

func (f *fakeAdminDiscord) BotGuilds(context.Context) ([]discord.Guild, error) {
	return f.guilds, f.err
}
func (f *fakeAdminDiscord) BotUser(context.Context) (discord.User, error) {
	if f.botUser.ID == "" {
		return discord.User{ID: "92345678901234567"}, f.err
	}
	return f.botUser, f.err
}
func (f *fakeAdminDiscord) GuildRoles(context.Context, string) ([]discord.Role, error) {
	return f.roles, f.err
}
func (f *fakeAdminDiscord) GuildChannels(context.Context, string) ([]discord.Channel, error) {
	return f.channels, f.err
}
func (f *fakeAdminDiscord) GuildMember(context.Context, string, string) (discord.Member, error) {
	if f.member.UserID == "" {
		return discord.Member{UserID: "92345678901234567"}, f.err
	}
	return f.member, f.err
}
func (f *fakeAdminDiscord) CreateInvite(_ context.Context, channelID string) (string, error) {
	f.inviteChannel = channelID
	return f.invite, f.err
}

func adminDiscordRouter(app *App) *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/admin/discord/invite-url", app.HandleAdminDiscordInviteURL)
	router.GET("/admin/discord/guilds", app.HandleAdminDiscordGuilds)
	router.GET("/admin/discord/guilds/:id/roles", app.HandleAdminDiscordRoles)
	router.GET("/admin/discord/guilds/:id/channels", app.HandleAdminDiscordChannels)
	return router
}

func TestAdminDiscordEndpoints(t *testing.T) {
	fake := &fakeAdminDiscord{
		guilds: []discord.Guild{{ID: "12345678901234567", Name: "League"}},
		roles: []discord.Role{
			{ID: "12345678901234567", Name: "@everyone", Permissions: "19457"},
			{ID: "22345678901234567", Name: "Captain"},
			{ID: "32345678901234567", Name: "Bot", Managed: true},
		},
		channels: []discord.Channel{
			{ID: "42345678901234567", Name: "league", Type: 0},
			{ID: "52345678901234567", Name: "news", Type: 5},
			{ID: "62345678901234567", Name: "voice", Type: 2},
		},
	}
	app := &App{}
	app.ConfigureDiscord(fake, "discord-app", 30, true)
	router := adminDiscordRouter(app)

	tests := []struct {
		path  string
		check func(t *testing.T, body []byte)
	}{
		{path: "/admin/discord/invite-url", check: func(t *testing.T, body []byte) {
			var got map[string]string
			_ = json.Unmarshal(body, &got)
			want := "https://discord.com/oauth2/authorize?client_id=discord-app&scope=bot&permissions=19457"
			if got["url"] != want {
				t.Fatalf("url = %q, want %q", got["url"], want)
			}
		}},
		{path: "/admin/discord/guilds", check: func(t *testing.T, body []byte) {
			var got []discord.Guild
			_ = json.Unmarshal(body, &got)
			if len(got) != 1 {
				t.Fatalf("guilds = %#v", got)
			}
		}},
		{path: "/admin/discord/guilds/12345678901234567/roles", check: func(t *testing.T, body []byte) {
			var got []discord.Role
			_ = json.Unmarshal(body, &got)
			if len(got) != 1 || got[0].Name != "Captain" {
				t.Fatalf("roles = %#v", got)
			}
		}},
		{path: "/admin/discord/guilds/12345678901234567/channels", check: func(t *testing.T, body []byte) {
			var got []discord.Channel
			_ = json.Unmarshal(body, &got)
			if len(got) != 2 {
				t.Fatalf("channels = %#v", got)
			}
		}},
	}
	for _, tc := range tests {
		t.Run(tc.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, tc.path, nil))
			if w.Code != http.StatusOK {
				t.Fatalf("status = %d body=%s", w.Code, w.Body.String())
			}
			tc.check(t, w.Body.Bytes())
		})
	}
}

func TestAdminDiscordEndpointsRefuseUnconfigured(t *testing.T) {
	w := httptest.NewRecorder()
	adminDiscordRouter(&App{}).ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/admin/discord/guilds", nil))
	if w.Code != http.StatusServiceUnavailable || w.Body.String() != `{"error":"discord_unconfigured"}` {
		t.Fatalf("response = %d %s", w.Code, w.Body.String())
	}
}

func TestResolveDiscordGate(t *testing.T) {
	fake := &fakeAdminDiscord{
		guilds:   []discord.Guild{{ID: "12345678901234567", Name: "League"}},
		roles:    []discord.Role{{ID: "12345678901234567", Name: "@everyone", Permissions: "19457"}, {ID: "22345678901234567", Name: "Captain"}},
		channels: []discord.Channel{{ID: "32345678901234567", Name: "league", Type: 0}},
		invite:   "https://discord.gg/test",
	}
	app := &App{}
	app.ConfigureDiscord(fake, "discord-app", 30, true)
	channelID := "32345678901234567"
	gate, err := app.resolveDiscordGate(context.Background(), &discordGateBody{
		GuildID: "12345678901234567", RoleIDs: []string{"22345678901234567"}, ChannelID: &channelID,
	})
	if err != nil || gate.GuildName != "League" || len(gate.RoleNames) != 1 || gate.InviteURL == nil {
		t.Fatalf("gate = %#v, err = %v", gate, err)
	}

	for _, tc := range []struct {
		name string
		app  *App
		body *discordGateBody
	}{
		{name: "bot unconfigured", app: &App{}, body: &discordGateBody{GuildID: "12345678901234567"}},
		{name: "Privy unconfigured", app: func() *App { a := &App{}; a.ConfigureDiscord(fake, "discord-app", 30, false); return a }(), body: &discordGateBody{GuildID: "12345678901234567"}},
		{name: "guild missing", app: app, body: &discordGateBody{GuildID: "99999999999999999"}},
		{name: "role missing", app: app, body: &discordGateBody{GuildID: "12345678901234567", RoleIDs: []string{"99999999999999999"}}},
		{name: "channel missing", app: app, body: &discordGateBody{GuildID: "12345678901234567", ChannelID: func() *string { v := "99999999999999999"; return &v }()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := tc.app.resolveDiscordGate(context.Background(), tc.body); err == nil {
				t.Fatal("expected refusal")
			}
		})
	}
	fake.err = errors.New("Discord down")
	if _, err := app.resolveDiscordGate(context.Background(), &discordGateBody{GuildID: "12345678901234567"}); err == nil {
		t.Fatal("expected Discord error")
	}
}

func TestAdminDiscordChannelsRequirePostingPermissions(t *testing.T) {
	guildID := "12345678901234567"
	fake := &fakeAdminDiscord{
		guilds: []discord.Guild{{ID: guildID, Name: "League"}},
		roles:  []discord.Role{{ID: guildID, Name: "@everyone", Permissions: "19457"}},
		channels: []discord.Channel{
			{ID: "32345678901234567", Name: "allowed", Type: 0},
			{ID: "42345678901234567", Name: "blocked", Type: 0, PermissionOverwrites: []discord.PermissionOverwrite{{ID: guildID, Type: 0, Deny: "2048"}}},
		},
	}
	app := &App{}
	app.ConfigureDiscord(fake, "discord-app", 30, true)
	w := httptest.NewRecorder()
	adminDiscordRouter(app).ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/admin/discord/guilds/"+guildID+"/channels", nil))
	var channels []discord.Channel
	_ = json.Unmarshal(w.Body.Bytes(), &channels)
	if w.Code != http.StatusOK || len(channels) != 1 || channels[0].Name != "allowed" {
		t.Fatalf("response = %d %#v", w.Code, channels)
	}
}

func TestResolveDiscordGateKeepsNullChannelAndUsesInviteCapableChannel(t *testing.T) {
	guildID := "12345678901234567"
	inviteChannel := "32345678901234567"
	fake := &fakeAdminDiscord{
		guilds:   []discord.Guild{{ID: guildID, Name: "League"}},
		roles:    []discord.Role{{ID: guildID, Name: "@everyone", Permissions: "1025"}},
		channels: []discord.Channel{{ID: inviteChannel, Name: "welcome", Type: 0}},
		invite:   "https://discord.gg/test",
	}
	app := &App{}
	app.ConfigureDiscord(fake, "discord-app", 30, true)
	gate, err := app.resolveDiscordGate(context.Background(), &discordGateBody{GuildID: guildID})
	if err != nil || gate.ChannelID != nil || fake.inviteChannel != inviteChannel {
		t.Fatalf("gate = %#v, invite channel = %q, err = %v", gate, fake.inviteChannel, err)
	}
}

func TestResolveDiscordGateRefusesChannelWithoutPostingPermissions(t *testing.T) {
	guildID := "12345678901234567"
	channelID := "32345678901234567"
	fake := &fakeAdminDiscord{
		guilds:   []discord.Guild{{ID: guildID, Name: "League"}},
		roles:    []discord.Role{{ID: guildID, Name: "@everyone", Permissions: "1025"}},
		channels: []discord.Channel{{ID: channelID, Name: "welcome", Type: 0}},
	}
	app := &App{}
	app.ConfigureDiscord(fake, "discord-app", 30, true)
	_, err := app.resolveDiscordGate(context.Background(), &discordGateBody{GuildID: guildID, ChannelID: &channelID})
	if err == nil || !strings.Contains(err.Error(), "View Channel, Send Messages, and Embed Links") {
		t.Fatalf("error = %v", err)
	}
}

func TestApplyDiscordGateRefusesLegacySettlement(t *testing.T) {
	fake := &fakeAdminDiscord{
		guilds:   []discord.Guild{{ID: "12345678901234567", Name: "League"}},
		channels: []discord.Channel{{ID: "32345678901234567", Name: "league", Type: 0}},
	}
	app := &App{}
	app.ConfigureDiscord(fake, "discord-app", 30, true)
	app.ConfigureChains(ChainConfig{BaseDeployment: "base", BaseMerkle: false, BaseMerklePublishing: false})
	job := models.ScheduledJob{DeploymentID: "base"}
	err := app.applyDiscordGate(context.Background(), &job, discordGateField{
		Set: true, Value: &discordGateBody{GuildID: "12345678901234567"},
	}, true)
	if err == nil {
		t.Fatal("legacy settlement accepted a Discord gate")
	}
}
