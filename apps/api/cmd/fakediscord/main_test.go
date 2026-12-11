package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
)

func controlRequest(t *testing.T, method, url string, body []byte, out any) {
	t.Helper()
	req, err := http.NewRequest(method, url, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.Fatalf("%s %s returned %d", method, url, resp.StatusCode)
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}
}

func TestFakeDiscordRoundTripAndReset(t *testing.T) {
	server := httptest.NewServer(newHandler())
	defer server.Close()
	const guildID = "12345678901234567"
	const roleID = "22345678901234567"
	const channelID = "32345678901234567"
	const userID = "42345678901234567"
	controlRequest(t, http.MethodPut, server.URL+"/_control/guilds/"+guildID, []byte(`{
		"name":"League Guild",
		"roles":[{"id":"`+guildID+`","name":"@everyone","permissions":"19457"},{"id":"`+roleID+`","name":"Captain","permissions":"0"}],
		"channels":[{"id":"`+channelID+`","name":"league","type":0,"permission_overwrites":[{"id":"`+roleID+`","type":0,"allow":"2048","deny":"0"}]}],
		"bot_member":{"user_id":"92345678901234567","roles":["`+roleID+`"]},
		"members":[{"user_id":"`+userID+`","roles":["`+roleID+`"]}]
	}`), nil)

	client := discord.NewClient("test-token", server.URL, time.Second)
	bot, err := client.BotUser(context.Background())
	if err != nil || bot.ID != "92345678901234567" {
		t.Fatalf("bot = %#v, %v", bot, err)
	}
	guilds, err := client.BotGuilds(context.Background())
	if err != nil || len(guilds) != 1 || guilds[0].Name != "League Guild" {
		t.Fatalf("guilds = %#v, %v", guilds, err)
	}
	roles, err := client.GuildRoles(context.Background(), guildID)
	if err != nil || len(roles) != 2 || roles[1].ID != roleID || roles[0].Permissions != "19457" {
		t.Fatalf("roles = %#v, %v", roles, err)
	}
	channels, err := client.GuildChannels(context.Background(), guildID)
	if err != nil || len(channels) != 1 || channels[0].ID != channelID || len(channels[0].PermissionOverwrites) != 1 {
		t.Fatalf("channels = %#v, %v", channels, err)
	}
	botMember, err := client.GuildMember(context.Background(), guildID, bot.ID)
	if err != nil || botMember.UserID != bot.ID || len(botMember.Roles) != 1 {
		t.Fatalf("bot member = %#v, %v", botMember, err)
	}
	member, err := client.GuildMember(context.Background(), guildID, userID)
	if err != nil || member.UserID != userID || len(member.Roles) != 1 {
		t.Fatalf("member = %#v, %v", member, err)
	}
	controlRequest(t, http.MethodPost, server.URL+"/_control/guilds/"+guildID+"/member-error", nil, nil)
	if _, err := client.GuildMember(context.Background(), guildID, userID); err != discord.ErrUnavailable {
		t.Fatalf("member failure = %v, want unavailable", err)
	}
	controlRequest(t, http.MethodDelete, server.URL+"/_control/guilds/"+guildID+"/member-error", nil, nil)

	_, err = client.PostMessage(context.Background(), channelID, discord.Message{
		Content: "hello",
		Embed:   discord.Embed{Title: "League"},
		Button:  discord.LinkButton{Label: "Open", URL: "https://league.fun"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var messages []map[string]any
	controlRequest(t, http.MethodGet, server.URL+"/_control/messages?channel_id="+channelID, nil, &messages)
	if len(messages) != 1 || messages[0]["content"] != "hello" {
		t.Fatalf("messages = %#v", messages)
	}

	controlRequest(t, http.MethodPost, server.URL+"/_control/reset", nil, nil)
	controlRequest(t, http.MethodGet, server.URL+"/_control/messages?channel_id="+channelID, nil, &messages)
	if len(messages) != 0 {
		t.Fatalf("messages after reset = %#v", messages)
	}
	guilds, err = client.BotGuilds(context.Background())
	if err != nil || len(guilds) != 0 {
		t.Fatalf("guilds after reset = %#v, %v", guilds, err)
	}
}

func TestFakeDiscordRefusesAGetWithABody(t *testing.T) {
	server := httptest.NewServer(newHandler())
	defer server.Close()

	req, err := http.NewRequest(http.MethodGet, server.URL+"/users/@me/guilds", bytes.NewReader([]byte("null")))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET with a body returned %d, want 400", resp.StatusCode)
	}

	client := discord.NewClient("token", server.URL, time.Second)
	if _, err := client.BotGuilds(context.Background()); err != nil {
		t.Fatalf("BotGuilds against the fake: %v", err)
	}
}
