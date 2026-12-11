package config

import (
	"os"
	"path/filepath"
	"testing"
)

// writeSecretsFile writes a minimal secrets.yaml doc to a temp file and
// returns its path.
func writeSecretsFile(t *testing.T, contents string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "secrets.yaml")
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("failed to write test fixture: %v", err)
	}
	return path
}

const validSecretsYAML = `
gateway_signer_private_key: "0xdeadbeef"
privy_verification_key: "verify-key"
privy_app_secret: "app-secret"
coingecko_api_key: "cg-key"
test_verification_key: "test-verify-key"
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "ws://localhost:8545"
admin_keys: "alice:key1,bob:key2"
discord_bot_token: "discord-token"
cloudflare_analytics_token: "cloudflare-token"
`

// TestLoadSecretsConfig_ParsesFlatDoc documents that secrets.yaml is a flat,
// unsectioned file — every server mounts only its own secrets,
// so there's no testnet/mainnet selection.
func TestLoadSecretsConfig_ParsesFlatDoc(t *testing.T) {
	path := writeSecretsFile(t, validSecretsYAML)

	cfg := LoadSecretsConfig(path)
	if cfg.GatewaySignerPrivateKey != "0xdeadbeef" {
		t.Errorf("GatewaySignerPrivateKey = %q, want 0xdeadbeef", cfg.GatewaySignerPrivateKey)
	}
	if cfg.PrivyVerificationKey != "verify-key" {
		t.Errorf("PrivyVerificationKey = %q, want verify-key", cfg.PrivyVerificationKey)
	}
	if cfg.PrivyAppSecret != "app-secret" {
		t.Errorf("PrivyAppSecret = %q, want app-secret", cfg.PrivyAppSecret)
	}
	if cfg.CoinGeckoAPIKey != "cg-key" {
		t.Errorf("CoinGeckoAPIKey = %q, want cg-key", cfg.CoinGeckoAPIKey)
	}
	if cfg.TestVerificationKey != "test-verify-key" {
		t.Errorf("TestVerificationKey = %q, want test-verify-key", cfg.TestVerificationKey)
	}
	if cfg.GatewayRPCURL != "http://localhost:8545" {
		t.Errorf("GatewayRPCURL = %q, want http://localhost:8545", cfg.GatewayRPCURL)
	}
	if cfg.GatewayWSRPCURL != "ws://localhost:8545" {
		t.Errorf("GatewayWSRPCURL = %q, want ws://localhost:8545", cfg.GatewayWSRPCURL)
	}
	if cfg.AdminKeys != "alice:key1,bob:key2" {
		t.Errorf("AdminKeys = %q, want alice:key1,bob:key2", cfg.AdminKeys)
	}
	if cfg.DiscordBotToken != "discord-token" {
		t.Errorf("DiscordBotToken = %q, want discord-token", cfg.DiscordBotToken)
	}
	if cfg.CloudflareAnalyticsToken != "cloudflare-token" {
		t.Errorf("CloudflareAnalyticsToken = %q, want cloudflare-token", cfg.CloudflareAnalyticsToken)
	}
}

// TestLoadSecretsConfig_OptionalFieldsCanBeEmpty documents that the optional
// fields (signer key, app secret, test verification key) accept an empty
// value without panicking.
func TestLoadSecretsConfig_OptionalFieldsCanBeEmpty(t *testing.T) {
	path := writeSecretsFile(t, `
privy_verification_key: "verify-key"
coingecko_api_key: "cg-key"
gateway_rpc_url: "http://localhost:8545"
`)
	cfg := LoadSecretsConfig(path)
	if cfg.GatewaySignerPrivateKey != "" {
		t.Errorf("GatewaySignerPrivateKey = %q, want empty", cfg.GatewaySignerPrivateKey)
	}
	if cfg.PrivyAppSecret != "" {
		t.Errorf("PrivyAppSecret = %q, want empty", cfg.PrivyAppSecret)
	}
	if cfg.TestVerificationKey != "" {
		t.Errorf("TestVerificationKey = %q, want empty", cfg.TestVerificationKey)
	}
	if cfg.GatewayWSRPCURL != "" {
		t.Errorf("GatewayWSRPCURL = %q, want empty", cfg.GatewayWSRPCURL)
	}
}

// TestSecretsConfigPath_EnvOverride documents the SECRETS_CONFIG_PATH
// override and the compose file-secret default mount point.
func TestSecretsConfigPath_EnvOverride(t *testing.T) {
	t.Setenv("SECRETS_CONFIG_PATH", "")
	if got := secretsConfigPath(); got != defaultSecretsConfigPath {
		t.Errorf("secretsConfigPath() with unset override = %q, want default %q", got, defaultSecretsConfigPath)
	}

	t.Setenv("SECRETS_CONFIG_PATH", "/custom/secrets.yaml")
	if got := secretsConfigPath(); got != "/custom/secrets.yaml" {
		t.Errorf("secretsConfigPath() with override = %q, want /custom/secrets.yaml", got)
	}
}
