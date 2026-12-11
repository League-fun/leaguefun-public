package config

import (
	"encoding/base64"
	"fmt"
	"github.com/League-fun/leaguefun/apps/api/pkg/card"
	"log/slog"
	"math/big"
	"os"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
)

// ParseChainID turns config.yaml's `gateway_chain_id` into a chain id. Unset
// defaults to Anvil's 31337; a malformed value panics, because a server that
// cannot say which chain it is on would sign for a network nobody chose.
// Exported so the api and the scheduler resolve the chain identically.
func ParseChainID(raw string) *big.Int {
	if raw == "" {
		raw = "31337"
	}
	// Base 0, so big.Int reads a 0x prefix as hex and plain digits as decimal
	// and both spellings of one chain agree. Base 10 would read "0x2105" as
	// decimal 2105, a different real chain, instead of Base mainnet 8453.
	chainID, ok := new(big.Int).SetString(raw, 0)
	if !ok {
		panic(fmt.Sprintf("invalid gateway_chain_id: %q", raw))
	}
	return chainID
}

// Privy holds Privy authentication configuration.
type Privy struct {
	AppID               string
	AppSecret           string // PRIVY_APP_SECRET — server-API credential (pkg/privy); secret, never logged
	VerificationKey     string
	TestVerificationKey string // optional fallback for automated testing
}

// API is the full configuration for the API service.
type API struct {
	Card card.Options
	Shared
	Privy   Privy
	ChainID *big.Int
	// Chains is config.yaml's chains list, by CAIP-2 chain key.
	Chains          []ChainDisplay
	CoinGeckoAPIKey string
	CoinGeckoPlan   coingecko.Plan // coingecko.plan — which tier CoinGeckoAPIKey belongs to
	// CoinGeckoBaseURL is dev.coingecko_base_url: a local stub host that
	// replaces the tier host from CoinGeckoPlan. Empty outside the e2e stack,
	// and forbidden in production by the hard-guard at the bottom of LoadAPI.
	CoinGeckoBaseURL string
	// FarcasterAPIBaseURL is farcaster.api_base_url. Empty means the public
	// Farcaster client API.
	FarcasterAPIBaseURL string
	TokenDecimals       uint8
	DevAPI              bool
	AppEnv              string    // APP_ENV — resolved fail-closed by ResolveMode
	AllowedOrigins      []string  // CORS allowlist, from config.yaml's cors.allowed_origins
	RateLimit           RateLimit // token-bucket rate limits on sensitive routes
	// AdminKeys maps an admin API key to the admin's display name, parsed
	// fail-closed from ADMIN_KEYS. It gates the /admin surface via RequireAdmin;
	// empty disables that surface, so every /admin request 401s. Key values are
	// never logged.
	AdminKeys map[string]string
	// AdminTOTPEncKey is the decoded 32-byte AES-256-GCM key for admin TOTP
	// seeds (secrets.yaml admin_totp_enc_key, docs/ADMIN_AUTH.md). nil when the
	// secret is unset: the /admin/auth/* login surface answers 503 until the key
	// is provisioned, while the ADMIN_KEYS bearer path keeps working. A
	// set-but-malformed value panics rather than run a partial auth surface.
	AdminTOTPEncKey []byte
	// AdminTOTPIssuer labels this deployment in an operator's authenticator
	// app (config.yaml admin.totp_issuer). May be empty; handlers.NewAdminAuth
	// substitutes its default.
	AdminTOTPIssuer string
	// SentryDSN is config.yaml's sentry_dsn. Empty, the default and the state of
	// every local dev and CI run, leaves error tracking dormant — see
	// pkg/errtrack's package doc for what that guarantees.
	SentryDSN string
	// TwitterAPIIOKey turns on the X follow gate (secrets.yaml
	// twitterapi_io_api_key). Empty leaves it off.
	TwitterAPIIOKey    string
	ReporterLaunchDate time.Time
}

// RateLimit holds token-bucket rate-limit tuning for the sensitive routes:
// per-IP (pre-auth) and per-user (post-auth) budgets. It comes from
// config.yaml's rate_limit: block and is defaulted by LoadAPI.
//
// Every rpm/burst field is tri-state:
//   - 0 or absent: withDefaults applies the built-in default.
//   - a positive value: used as-is.
//   - -1: the limiter is disabled. For local e2e and load runs that would
//     otherwise trip the limits; never set -1 in a real environment.
type RateLimit struct {
	// TrustedProxies is passed verbatim to gin's router.SetTrustedProxies.
	// Empty, the default, trusts no proxy, so c.ClientIP() returns the direct
	// socket peer and an X-Forwarded-For header cannot spoof the per-IP key.
	// Set the CIDRs of a fronting CDN or reverse proxy only when the API sits
	// behind one: otherwise every request collapses to the proxy's IP and
	// per-IP limiting becomes global.
	TrustedProxies []string

	// Per-IP, pre-auth budget, keyed on client IP. A coarse flood cap rather
	// than the primary defense, because a NAT hides many users behind one IP.
	PerIPRPM   int
	PerIPBurst int

	// Per-user, post-auth budget for the money routes (register, join,
	// pro-purchase, create). Keyed on the JWT-derived user id, so it is
	// proxy-immune and carries the real teeth.
	SensitivePerUserRPM   int
	SensitivePerUserBurst int

	// Per-user, post-auth budget for GET /leagues/by-code/:code — the tightest
	// bucket, because that route is the by-code enumeration surface.
	ByCodePerUserRPM   int
	ByCodePerUserBurst int
}

