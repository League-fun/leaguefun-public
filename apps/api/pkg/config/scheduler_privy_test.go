package config

import (
	"os"
	"path/filepath"
	"testing"
)

// validSchedulerConfigYAML is a minimal config/config.yaml sufficient to pass
// LoadScheduler's non-Privy required-field checks (matches the shape
// validConfigYAML in app_config_test.go uses, trimmed to what LoadScheduler
// actually needs at non-production APP_ENV).
const validSchedulerConfigYAML = `
contract:
  gateway_contract_address: "0xTestContract"
leagues:
  matchmaking_interval: 12h
privy:
  app_id: "test-app-id"
  client_id: "test-client-id"
`

// baseSchedulerEnv sets every env var / override LoadScheduler hard-requires
// besides Privy: POSTGRES_HOST/POSTGRES_USER (loadDatabase), GATEWAY_WS_RPC_URL
// (scheduler-only hard requirement), plus the APP_CONFIG_PATH/
// SECRETS_CONFIG_PATH overrides pointing at temp fixture files.
func baseSchedulerEnv(t *testing.T, configPath, secretsPath string) {
	t.Helper()
	// "test" (dev-mode): these fixtures model a local/test boot with Privy
	// halves missing. Under the fail-closed APP_ENV guard an
	// empty APP_ENV resolves to production-strict, whose placeholder guard
	// correctly refuses a boot with privy_app_id unfilled — that path is
	// covered by TestLoadConfig_PlaceholderGuardFailsClosedOnAppEnv.
	t.Setenv("APP_ENV", "test")
	t.Setenv("APP_CONFIG_PATH", configPath)
	t.Setenv("SECRETS_CONFIG_PATH", secretsPath)
	t.Setenv("POSTGRES_HOST", "db")
	t.Setenv("POSTGRES_USER", "root")
	t.Setenv("GATEWAY_WS_RPC_URL", "ws://localhost:8545")
}

// TestLoadScheduler_PrivyConfigured documents that LoadScheduler populates
// cfg.Privy from the same appCfg/secrets values api.go's LoadAPI reads, and
// that PrivyConfigured() reports true once both are present.
func TestLoadScheduler_PrivyConfigured(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(configPath, []byte(validSchedulerConfigYAML), 0o600); err != nil {
		t.Fatalf("failed to write config fixture: %v", err)
	}
	secretsPath := filepath.Join(dir, "secrets.yaml")
	secretsYAML := `
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "ws://localhost:8545"
coingecko_api_key: "cg-key"
privy_app_secret: "test-app-secret"
`
	if err := os.WriteFile(secretsPath, []byte(secretsYAML), 0o600); err != nil {
		t.Fatalf("failed to write secrets fixture: %v", err)
	}

	baseSchedulerEnv(t, configPath, secretsPath)

	cfg := LoadScheduler()

	if cfg.Database.Pool != DefaultSchedulerPool() {
		t.Errorf("Database.Pool = %+v, want the scheduler default", cfg.Database.Pool)
	}
	if cfg.Privy.AppID != "test-app-id" {
		t.Errorf("Privy.AppID = %q, want test-app-id", cfg.Privy.AppID)
	}
	if cfg.Privy.AppSecret != "test-app-secret" {
		t.Errorf("Privy.AppSecret = %q, want test-app-secret", cfg.Privy.AppSecret)
	}
	if cfg.Privy.VerificationKey != "" || cfg.Privy.TestVerificationKey != "" {
		t.Errorf("scheduler Privy should never carry VerificationKey/TestVerificationKey, got %+v", cfg.Privy)
	}
	if !cfg.PrivyConfigured() {
		t.Error("PrivyConfigured() = false, want true when both AppID and AppSecret are present")
	}
}

