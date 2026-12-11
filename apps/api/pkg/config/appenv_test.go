package config

import (
	"fmt"
	"strings"
	"testing"
)

// devAllowlistString is the exact dev allowlist rendering the panic/log
// messages use; tests assert it is echoed to the operator.
const devAllowlistString = `{"development","dev","local","test"}`

// TestResolveMode documents the fail-closed APP_ENV → Mode mapping:
// ONLY an exact-match value in the dev allowlist
// {"development","dev","local","test"} resolves to ModeDevelopment. Every
// other value — empty, "prod", case variants, "staging", or a value with
// surrounding whitespace — resolves to ModeProduction. Exact match, no
// ToLower/TrimSpace, so an ops typo fails CLOSED on a real-money service.
func TestResolveMode(t *testing.T) {
	cases := []struct {
		appEnv string
		want   Mode
	}{
		{"", ModeProduction},
		{"production", ModeProduction},
		{"prod", ModeProduction},
		{"PROD", ModeProduction},
		{"Production", ModeProduction},
		{"PRODUCTION", ModeProduction},
		{"staging", ModeProduction},
		{"dev", ModeDevelopment},
		{"DEV", ModeProduction},
		{"development", ModeDevelopment},
		{"Development", ModeProduction},
		{"local", ModeDevelopment},
		{"test", ModeDevelopment},
		{" dev", ModeProduction},
		{"dev ", ModeProduction},
		{"developmentX", ModeProduction},
	}

	var prodCount, devCount int
	for _, tc := range cases {
		t.Run(fmt.Sprintf("appenv=%q", tc.appEnv), func(t *testing.T) {
			got := ResolveMode(tc.appEnv)
			if got != tc.want {
				t.Fatalf("ResolveMode(%q) = %q, want %q", tc.appEnv, got, tc.want)
			}
		})
		switch tc.want {
		case ModeProduction:
			prodCount++
		case ModeDevelopment:
			devCount++
		}
	}

	// Sanity: exactly the four dev/development/local/test values resolve to
	// development; the remaining twelve fall through to production.
	if devCount != 4 {
		t.Errorf("expected exactly 4 ModeDevelopment rows, got %d", devCount)
	}
	if prodCount != 12 {
		t.Errorf("expected exactly 12 ModeProduction rows, got %d", prodCount)
	}
}

