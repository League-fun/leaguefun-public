package handlers

import (
	"context"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
)

type botGuilds struct {
	discordAdmin
	ids []string
}

func (b botGuilds) BotGuilds(context.Context) ([]discord.Guild, error) {
	out := make([]discord.Guild, len(b.ids))
	for i, id := range b.ids {
		out[i] = discord.Guild{ID: id}
	}
	return out, nil
}

func TestCheckDiscordCommunityGuild(t *testing.T) {
	in := &App{discordAdmin: botGuilds{ids: []string{"1", "1501898244110946414"}}, DiscordCommunityGuildID: "1501898244110946414"}
	if err := in.CheckDiscordCommunityGuild(context.Background()); err != nil {
		t.Fatalf("bot in the server: %v", err)
	}
	out := &App{discordAdmin: botGuilds{ids: []string{"1"}}, DiscordCommunityGuildID: "1501898244110946414"}
	if err := out.CheckDiscordCommunityGuild(context.Background()); err == nil {
		t.Fatal("bot outside the server: no error, want one")
	}
	if err := (&App{}).CheckDiscordCommunityGuild(context.Background()); err != nil {
		t.Fatalf("no server configured: %v", err)
	}
}