// Built-in rate-limit defaults, applied to any zero/absent rpm/burst field.
const (
	defaultPerIPRPM              = 120
	defaultPerIPBurst            = 60
	defaultSensitivePerUserRPM   = 30
	defaultSensitivePerUserBurst = 10
	defaultByCodePerUserRPM      = 10
	defaultByCodePerUserBurst    = 5
)

// defaultInt returns v, or def when v is 0. A negative v (the -1 "disabled"
// sentinel) passes through so the middleware can turn the limiter off.
func defaultInt(v, def int) int {
	if v == 0 {
		return def
	}
	return v
}

// withDefaults fills zero rpm and burst fields with their built-in defaults.
// An explicit -1 passes through untouched, as does TrustedProxies.
func (r RateLimit) withDefaults() RateLimit {
	return RateLimit{
		TrustedProxies:        r.TrustedProxies,
		PerIPRPM:              defaultInt(r.PerIPRPM, defaultPerIPRPM),
		PerIPBurst:            defaultInt(r.PerIPBurst, defaultPerIPBurst),
		SensitivePerUserRPM:   defaultInt(r.SensitivePerUserRPM, defaultSensitivePerUserRPM),
		SensitivePerUserBurst: defaultInt(r.SensitivePerUserBurst, defaultSensitivePerUserBurst),
		ByCodePerUserRPM:      defaultInt(r.ByCodePerUserRPM, defaultByCodePerUserRPM),
		ByCodePerUserBurst:    defaultInt(r.ByCodePerUserBurst, defaultByCodePerUserBurst),
	}
}

// parseAdminKeys parses the ADMIN_KEYS secret into a map[key]adminName. The
// format is comma-separated "name:key" pairs, split on the first ":", with
// whitespace trimmed around both halves. A malformed token is skipped on its
// own. A duplicate key takes the last occurrence's name; duplicate names are
// allowed because a name is not the lookup key. The returned map is always
// non-nil, so an empty or all-malformed ADMIN_KEYS authenticates nobody rather
// than handing a caller a nil map.
func parseAdminKeys(raw string) map[string]string {
	out := make(map[string]string)
	for _, token := range strings.Split(raw, ",") {
		colon := strings.Index(token, ":")
		if colon < 0 {
			continue
		}
		name := strings.TrimSpace(token[:colon])
		key := strings.TrimSpace(token[colon+1:])
		if name == "" || key == "" {
			continue
		}
		out[key] = name
	}
	return out
}

// parseAdminTOTPEncKey decodes the admin_totp_enc_key secret. Empty yields nil
// and the session-login surface stays 503-disabled. A non-empty value must be
// standard base64 of exactly 32 bytes (AES-256) or this panics, because a
// half-configured auth surface must never boot.
func parseAdminTOTPEncKey(raw string) []byte {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		panic(fmt.Sprintf("admin_totp_enc_key is not valid base64: %v", err))
	}
	if len(key) != 32 {
		panic(fmt.Sprintf("admin_totp_enc_key must decode to 32 bytes (AES-256), got %d", len(key)))
	}
	return key
}

