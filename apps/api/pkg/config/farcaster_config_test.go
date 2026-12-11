package config

import "testing"

// TestLoadConfig_FarcasterAPIBaseURL pins the YAML key the wallet-ownership
// check reads. A typo'd tag would silently fall back to the default host.
func TestLoadConfig_FarcasterAPIBaseURL(t *testing.T) {
	base := `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`

	t.Run("set", func(t *testing.T) {
		appCfg, _ := LoadConfig("production", writeConfigFile(t, base+"farcaster:\n  api_base_url: https://fc.example.com\n"))
		if appCfg.FarcasterAPIBaseURL != "https://fc.example.com" {
			t.Errorf("FarcasterAPIBaseURL = %q, want https://fc.example.com", appCfg.FarcasterAPIBaseURL)
		}
	})

	t.Run("absent is empty", func(t *testing.T) {
		appCfg, _ := LoadConfig("production", writeConfigFile(t, base))
		if appCfg.FarcasterAPIBaseURL != "" {
			t.Errorf("FarcasterAPIBaseURL = %q, want empty", appCfg.FarcasterAPIBaseURL)
		}
	})

	t.Run("host-less value panics", func(t *testing.T) {
		defer func() {
			if recover() == nil {
				t.Error("LoadConfig accepted a farcaster.api_base_url with no scheme")
			}
		}()
		LoadConfig("production", writeConfigFile(t, base+"farcaster:\n  api_base_url: api.farcaster.xyz\n"))
	})
}
