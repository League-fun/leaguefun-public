package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
)

// writeConfigFile writes a config.yaml doc to a temp file and returns its
// path.
func writeConfigFile(t *testing.T, contents string) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("failed to write test fixture: %v", err)
	}
	return path
}

// validConfigYAML is a fully populated config/config.yaml document,
// grouped one level deep by concern — contract/leagues/privy/dev — no
// local/testnet/mainnet wrapper.
const validConfigYAML = `
contract:
  gateway_contract_address: "0xMainnetContract"
  gateway_address: "0xMainnetContract"
  token_address: "0xMainnetToken"
  gateway_chain_id: "8453"
  gateway_token_decimals: 6
  gateway_voucher_validity_seconds: 300
leagues:
  matchmaking_interval: 12h
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
dev:
  dev_api: false
cors:
  allowed_origins: ["https://league.fun", "http://localhost:*"]
`

// TestLoadConfig_SuccessfulLoad documents the flat, single-file
// shape: all app config and scheduler tuning fields populate from one
// config/config.yaml with no section selection.
func TestLoadConfig_SuccessfulLoad(t *testing.T) {
	path := writeConfigFile(t, validConfigYAML)

	appCfg, tuning := LoadConfig("production", path)

	if appCfg.GatewayContractAddress != "0xMainnetContract" {
		t.Errorf("GatewayContractAddress = %q, want 0xMainnetContract", appCfg.GatewayContractAddress)
	}
	if appCfg.GatewayAddress != "0xMainnetContract" {
		t.Errorf("GatewayAddress = %q, want 0xMainnetContract", appCfg.GatewayAddress)
	}
	if appCfg.TokenAddress != "0xMainnetToken" {
		t.Errorf("TokenAddress = %q, want 0xMainnetToken", appCfg.TokenAddress)
	}
	if appCfg.ChainID != "8453" {
		t.Errorf("ChainID = %q, want 8453", appCfg.ChainID)
	}
	if appCfg.TokenDecimals != 6 {
		t.Errorf("TokenDecimals = %d, want 6", appCfg.TokenDecimals)
	}
	if appCfg.VoucherValiditySeconds != 300 {
		t.Errorf("VoucherValiditySeconds = %d, want 300", appCfg.VoucherValiditySeconds)
	}
	if appCfg.PrivyAppID != "mainnet-app-id" || appCfg.PrivyClientID != "mainnet-client-id" {
		t.Errorf("Privy ids = %q/%q, want mainnet-app-id/mainnet-client-id", appCfg.PrivyAppID, appCfg.PrivyClientID)
	}
	if appCfg.DevAPI {
		t.Errorf("DevAPI = %v, want false", appCfg.DevAPI)
	}
	wantOrigins := []string{"https://league.fun", "http://localhost:*"}
	if len(appCfg.AllowedOrigins) != len(wantOrigins) {
		t.Fatalf("AllowedOrigins = %v, want %v", appCfg.AllowedOrigins, wantOrigins)
	}
	for i, want := range wantOrigins {
		if appCfg.AllowedOrigins[i] != want {
			t.Errorf("AllowedOrigins[%d] = %q, want %q", i, appCfg.AllowedOrigins[i], want)
		}
	}

	if tuning.MatchmakingInterval != 12*time.Hour {
		t.Errorf("MatchmakingInterval = %v, want 12h", tuning.MatchmakingInterval)
	}
}

// TestLoadConfig_AbsentCorsSection documents that a config.yaml with no
// `cors:` key yields an empty AllowedOrigins rather than panicking at this
// layer — the boot-time empty-allowlist policy (panic in production, warn
// otherwise) lives in api/main.go, not here.
func TestLoadConfig_AbsentCorsSection(t *testing.T) {
	path := writeConfigFile(t, `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`)
	appCfg, _ := LoadConfig("production", path)
	if len(appCfg.AllowedOrigins) != 0 {
		t.Errorf("AllowedOrigins = %v, want empty when cors: is absent", appCfg.AllowedOrigins)
	}
}

