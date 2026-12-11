package config

import (
	"fmt"
	"strings"
	"testing"
)

const discordConfigFixture = `
contract:
  gateway_contract_address: "0xMainnetContract"
  gateway_chain_id: "8453"
privy:
  app_id: "app-id"
  client_id: "client-id"
leagues:
  matchmaking_interval: 12h
`

func TestDiscordDefaults(t *testing.T) {
	path := writeConfigFile(t, discordConfigFixture)
	cfg, _ := LoadConfig("development", path)
	if cfg.Discord.APIBaseURL != DefaultDiscordAPIBaseURL {
		t.Fatalf("API base URL = %q, want %q", cfg.Discord.APIBaseURL, DefaultDiscordAPIBaseURL)
	}
	if cfg.Discord.MinAccountAgeDays != 30 {
		t.Fatalf("minimum account age = %d, want 30", cfg.Discord.MinAccountAgeDays)
	}
}

func TestDiscordCommunityGuildID(t *testing.T) {
	path := writeConfigFile(t, discordConfigFixture+`
discord:
  community_guild_id: " 100000000000000001 "
`)
	cfg, _ := LoadConfig("development", path)
	if got := loadDiscord(cfg.Discord, "").CommunityGuildID; got != "100000000000000001" {
		t.Fatalf("community guild ID = %q", got)
	}
}

func TestDiscordProductionRefusesNonDefaultBaseURL(t *testing.T) {
	path := writeConfigFile(t, discordConfigFixture+`
discord:
  api_base_url: "http://fake-discord:8090"
`)
	defer func() {
		r := recover()
		if r == nil {
			t.Fatal("production config accepted a non-default Discord API base URL")
		}
		if msg := fmt.Sprint(r); !strings.Contains(msg, "discord.api_base_url") {
			t.Fatalf("panic %q does not name discord.api_base_url", msg)
		}
	}()
	LoadConfig("production", path)
}

func TestDiscordEnabledNeedsTokenAndAppID(t *testing.T) {
	for _, tc := range []struct {
		name    string
		config  Discord
		enabled bool
	}{
		{name: "neither"},
		{name: "token only", config: Discord{BotToken: "token"}},
		{name: "app ID only", config: Discord{AppID: "app-id"}},
		{name: "both", config: Discord{AppID: "app-id", BotToken: "token"}, enabled: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.config.Enabled(); got != tc.enabled {
				t.Fatalf("Enabled() = %v, want %v", got, tc.enabled)
			}
		})
	}
}