// TestForbiddenDevMockFlags documents the shared pure helper: each dev/mock
// flag is reported by its env-var name when set, in a stable order, and the
// scheduler subset (DEV_API + GATEWAY_MOCK_NONCE + COINGECKO_BASE_URL, the
// API-only test key passed empty) is exactly what the scheduler guard checks.
func TestForbiddenDevMockFlags(t *testing.T) {
	cases := []struct {
		name                string
		devAPI              bool
		testVerificationKey string
		mockNonce           string
		coinGeckoBaseURL    string
		want                []string
	}{
		{"none set", false, "", "", "", nil},
		{"dev_api only", true, "", "", "", []string{"DEV_API"}},
		{"test key only", false, "test-key", "", "", []string{"TEST_VERIFICATION_KEY"}},
		{"mock nonce only", false, "", "random", "", []string{"GATEWAY_MOCK_NONCE"}},
		{"coingecko base url only", false, "", "", "http://127.0.0.1:8081/coingecko", []string{"COINGECKO_BASE_URL"}},
		{
			"all four", true, "test-key", "42", "http://stub",
			[]string{"DEV_API", "TEST_VERIFICATION_KEY", "GATEWAY_MOCK_NONCE", "COINGECKO_BASE_URL"},
		},
		{
			"scheduler subset", true, "", "random", "http://stub",
			[]string{"DEV_API", "GATEWAY_MOCK_NONCE", "COINGECKO_BASE_URL"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := forbiddenDevMockFlags(tc.devAPI, tc.testVerificationKey, tc.mockNonce, tc.coinGeckoBaseURL)
			if !equalStrings(got, tc.want) {
				t.Fatalf("forbiddenDevMockFlags(%v,%q,%q,%q) = %v, want %v",
					tc.devAPI, tc.testVerificationKey, tc.mockNonce, tc.coinGeckoBaseURL, got, tc.want)
			}
		})
	}
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// apiGuardConfigYAML is a fully valid, non-placeholder config.yaml for the
// LoadAPI guard test, parameterized on dev_api. Real (non-REPLACE_ME) required
// fields so LoadConfig's own placeholder guard passes and control reaches the
// APP_ENV mode guard under test.
func apiGuardConfigYAML(devAPI bool) string {
	return fmt.Sprintf(`
contract:
  gateway_contract_address: "0xMainnetContract"
  gateway_chain_id: "8453"
privy:
  app_id: "app-id"
  client_id: "client-id"
leagues:
  matchmaking_interval: 12h
dev:
  dev_api: %t
`, devAPI)
}

// apiGuardSecretsYAML carries the secrets LoadAPI hard-requires (privy
// verification key, gateway RPC URL) plus the optional coingecko key.
// Deliberately NO test_verification_key: it would trip the guard on its own
// and mask the dev_api case under test.
const apiGuardSecretsYAML = `
privy_verification_key: "verify-key"
coingecko_api_key: "cg-key"
gateway_rpc_url: "http://localhost:8545"
`

// TestLoadAPI_Guard is the end-to-end fail-closed matrix for the API service
// : with dev_api enabled, APP_ENV ∈ {"", "prod", "PROD",
// "production"} must all REFUSE TO BOOT (the first three are the fail-open
// cases an exact `== "production"` check would allow), while
// "development" boots. A clean config (dev_api:false) under an unset APP_ENV
// still boots — production-strict only blocks when a dev/mock flag is set.
func TestLoadAPI_Guard(t *testing.T) {
	cases := []struct {
		appEnv    string
		devAPI    bool
		wantPanic bool
	}{
		{"", true, true},
		{"prod", true, true},
		{"PROD", true, true},
		{"production", true, true},
		{"development", true, false},
		{"", false, false}, // clean config, unset APP_ENV → production-strict but nothing forbidden → boots
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("appenv=%q_devapi=%t", tc.appEnv, tc.devAPI), func(t *testing.T) {
			configPath := writeConfigFile(t, apiGuardConfigYAML(tc.devAPI))
			secretsPath := writeSecretsFile(t, apiGuardSecretsYAML)
			t.Setenv("APP_ENV", tc.appEnv)
			t.Setenv("APP_CONFIG_PATH", configPath)
			t.Setenv("SECRETS_CONFIG_PATH", secretsPath)
			t.Setenv("POSTGRES_HOST", "db")
			t.Setenv("POSTGRES_USER", "root")
			// Neutralize ambient dev/mock knobs so only dev_api (config) drives
			// the guard.
			t.Setenv("GATEWAY_MOCK_NONCE", "")
			t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")

			if tc.wantPanic {
				defer func() {
					r := recover()
					if r == nil {
						t.Fatalf("LoadAPI did not panic for APP_ENV=%q dev_api=%t", tc.appEnv, tc.devAPI)
					}
					msg := fmt.Sprintf("%v", r)
					if !strings.Contains(msg, "DEV_API") {
						t.Errorf("panic %q does not name the offending flag DEV_API", msg)
					}
					if !strings.Contains(msg, devAllowlistString) {
						t.Errorf("panic %q does not list the dev allowlist %s", msg, devAllowlistString)
					}
				}()
				LoadAPI()
				return
			}
			if cfg := LoadAPI(); cfg == nil {
				t.Fatal("LoadAPI returned nil config")
			}
		})
	}
}

// schedulerGuardConfigYAML is a valid, non-placeholder config.yaml for the
// LoadScheduler guard test. dev_api is false — the scheduler test drives the
// guard through GATEWAY_MOCK_NONCE instead.
const schedulerGuardConfigYAML = `
contract:
  gateway_contract_address: "0xMainnetContract"
  gateway_chain_id: "8453"
privy:
  app_id: "app-id"
  client_id: "client-id"
leagues:
  matchmaking_interval: 12h
dev:
  dev_api: false
`

