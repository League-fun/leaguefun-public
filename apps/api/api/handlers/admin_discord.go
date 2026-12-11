package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/gin-gonic/gin"
)

type discordAdmin interface {
	discordMembers
	BotUser(ctx context.Context) (discord.User, error)
	BotGuilds(ctx context.Context) ([]discord.Guild, error)
	GuildRoles(ctx context.Context, guildID string) ([]discord.Role, error)
	GuildChannels(ctx context.Context, guildID string) ([]discord.Channel, error)
	CreateInvite(ctx context.Context, channelID string) (string, error)
}

type discordGateBody struct {
	GuildID   string   `json:"guild_id"`
	RoleIDs   []string `json:"role_ids"`
	ChannelID *string  `json:"channel_id"`
}

type discordGateField struct {
	Set   bool
	Value *discordGateBody
}

func (f *discordGateField) UnmarshalJSON(data []byte) error {
	f.Set = true
	if string(data) == "null" {
		f.Value = nil
		return nil
	}
	var value discordGateBody
	if err := json.Unmarshal(data, &value); err != nil {
		return err
	}
	f.Value = &value
	return nil
}

type resolvedDiscordGate struct {
	GuildID   string
	GuildName string
	RoleIDs   []string
	RoleNames []string
	ChannelID *string
	InviteURL *string
}

type adminDiscordGateView struct {
	GuildID   string   `json:"guild_id"`
	GuildName string   `json:"guild_name"`
	RoleIDs   []string `json:"role_ids"`
	RoleNames []string `json:"role_names"`
	ChannelID *string  `json:"channel_id"`
	InviteURL *string  `json:"invite_url"`
}

func (app *App) ConfigureDiscord(client discordAdmin, appID string, minAccountAgeDays int, privyConfigured bool) {
	app.discordAdmin = client
	app.discordAppID = appID
	app.discordPrivyConfigured = privyConfigured
	app.ConfigureDiscordEligibility(client, minAccountAgeDays)
}

func (app *App) discordEnabled() bool {
	return app.discordAdmin != nil && app.discordAppID != ""
}

func (app *App) requireAdminDiscord(c *gin.Context) bool {
	if app.discordEnabled() {
		return true
	}
	c.JSON(http.StatusServiceUnavailable, gin.H{"error": "discord_unconfigured"})
	return false
}

func (app *App) HandleAdminDiscordInviteURL(c *gin.Context) {
	if !app.requireAdminDiscord(c) {
		return
	}
	appID := url.QueryEscape(app.discordAppID)
	c.JSON(http.StatusOK, gin.H{"url": "https://discord.com/oauth2/authorize?client_id=" + appID + "&scope=bot&permissions=19457"})
}

func (app *App) HandleAdminDiscordGuilds(c *gin.Context) {
	if !app.requireAdminDiscord(c) {
		return
	}
	guilds, err := app.discordAdmin.BotGuilds(c.Request.Context())
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "discord_unavailable"})
		return
	}
	c.JSON(http.StatusOK, guilds)
}

func (app *App) HandleAdminDiscordRoles(c *gin.Context) {
	if !app.requireAdminDiscord(c) {
		return
	}
	roles, err := app.discordAdmin.GuildRoles(c.Request.Context(), c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "discord_unavailable"})
		return
	}
	out := make([]discord.Role, 0, len(roles))
	for _, role := range roles {
		if role.ID != c.Param("id") && role.Name != "@everyone" && !role.Managed {
			out = append(out, role)
		}
	}
	c.JSON(http.StatusOK, out)
}

func (app *App) HandleAdminDiscordChannels(c *gin.Context) {
	if !app.requireAdminDiscord(c) {
		return
	}
	access, err := app.discordBotAccess(c.Request.Context(), c.Param("id"))
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "discord_unavailable"})
		return
	}
	channels, err := permittedDiscordChannels(access, discord.PermissionViewChannel|discord.PermissionSendMessages|discord.PermissionEmbedLinks)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "discord_unavailable"})
		return
	}
	c.JSON(http.StatusOK, channels)
}

type discordBotGuildAccess struct {
	guildID  string
	roles    []discord.Role
	channels []discord.Channel
	member   discord.Member
}

func (app *App) discordBotAccess(ctx context.Context, guildID string) (discordBotGuildAccess, error) {
	user, err := app.discordAdmin.BotUser(ctx)
	if err != nil {
		return discordBotGuildAccess{}, fmt.Errorf("read Discord bot user: %w", err)
	}
	roles, err := app.discordAdmin.GuildRoles(ctx, guildID)
	if err != nil {
		return discordBotGuildAccess{}, fmt.Errorf("read Discord roles: %w", err)
	}
	channels, err := app.discordAdmin.GuildChannels(ctx, guildID)
	if err != nil {
		return discordBotGuildAccess{}, fmt.Errorf("read Discord channels: %w", err)
	}
	member, err := app.discordAdmin.GuildMember(ctx, guildID, user.ID)
	if err != nil {
		return discordBotGuildAccess{}, fmt.Errorf("read Discord bot member: %w", err)
	}
	return discordBotGuildAccess{guildID: guildID, roles: roles, channels: channels, member: member}, nil
}

func permittedDiscordChannels(access discordBotGuildAccess, required uint64) ([]discord.Channel, error) {
	out := make([]discord.Channel, 0, len(access.channels))
	for _, channel := range access.channels {
		if channel.Type == 0 || channel.Type == 5 {
			permissions, err := discord.EffectivePermissions(access.guildID, access.roles, access.member, channel)
			if err != nil {
				return nil, err
			}
			if discord.HasPermissions(permissions, required) {
				channel.PermissionOverwrites = nil
				out = append(out, channel)
			}
		}
	}
	return out, nil
}