// TestLoadConfig_PreviousGatewayAddresses covers the previous_gateway_addresses
// key. The ABSENT case is the important one: an empty lineage means no row is
// ever classified "stranded" and no drift alarm is ever muted.
func TestLoadConfig_PreviousGatewayAddresses(t *testing.T) {
	t.Run("absent yields empty", func(t *testing.T) {
		// validConfigYAML omits previous_gateway_addresses.
		appCfg, _ := LoadConfig("production", writeConfigFile(t, validConfigYAML))
		if len(appCfg.PreviousGatewayAddresses) != 0 {
			t.Errorf("PreviousGatewayAddresses = %v, want empty when the key is absent", appCfg.PreviousGatewayAddresses)
		}
	})

	t.Run("declared lineage is parsed in order", func(t *testing.T) {
		path := writeConfigFile(t, `
contract:
  gateway_contract_address: "0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7"
  previous_gateway_addresses:
    - "0x9eb13b37a67A922A804539e56E712F739Bc88bfC"
    - "0xc5a4a9E86670e4D3b03e030a6247E16015b26B86"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`)
		appCfg, _ := LoadConfig("production", path)
		want := []string{
			"0x9eb13b37a67A922A804539e56E712F739Bc88bfC",
			"0xc5a4a9E86670e4D3b03e030a6247E16015b26B86",
		}
		if len(appCfg.PreviousGatewayAddresses) != len(want) {
			t.Fatalf("PreviousGatewayAddresses = %v, want %v", appCfg.PreviousGatewayAddresses, want)
		}
		// LoadConfig carries the raw values; normalization (lowercase/validate)
		// happens in loadGateway — see TestNormalizePreviousGatewayAddresses.
		for i := range want {
			if appCfg.PreviousGatewayAddresses[i] != want[i] {
				t.Errorf("PreviousGatewayAddresses[%d] = %q, want %q", i, appCfg.PreviousGatewayAddresses[i], want[i])
			}
		}
	})

	t.Run("explicit empty list yields empty", func(t *testing.T) {
		path := writeConfigFile(t, `
contract:
  gateway_contract_address: "0xMainnetContract"
  previous_gateway_addresses: []
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`)
		appCfg, _ := LoadConfig("production", path)
		if len(appCfg.PreviousGatewayAddresses) != 0 {
			t.Errorf("PreviousGatewayAddresses = %v, want empty for an explicit []", appCfg.PreviousGatewayAddresses)
		}
	})
}

// A missing or unparseable config.yaml or secrets.yaml stops the boot. A
// silent fallback to defaults or zero-value secrets would run unauthenticated
// or with no signer.
func TestLoaders_PanicOnMissingOrMalformedFile(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "does-not-exist.yaml")
	badConfig := writeConfigFile(t, "not: [valid: yaml")
	badSecrets := writeSecretsFile(t, "not: [valid: yaml")
	for _, tc := range []struct {
		name string
		load func()
	}{
		{"LoadConfig_MissingFilePanics", func() { LoadConfig("production", missing) }},
		{"LoadConfig_MalformedYAMLPanics", func() { LoadConfig("production", badConfig) }},
		{"LoadSecretsConfig_MissingFilePanics", func() { LoadSecretsConfig(missing) }},
		{"LoadSecretsConfig_MalformedYAMLPanics", func() { LoadSecretsConfig(badSecrets) }},
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: did not panic", tc.name)
				}
			}()
			tc.load()
		}()
	}
}

// TestLoadConfig_ProductionPlaceholderPanics documents the migration safety
// net: a config.yaml still holding the "REPLACE_ME" migration
// placeholder (or a blank required field) must refuse to boot under
// APP_ENV=production rather than silently running with an unfilled
// credential.
func TestLoadConfig_ProductionPlaceholderPanics(t *testing.T) {
	cases := map[string]string{
		"placeholder privy_app_id": `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "REPLACE_ME"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`,
		"blank gateway_contract_address": `
contract:
  gateway_contract_address: ""
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`,
	}
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			path := writeConfigFile(t, doc)
			defer func() {
				if r := recover(); r == nil {
					t.Errorf("LoadConfig did not panic for case %q", name)
				}
			}()
			LoadConfig("production", path)
		})
	}
}