// schedulerGuardSecretsYAML carries the secrets LoadScheduler hard-requires:
// the coingecko key and a ws:// gateway URL (scheme-checked at scheduler boot).
const schedulerGuardSecretsYAML = `
coingecko_api_key: "cg-key"
gateway_rpc_url: "http://localhost:8545"
gateway_ws_rpc_url: "wss://x"
`

// TestLoadScheduler_Guard mirrors TestLoadAPI_Guard for the scheduler service,
// driving the guard through GATEWAY_MOCK_NONCE: a set mock nonce
// must REFUSE TO BOOT under APP_ENV ∈ {"", "prod", "PROD", "production"} and
// boot under "development"; an unset mock nonce boots even under an unset
// APP_ENV.
func TestLoadScheduler_Guard(t *testing.T) {
	cases := []struct {
		appEnv    string
		mockNonce string
		wantPanic bool
	}{
		{"", "random", true},
		{"prod", "random", true},
		{"PROD", "random", true},
		{"production", "random", true},
		{"development", "random", false},
		{"", "", false}, // clean, unset APP_ENV → production-strict but nothing forbidden → boots
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("appenv=%q_mocknonce=%q", tc.appEnv, tc.mockNonce), func(t *testing.T) {
			configPath := writeConfigFile(t, schedulerGuardConfigYAML)
			secretsPath := writeSecretsFile(t, schedulerGuardSecretsYAML)
			t.Setenv("APP_ENV", tc.appEnv)
			t.Setenv("APP_CONFIG_PATH", configPath)
			t.Setenv("SECRETS_CONFIG_PATH", secretsPath)
			t.Setenv("POSTGRES_HOST", "db")
			t.Setenv("POSTGRES_USER", "root")
			t.Setenv("GATEWAY_MOCK_NONCE", tc.mockNonce)
			t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")

			if tc.wantPanic {
				defer func() {
					r := recover()
					if r == nil {
						t.Fatalf("LoadScheduler did not panic for APP_ENV=%q mock_nonce=%q", tc.appEnv, tc.mockNonce)
					}
					msg := fmt.Sprintf("%v", r)
					if !strings.Contains(msg, "GATEWAY_MOCK_NONCE") {
						t.Errorf("panic %q does not name the offending flag GATEWAY_MOCK_NONCE", msg)
					}
					if !strings.Contains(msg, devAllowlistString) {
						t.Errorf("panic %q does not list the dev allowlist %s", msg, devAllowlistString)
					}
				}()
				LoadScheduler()
				return
			}
			if cfg := LoadScheduler(); cfg == nil {
				t.Fatal("LoadScheduler returned nil config")
			}
		})
	}
}

// coinGeckoStubConfigYAML is a valid, non-placeholder config.yaml whose ONLY
// dev/mock flag is dev.coingecko_base_url — dev_api stays false so the guard
// under test cannot pass for the wrong reason.
func coinGeckoStubConfigYAML(baseURL string) string {
	return fmt.Sprintf(`
contract:
  gateway_contract_address: "0xMainnetContract"
  gateway_chain_id: "8453"
privy:
  app_id: "app-id"
  client_id: "client-id"
leagues:
  matchmaking_interval: 12h
dev:
  dev_api: false
  coingecko_base_url: %q
`, baseURL)
}