func (app *App) resolveDiscordGate(ctx context.Context, body *discordGateBody) (resolvedDiscordGate, error) {
	if !app.discordEnabled() {
		return resolvedDiscordGate{}, fmt.Errorf("Discord bot is not configured")
	}
	if !app.discordPrivyConfigured {
		return resolvedDiscordGate{}, fmt.Errorf("Privy app secret is required for a Discord gate")
	}
	guilds, err := app.discordAdmin.BotGuilds(ctx)
	if err != nil {
		return resolvedDiscordGate{}, fmt.Errorf("read Discord guilds: %w", err)
	}
	var guild *discord.Guild
	for i := range guilds {
		if guilds[i].ID == body.GuildID {
			guild = &guilds[i]
			break
		}
	}
	if guild == nil {
		return resolvedDiscordGate{}, fmt.Errorf("the bot is not in that Discord server")
	}
	gate := resolvedDiscordGate{GuildID: guild.ID, GuildName: guild.Name, RoleIDs: append([]string{}, body.RoleIDs...)}
	access, err := app.discordBotAccess(ctx, body.GuildID)
	if err != nil {
		return resolvedDiscordGate{}, err
	}
	if len(body.RoleIDs) > 0 {
		byID := make(map[string]discord.Role, len(access.roles))
		for _, role := range access.roles {
			if !role.Managed && role.ID != body.GuildID && role.Name != "@everyone" {
				byID[role.ID] = role
			}
		}
		for _, id := range body.RoleIDs {
			role, ok := byID[id]
			if !ok {
				return resolvedDiscordGate{}, fmt.Errorf("Discord role %q is not available", id)
			}
			gate.RoleNames = append(gate.RoleNames, role.Name)
		}
	}
	postChannels, err := permittedDiscordChannels(access, discord.PermissionViewChannel|discord.PermissionSendMessages|discord.PermissionEmbedLinks)
	if err != nil {
		return resolvedDiscordGate{}, fmt.Errorf("calculate Discord channel permissions: %w", err)
	}
	var inviteChannelID string
	if body.ChannelID != nil {
		for _, channel := range postChannels {
			if channel.ID == *body.ChannelID {
				inviteChannelID = channel.ID
				break
			}
		}
		if inviteChannelID == "" {
			return resolvedDiscordGate{}, fmt.Errorf("Discord channel %q requires View Channel, Send Messages, and Embed Links", *body.ChannelID)
		}
	} else {
		inviteChannels, err := permittedDiscordChannels(access, discord.PermissionViewChannel|discord.PermissionCreateInstantInvite)
		if err != nil {
			return resolvedDiscordGate{}, fmt.Errorf("calculate Discord invite permissions: %w", err)
		}
		if len(inviteChannels) == 0 {
			return resolvedDiscordGate{}, fmt.Errorf("the Discord server has no channel where the bot can create an invite")
		}
		inviteChannelID = inviteChannels[0].ID
	}
	invite, err := app.discordAdmin.CreateInvite(ctx, inviteChannelID)
	if err != nil {
		return resolvedDiscordGate{}, fmt.Errorf("create Discord invite: %w", err)
	}
	if body.ChannelID != nil {
		channelID := *body.ChannelID
		gate.ChannelID = &channelID
	}
	gate.InviteURL = &invite
	return gate, nil
}

func (app *App) applyDiscordGate(ctx context.Context, job *models.ScheduledJob, field discordGateField, required bool) error {
	if required && !field.Set {
		return fmt.Errorf("discord_gate is required; use null to clear it")
	}
	if !field.Set {
		return nil
	}
	if field.Value == nil {
		job.DiscordGuildID = nil
		job.DiscordGuildName = nil
		job.DiscordRoleIDs = pgarray.StringArray{}
		job.DiscordRoleNames = pgarray.StringArray{}
		job.DiscordChannelID = nil
		job.DiscordInviteURL = nil
		return nil
	}
	if err := app.validateDiscordGateDeployment(job.DeploymentID); err != nil {
		return err
	}
	gate, err := app.resolveDiscordGate(ctx, field.Value)
	if err != nil {
		return err
	}
	job.DiscordGuildID = &gate.GuildID
	job.DiscordGuildName = &gate.GuildName
	job.DiscordRoleIDs = append([]string{}, gate.RoleIDs...)
	job.DiscordRoleNames = append([]string{}, gate.RoleNames...)
	job.DiscordChannelID = gate.ChannelID
	job.DiscordInviteURL = gate.InviteURL
	return nil
}

func (app *App) validateDiscordGateDeployment(deployment string) error {
	if app.chains == nil {
		return fmt.Errorf("discord_gate requires Merkle settlement")
	}
	if deployment != app.chains.config.BaseDeployment {
		return nil
	}
	if !app.chains.config.BaseMerkle || !app.chains.config.BaseMerklePublishing {
		return fmt.Errorf("discord_gate requires Merkle settlement")
	}
	return nil
}

func discordGateAdminView(guildID, guildName, channelID, inviteURL *string, roleIDs, roleNames []string) *adminDiscordGateView {
	if guildID == nil {
		return nil
	}
	return &adminDiscordGateView{
		GuildID: *guildID, GuildName: textValue(guildName), RoleIDs: append([]string{}, roleIDs...),
		RoleNames: append([]string{}, roleNames...), ChannelID: channelID, InviteURL: inviteURL,
	}
}

func textValue(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