// LoadAPI loads and validates configuration for the API service.
// It panics on missing required values so the service fails fast at startup.
func LoadAPI() *API {
	appEnv := os.Getenv("APP_ENV")

	// Non-secret config is config/config.yaml, one merged per-server file;
	// secrets are config/secrets.yaml, delivered as a Docker Compose file-based
	// secret. The API ignores the scheduler tuning LoadConfig also returns.
	appCfg, _ := LoadConfig(appEnv, configPath())
	secrets := LoadSecretsConfig(secretsConfigPath())

	// Hand every credential to the error-tracking scrubber before any later
	// step here can panic and produce an event carrying one.
	registerSecretsForRedaction(secrets)

	cfg := &API{
		Shared: Shared{
			Database:     loadDatabase(appCfg.dbPools.api),
			Gateway:      loadGateway(secrets, appCfg.GatewayContractAddress, appCfg.PreviousGatewayAddresses, appCfg.VoucherValiditySeconds),
			Discord:      loadDiscord(appCfg.Discord, secrets.DiscordBotToken),
			Push:         loadPush(appCfg.Push.VAPIDPublicKey, secrets.VAPIDPrivateKey, appCfg.Push.Subject),
			Telegram:     loadTelegram(secrets.TelegramBotToken, secrets.TelegramWebhookSecret, appCfg.Telegram.WebhookURL, appCfg.Telegram.WebAppURL),
			Settlement:   loadSettlement(appCfg.settlement, secrets),
			SignerRunway: appCfg.SignerRunway,
		},
	}

	cfg.Privy = Privy{
		AppID:               requireField("privy_app_id", appCfg.PrivyAppID),
		AppSecret:           secrets.PrivyAppSecret,
		VerificationKey:     requireField("privy_verification_key", secrets.PrivyVerificationKey),
		TestVerificationKey: secrets.TestVerificationKey,
	}

	cfg.ChainID = ParseChainID(appCfg.ChainID)
	cfg.Chains = appCfg.Chains
	cfg.Card = loadCard(appCfg.Card, secrets, cfg.ChainID)

	cfg.CoinGeckoAPIKey = secrets.CoinGeckoAPIKey
	cfg.CoinGeckoPlan = appCfg.CoinGeckoPlan
	cfg.CoinGeckoBaseURL = appCfg.CoinGeckoBaseURL
	cfg.FarcasterAPIBaseURL = appCfg.FarcasterAPIBaseURL
	cfg.TwitterAPIIOKey = secrets.TwitterAPIIOKey
	cfg.ReporterLaunchDate = parseReporterLaunchDate(appCfg.reporter.LaunchDate)

	cfg.TokenDecimals = 6
	if appCfg.TokenDecimals != 0 {
		cfg.TokenDecimals = appCfg.TokenDecimals
	}

	cfg.DevAPI = appCfg.DevAPI
	// Default the zero rpm and burst fields here so NewRateLimiters always
	// receives a full budget. An explicit -1 survives withDefaults.
	cfg.RateLimit = appCfg.RateLimit.withDefaults()
	// admin_keys gates the /admin surface. The keys are bearer credentials, so
	// they come from secrets.yaml, which stays out of `docker inspect` and env.
	// Key values are never logged. Empty disables the admin surface, so no
	// production hard-guard is needed.
	cfg.AdminKeys = parseAdminKeys(secrets.AdminKeys)
	// admin_totp_enc_key (docs/ADMIN_AUTH.md): base64 to 32 raw bytes. Unset is
	// allowed and disables session login with a 503; a malformed value panics.
	cfg.AdminTOTPEncKey = parseAdminTOTPEncKey(secrets.AdminTOTPEncKey)
	cfg.AppEnv = appEnv
	// Error tracking (docs/KEYS.md). Not validated and not required: empty is
	// the normal state and leaves pkg/errtrack dormant, and a malformed DSN
	// degrades to dormant with a warning. Observability must never be the reason
	// a money-moving service fails to start.
	cfg.SentryDSN = appCfg.SentryDSN

	// CORS allowlist, from config.yaml's cors.allowed_origins. An empty list is
	// always a misconfiguration; api/main.go panics on it in production.
	cfg.AllowedOrigins = appCfg.AllowedOrigins
	cfg.AdminTOTPIssuer = appCfg.AdminTOTPIssuer

	// APP_ENV resolves to ModeProduction for everything outside an exact-match
	// dev allowlist, so an unset or mistyped value ("prod", "PROD", "") boots
	// the strict mode instead of skipping the guard below. The warning lets an
	// operator tell an intentional production boot from a typo.
	mode := ResolveMode(appEnv)
	slog.Info("runtime mode resolved", "app_env", appEnv, "mode", string(mode))
	if mode == ModeProduction && appEnv != "production" {
		slog.Warn("APP_ENV did not exactly match a known value; defaulting to production-strict mode (dev/mock flags forbidden)",
			"app_env", appEnv, "dev_allowlist", devAppEnvAllowlistString())
	}

	// Dev and mock affordances must never be enabled in production. Fail at boot
	// rather than expose a test-signing key, an open dev API, or mocked pricing
	// and nonces.
	if mode == ModeProduction {
		// The API never acts on ScheduledLeaguesImmediateStart, but it is parsed
		// from the same config.yaml this server runs, so the guard checks it here
		// too rather than assume only a scheduler process can carry it.
		forbidden := forbiddenDevMockFlags(cfg.DevAPI, cfg.Privy.TestVerificationKey, cfg.Gateway.MockNonce, cfg.CoinGeckoBaseURL)
		if appCfg.SchedulerCadenceSet {
			forbidden = append(forbidden, "SCHEDULER_CADENCE")
		}
		if len(forbidden) > 0 {
			panic(forbiddenDevMockPanicMessage(appEnv, forbidden))
		}
		// GATEWAY_CONFIRMATION_BLOCKS=0 disables the reorg confirmation gate,
		// which is safe only on instant-finality dev and test chains.
		if !confirmationBlocksSafeInProduction(mode, cfg.Gateway.ConfirmationBlocks) {
			panic(confirmationBlocksPanicMessage(appEnv))
		}
	}

	return cfg
}