// TestLoadGuard_CoinGeckoBaseURL is the fail-closed matrix for
// dev.coingecko_base_url, the host override that makes the e2e suite hermetic
// (scheduler/dev-coingecko.go). It redirects every price and coin-validation
// call, so on a real-money deploy it would mean attacker-chosen prices in
// coin_snapshots — the entire scoring and prize surface. Hence it is a `dev:`
// flag with the same treatment as dev_api: set under any APP_ENV that resolves
// to production (including unset and the "prod"/"PROD" typos), BOTH services
// must refuse to boot; set under "development" they boot; unset they boot
// anywhere.
//
// Both loaders are covered because both construct a CoinGecko client: the API
// validates coins through it, the scheduler snapshots prices through it.
func TestLoadGuard_CoinGeckoBaseURL(t *testing.T) {
	const stub = "http://127.0.0.1:8081/coingecko"
	cases := []struct {
		appEnv    string
		baseURL   string
		wantPanic bool
	}{
		{"", stub, true},
		{"prod", stub, true},
		{"PROD", stub, true},
		{"production", stub, true},
		{"development", stub, false},
		{"", "", false}, // clean config, unset APP_ENV → production-strict but nothing forbidden → boots
	}
	// Each loader reads its own required secrets, so they get their own
	// fixtures; the guard being exercised is identical.
	loaders := []struct {
		name    string
		secrets string
		load    func() bool // returns true if a non-nil config came back
	}{
		{"LoadAPI", apiGuardSecretsYAML, func() bool { return LoadAPI() != nil }},
		{"LoadScheduler", schedulerGuardSecretsYAML, func() bool { return LoadScheduler() != nil }},
	}

	for _, ld := range loaders {
		for _, tc := range cases {
			t.Run(fmt.Sprintf("%s_appenv=%q_baseurl=%q", ld.name, tc.appEnv, tc.baseURL), func(t *testing.T) {
				configPath := writeConfigFile(t, coinGeckoStubConfigYAML(tc.baseURL))
				secretsPath := writeSecretsFile(t, ld.secrets)
				t.Setenv("APP_ENV", tc.appEnv)
				t.Setenv("APP_CONFIG_PATH", configPath)
				t.Setenv("SECRETS_CONFIG_PATH", secretsPath)
				t.Setenv("POSTGRES_HOST", "db")
				t.Setenv("POSTGRES_USER", "root")
				// Neutralize the other dev/mock knobs so only the base URL
				// drives the guard.
				t.Setenv("GATEWAY_MOCK_NONCE", "")
				t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")

				if tc.wantPanic {
					defer func() {
						r := recover()
						if r == nil {
							t.Fatalf("%s did not panic for APP_ENV=%q coingecko_base_url=%q", ld.name, tc.appEnv, tc.baseURL)
						}
						msg := fmt.Sprintf("%v", r)
						if !strings.Contains(msg, "COINGECKO_BASE_URL") {
							t.Errorf("panic %q does not name the offending flag COINGECKO_BASE_URL", msg)
						}
						if !strings.Contains(msg, devAllowlistString) {
							t.Errorf("panic %q does not list the dev allowlist %s", msg, devAllowlistString)
						}
					}()
					ld.load()
					return
				}
				if !ld.load() {
					t.Fatalf("%s returned nil config", ld.name)
				}
			})
		}
	}
}

// TestConfirmationBlocksGuard documents the dedicated fail-closed reorg-depth
// helper: GATEWAY_CONFIRMATION_BLOCKS=0 disables the reorg confirmation gate, so
// it is UNSAFE in ModeProduction (real-money chain) and SAFE in ModeDevelopment
// (instant-finality dev/test chains). Any non-zero depth is safe in either mode.
func TestConfirmationBlocksGuard(t *testing.T) {
	cases := []struct {
		name     string
		mode     Mode
		blocks   uint64
		wantSafe bool
	}{
		{"production zero disables gate", ModeProduction, 0, false},
		{"production one", ModeProduction, 1, true},
		{"production default five", ModeProduction, 5, true},
		{"development zero allowed", ModeDevelopment, 0, true},
		{"development five", ModeDevelopment, 5, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := confirmationBlocksSafeInProduction(tc.mode, tc.blocks); got != tc.wantSafe {
				t.Fatalf("confirmationBlocksSafeInProduction(%q, %d) = %t, want %t",
					tc.mode, tc.blocks, got, tc.wantSafe)
			}
		})
	}
}