// TestLoadConfig_PlaceholderGuardFailsClosedOnAppEnv documents the
// fail-closed placeholder guard: a REPLACE_ME required field must panic for
// ANY APP_ENV that resolves to production — including an unset ("") value
// and the near-miss "prod" typo an exact `== "production"` check would let
// through — while an exact dev value
// ("local") still boots green with the placeholder intact.
func TestLoadConfig_PlaceholderGuardFailsClosedOnAppEnv(t *testing.T) {
	const placeholderDoc = `
contract:
  gateway_contract_address: "REPLACE_ME"
privy:
  app_id: "REPLACE_ME"
  client_id: "REPLACE_ME"
leagues:
  matchmaking_interval: 4h
`
	for _, appEnv := range []string{"", "prod", "production"} {
		t.Run(fmt.Sprintf("panics_appenv=%q", appEnv), func(t *testing.T) {
			path := writeConfigFile(t, placeholderDoc)
			defer func() {
				if r := recover(); r == nil {
					t.Errorf("LoadConfig(%q) did not panic for REPLACE_ME required fields", appEnv)
				}
			}()
			LoadConfig(appEnv, path)
		})
	}

	t.Run("local_stays_green", func(t *testing.T) {
		path := writeConfigFile(t, placeholderDoc)
		appCfg, _ := LoadConfig("local", path)
		if appCfg.GatewayContractAddress != "REPLACE_ME" {
			t.Errorf("GatewayContractAddress = %q, want REPLACE_ME (unfilled but dev-mode)", appCfg.GatewayContractAddress)
		}
	})
}

// TestLoadConfig_NonProductionIgnoresPlaceholder documents that the
// production placeholder guard only applies under APP_ENV=production —
// non-production boots (local dev, test server) are never expected to hold
// real mainnet credentials, and there's no section to fall back to any more.
func TestLoadConfig_NonProductionIgnoresPlaceholder(t *testing.T) {
	path := writeConfigFile(t, `
contract:
  gateway_contract_address: "REPLACE_ME"
privy:
  app_id: "REPLACE_ME"
  client_id: "REPLACE_ME"
leagues:
  matchmaking_interval: 4h
`)
	appCfg, _ := LoadConfig("local", path)
	if appCfg.GatewayContractAddress != "REPLACE_ME" {
		t.Errorf("GatewayContractAddress = %q, want REPLACE_ME (unfilled but non-production)", appCfg.GatewayContractAddress)
	}
}

// TestLoadConfig_ProductionPlaceholderPanicMessageListsFields documents that
// the panic message identifies which required fields are unfilled.
func TestLoadConfig_ProductionPlaceholderPanicMessageListsFields(t *testing.T) {
	path := writeConfigFile(t, `
contract:
  gateway_contract_address: ""
privy:
  app_id: "REPLACE_ME"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`)
	defer func() {
		r := recover()
		if r == nil {
			t.Fatal("LoadConfig did not panic; want panic for unfilled required fields")
		}
		msg := fmt.Sprintf("%v", r)
		for _, want := range []string{"gateway_contract_address", "privy_app_id"} {
			if !strings.Contains(msg, want) {
				t.Errorf("panic message %q does not mention %s", msg, want)
			}
		}
	}()
	LoadConfig("production", path)
}

// TestLoadConfig_InvalidDurationPanics documents that an unparseable or
// non-positive scheduler tuning duration field panics rather than silently
// defaulting.
func TestLoadConfig_InvalidDurationPanics(t *testing.T) {
	cases := map[string]string{
		"unparseable": `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: not-a-duration
`,
		"zero": `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 0h
`,
		"missing": `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
`,
	}
	for name, doc := range cases {
		t.Run(name, func(t *testing.T) {
			path := writeConfigFile(t, doc)
			defer func() {
				if r := recover(); r == nil {
					t.Errorf("LoadConfig did not panic for invalid duration case %q", name)
				}
			}()
			LoadConfig("production", path)
		})
	}
}

// TestConfigPath_EnvOverride documents the APP_CONFIG_PATH override.
func TestConfigPath_EnvOverride(t *testing.T) {
	t.Setenv("APP_CONFIG_PATH", "")
	if got := configPath(); got != defaultConfigPath {
		t.Errorf("configPath() with unset override = %q, want default %q", got, defaultConfigPath)
	}

	t.Setenv("APP_CONFIG_PATH", "/custom/config.yaml")
	if got := configPath(); got != "/custom/config.yaml" {
		t.Errorf("configPath() with override = %q, want /custom/config.yaml", got)
	}
}