// TestLoadScheduler_PrivyUnconfigured documents the core behavior: when
// either Privy value is empty, LoadScheduler does NOT panic — it returns a
// config with an empty Privy field, detectable via PrivyConfigured() == false.
func TestLoadScheduler_PrivyUnconfigured(t *testing.T) {
	cases := map[string]string{
		"missing privy_app_secret": `
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "ws://localhost:8545"
coingecko_api_key: "cg-key"
`,
		"blank privy_app_secret": `
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "ws://localhost:8545"
coingecko_api_key: "cg-key"
privy_app_secret: ""
`,
	}

	for name, secretsYAML := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			configPath := filepath.Join(dir, "config.yaml")
			if err := os.WriteFile(configPath, []byte(validSchedulerConfigYAML), 0o600); err != nil {
				t.Fatalf("failed to write config fixture: %v", err)
			}
			secretsPath := filepath.Join(dir, "secrets.yaml")
			if err := os.WriteFile(secretsPath, []byte(secretsYAML), 0o600); err != nil {
				t.Fatalf("failed to write secrets fixture: %v", err)
			}

			baseSchedulerEnv(t, configPath, secretsPath)

			// Must NOT panic — this is the entire point.
			cfg := LoadScheduler()

			if cfg.Privy.AppSecret != "" {
				t.Errorf("Privy.AppSecret = %q, want empty", cfg.Privy.AppSecret)
			}
			if cfg.PrivyConfigured() {
				t.Error("PrivyConfigured() = true, want false when AppSecret is empty")
			}
		})
	}
}

// TestLoadScheduler_PrivyUnconfigured_MissingAppID documents the same
// non-panicking behavior when app_id (from config.yaml, not secrets.yaml) is
// the missing half.
func TestLoadScheduler_PrivyUnconfigured_MissingAppID(t *testing.T) {
	dir := t.TempDir()
	configYAML := `
contract:
  gateway_contract_address: "0xTestContract"
leagues:
  matchmaking_interval: 12h
privy:
  client_id: "test-client-id"
`
	configPath := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(configPath, []byte(configYAML), 0o600); err != nil {
		t.Fatalf("failed to write config fixture: %v", err)
	}
	secretsPath := filepath.Join(dir, "secrets.yaml")
	secretsYAML := `
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "ws://localhost:8545"
coingecko_api_key: "cg-key"
privy_app_secret: "test-app-secret"
`
	if err := os.WriteFile(secretsPath, []byte(secretsYAML), 0o600); err != nil {
		t.Fatalf("failed to write secrets fixture: %v", err)
	}

	baseSchedulerEnv(t, configPath, secretsPath)

	cfg := LoadScheduler()

	if cfg.Privy.AppID != "" {
		t.Errorf("Privy.AppID = %q, want empty", cfg.Privy.AppID)
	}
	if cfg.PrivyConfigured() {
		t.Error("PrivyConfigured() = true, want false when AppID is empty")
	}
}

// TestLoadScheduler_WalletResolutionDryRun documents the features.
// wallet_resolution_dry_run wiring: absent => false (resolve for real),
// explicit true => true.
func TestLoadScheduler_WalletResolutionDryRun(t *testing.T) {
	secretsYAML := `
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "ws://localhost:8545"
coingecko_api_key: "cg-key"
privy_app_secret: "test-app-secret"
`

	t.Run("absent defaults to false", func(t *testing.T) {
		dir := t.TempDir()
		configPath := filepath.Join(dir, "config.yaml")
		if err := os.WriteFile(configPath, []byte(validSchedulerConfigYAML), 0o600); err != nil {
			t.Fatalf("failed to write config fixture: %v", err)
		}
		secretsPath := filepath.Join(dir, "secrets.yaml")
		if err := os.WriteFile(secretsPath, []byte(secretsYAML), 0o600); err != nil {
			t.Fatalf("failed to write secrets fixture: %v", err)
		}
		baseSchedulerEnv(t, configPath, secretsPath)

		cfg := LoadScheduler()
		if cfg.WalletResolutionDryRun {
			t.Error("WalletResolutionDryRun = true, want false when the key is absent")
		}
	})

	t.Run("explicit true enables dry run", func(t *testing.T) {
		dir := t.TempDir()
		configYAML := validSchedulerConfigYAML + "features:\n  wallet_resolution_dry_run: true\n"
		configPath := filepath.Join(dir, "config.yaml")
		if err := os.WriteFile(configPath, []byte(configYAML), 0o600); err != nil {
			t.Fatalf("failed to write config fixture: %v", err)
		}
		secretsPath := filepath.Join(dir, "secrets.yaml")
		if err := os.WriteFile(secretsPath, []byte(secretsYAML), 0o600); err != nil {
			t.Fatalf("failed to write secrets fixture: %v", err)
		}
		baseSchedulerEnv(t, configPath, secretsPath)

		cfg := LoadScheduler()
		if !cfg.WalletResolutionDryRun {
			t.Error("WalletResolutionDryRun = false, want true when features.wallet_resolution_dry_run: true")
		}
	})
}