// assertConfirmationBlocksPanic recovers the expected boot panic and asserts it
// names GATEWAY_CONFIRMATION_BLOCKS and mentions the safe default (5), so an
// operator who disabled the reorg gate on a real-money deploy is told exactly
// what to fix.
func assertConfirmationBlocksPanic(t *testing.T, loader string, appEnv, blocks string) {
	t.Helper()
	r := recover()
	if r == nil {
		t.Fatalf("%s did not panic for APP_ENV=%q GATEWAY_CONFIRMATION_BLOCKS=%q", loader, appEnv, blocks)
	}
	msg := fmt.Sprintf("%v", r)
	if !strings.Contains(msg, "GATEWAY_CONFIRMATION_BLOCKS") {
		t.Errorf("panic %q does not name GATEWAY_CONFIRMATION_BLOCKS", msg)
	}
	if !strings.Contains(msg, "default 5") {
		t.Errorf("panic %q does not mention the safe default (5)", msg)
	}
}

// TestLoadAPI_ConfirmationBlocksGuard is the end-to-end reorg-gate matrix for
// the API service: a production APP_ENV with
// GATEWAY_CONFIRMATION_BLOCKS=0 must REFUSE TO BOOT (0 disables the reorg
// gate), production with =5 boots, and a dev APP_ENV with =0 boots
// (instant-finality dev/test chains). dev_api is false so only the
// confirmation-blocks guard — not the dev/mock guard — drives the panic.
func TestLoadAPI_ConfirmationBlocksGuard(t *testing.T) {
	cases := []struct {
		appEnv    string
		blocks    string
		wantPanic bool
	}{
		{"production", "0", true},
		{"production", "5", false},
		{"development", "0", false},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("appenv=%q_blocks=%q", tc.appEnv, tc.blocks), func(t *testing.T) {
			configPath := writeConfigFile(t, apiGuardConfigYAML(false))
			secretsPath := writeSecretsFile(t, apiGuardSecretsYAML)
			t.Setenv("APP_ENV", tc.appEnv)
			t.Setenv("APP_CONFIG_PATH", configPath)
			t.Setenv("SECRETS_CONFIG_PATH", secretsPath)
			t.Setenv("POSTGRES_HOST", "db")
			t.Setenv("POSTGRES_USER", "root")
			// Neutralize the dev/mock knob so only GATEWAY_CONFIRMATION_BLOCKS
			// drives this guard.
			t.Setenv("GATEWAY_MOCK_NONCE", "")
			t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", tc.blocks)

			if tc.wantPanic {
				defer assertConfirmationBlocksPanic(t, "LoadAPI", tc.appEnv, tc.blocks)
				LoadAPI()
				return
			}
			if cfg := LoadAPI(); cfg == nil {
				t.Fatal("LoadAPI returned nil config")
			}
		})
	}
}

// TestLoadScheduler_ConfirmationBlocksGuard mirrors the API matrix for the
// scheduler service: production + GATEWAY_CONFIRMATION_BLOCKS=0 refuses to boot,
// production + =5 boots, dev + =0 boots. GATEWAY_MOCK_NONCE is empty so only the
// confirmation-blocks guard drives the panic.
func TestLoadScheduler_ConfirmationBlocksGuard(t *testing.T) {
	cases := []struct {
		appEnv    string
		blocks    string
		wantPanic bool
	}{
		{"production", "0", true},
		{"production", "5", false},
		{"development", "0", false},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("appenv=%q_blocks=%q", tc.appEnv, tc.blocks), func(t *testing.T) {
			configPath := writeConfigFile(t, schedulerGuardConfigYAML)
			secretsPath := writeSecretsFile(t, schedulerGuardSecretsYAML)
			t.Setenv("APP_ENV", tc.appEnv)
			t.Setenv("APP_CONFIG_PATH", configPath)
			t.Setenv("SECRETS_CONFIG_PATH", secretsPath)
			t.Setenv("POSTGRES_HOST", "db")
			t.Setenv("POSTGRES_USER", "root")
			t.Setenv("GATEWAY_MOCK_NONCE", "")
			t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", tc.blocks)

			if tc.wantPanic {
				defer assertConfirmationBlocksPanic(t, "LoadScheduler", tc.appEnv, tc.blocks)
				LoadScheduler()
				return
			}
			if cfg := LoadScheduler(); cfg == nil {
				t.Fatal("LoadScheduler returned nil config")
			}
		})
	}
}