// TestLoadConfig_CoinGeckoPlan covers the tier selector for the single
// `coingecko_api_key` secret. The key format cannot reveal its own tier, so a
// wrong/typo'd plan here is the one way to silently 400 every price call —
// hence the invalid case must panic rather than default.
func TestLoadConfig_CoinGeckoPlan(t *testing.T) {
	base := `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`

	t.Run("pro", func(t *testing.T) {
		appCfg, _ := LoadConfig("production", writeConfigFile(t, base+"coingecko:\n  plan: pro\n"))
		if appCfg.CoinGeckoPlan != coingecko.PlanPro {
			t.Errorf("CoinGeckoPlan = %q, want %q", appCfg.CoinGeckoPlan, coingecko.PlanPro)
		}
	})

	t.Run("demo", func(t *testing.T) {
		appCfg, _ := LoadConfig("production", writeConfigFile(t, base+"coingecko:\n  plan: demo\n"))
		if appCfg.CoinGeckoPlan != coingecko.PlanDemo {
			t.Errorf("CoinGeckoPlan = %q, want %q", appCfg.CoinGeckoPlan, coingecko.PlanDemo)
		}
	})

	// An absent group keeps the pre-flag behavior: the free tier.
	t.Run("absent section defaults to demo", func(t *testing.T) {
		appCfg, _ := LoadConfig("production", writeConfigFile(t, base))
		if appCfg.CoinGeckoPlan != coingecko.PlanDemo {
			t.Errorf("CoinGeckoPlan = %q, want %q when coingecko: is absent", appCfg.CoinGeckoPlan, coingecko.PlanDemo)
		}
	})

	t.Run("invalid plan panics", func(t *testing.T) {
		defer func() {
			if r := recover(); r == nil {
				t.Errorf("LoadConfig did not panic for an invalid coingecko.plan")
			}
		}()
		LoadConfig("production", writeConfigFile(t, base+"coingecko:\n  plan: prod\n"))
	})
}

// TestLoadConfig_AdminTOTPIssuer pins the wire this field actually travels on.
//
// The handler tests inject the issuer straight into NewAdminAuth and never touch
// YAML, so they cannot see a typo'd `yaml:"totp_issuer"` tag or a missing
// assignment in the AppConfig builder. Either would leave AdminTOTPIssuer empty,
// the handler would substitute DefaultTOTPIssuer, and a deployment would quietly
// share production's authenticator label — the exact failure the field exists to
// prevent, with deploy/$ENV/config.yaml looking correctly set the whole time.
func TestLoadConfig_AdminTOTPIssuer(t *testing.T) {
	const body = `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
`

	t.Run("set", func(t *testing.T) {
		path := writeConfigFile(t, body+"admin:\n  totp_issuer: \"League.fun Admin (test)\"\n")
		appCfg, _ := LoadConfig("production", path)
		if got := appCfg.AdminTOTPIssuer; got != "League.fun Admin (test)" {
			t.Errorf("AdminTOTPIssuer = %q, want %q", got, "League.fun Admin (test)")
		}
	})

	// Absent and blank both mean "use the default", which api/handlers applies —
	// this layer carries the empty string rather than filling it in, so that the
	// default lives next to its single use and pkg/config stays a carrier.
	t.Run("absent", func(t *testing.T) {
		path := writeConfigFile(t, body)
		appCfg, _ := LoadConfig("production", path)
		if got := appCfg.AdminTOTPIssuer; got != "" {
			t.Errorf("AdminTOTPIssuer = %q, want empty when admin: is absent", got)
		}
	})

	t.Run("blank is trimmed to empty", func(t *testing.T) {
		path := writeConfigFile(t, body+"admin:\n  totp_issuer: \"   \"\n")
		appCfg, _ := LoadConfig("production", path)
		if got := appCfg.AdminTOTPIssuer; got != "" {
			t.Errorf("AdminTOTPIssuer = %q, want empty when totp_issuer is whitespace", got)
		}
	})
}
