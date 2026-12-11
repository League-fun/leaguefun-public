package config

import (
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"gopkg.in/yaml.v3"
)

// defaultConfigPath is where each API service looks for the merged
// non-secret config YAML, relative to the process working directory.
// APP_CONFIG_PATH overrides it for local and non-Docker runs.
//
// The file holds one server's values and carries no environment sections: the
// repo ships one Docker image to every server, so a sectioned file baked into
// that image would put every other environment's values (the real Base mainnet
// contract address, say) on every machine. config/config.yaml is therefore
// untracked, gitignored and dockerignored, and delivered per server by a plain
// bind mount. The file itself is the environment.
const defaultConfigPath = "config/config.yaml"

// requireMeConfigPlaceholder marks a config.yaml value a human must fill in
// before a production boot. LoadConfig panics when a required field still
// holds it and APP_ENV resolves to production, rather than boot mainnet on a
// copy-pasted testnet value.
const requireMeConfigPlaceholder = "REPLACE_ME"

// AppConfig holds the non-secret app-level configuration: contract and token
// addresses, chain id, Privy public identifiers, and the dev/mock flags.
type AppConfig struct {
	Card CardConfig
	// SentryDSN (sentry_dsn) is the error-tracking ingest URL for both
	// binaries. Empty means dormant: no client, no transport, no network.
	SentryDSN              string
	GatewayContractAddress string
	// PreviousGatewayAddresses is the operator-declared lineage of retired
	// Gateway proxy addresses for this server
	// (contract.previous_gateway_addresses). Empty on a deployment that has
	// never swapped its proxy. It lives under `contract:` because it is part of
	// the contract identity, and config.example.yaml ships no real values,
	// because the lineage is per-server deployment history.
	PreviousGatewayAddresses []string
	// GatewayAddress is contract.gateway_address, an alias of
	// GATEWAY_CONTRACT_ADDRESS. No Go code reads it; it is here so config.yaml
	// stays the single source for the value the deno suite reads separately.
	GatewayAddress string
	// TokenAddress is contract.token_address, read only by the deno suite. Go
	// does not need it: the contract resolves the payment token on-chain via
	// PaymentToken().
	TokenAddress           string
	ChainID                string
	TokenDecimals          uint8
	VoucherValiditySeconds int64
	PrivyAppID             string
	PrivyClientID          string
	DevAPI                 bool
	// WalletResolutionDryRun (features.wallet_resolution_dry_run) puts the
	// scheduler's wallet-resolution backfill tick in report-only mode: it still
	// runs ListUnresolvedDue and logs the per-bucket summary, but never calls
	// ResolveNow and writes nothing. Default false resolves for real. A product
	// flag, so it lives under `features:` and not `dev:`.
	WalletResolutionDryRun bool
	// AdminTOTPIssuer (admin.totp_issuer) is the label an operator's
	// authenticator app shows for this deployment. Empty means "use the
	// default", which handlers.NewAdminAuth applies, so api/handlers keeps not
	// importing this package for it.
	//
	// It must differ per environment. The issuer and the admin's email are all
	// an authenticator shows, so two deployments sharing one issuer produce two
	// indistinguishable entries, and picking the wrong one costs a 401 plus one
	// of the five attempts per minute that (IP, email) bucket allows.
	//
	// It cannot be derived from APP_ENV: the test box leaves APP_ENV unset so it
	// resolves to production-strict, which would label test "production".
	AdminTOTPIssuer string
	// AllowedOrigins is the CORS allowlist, from cors.allowed_origins. An entry
	// may carry a single `*` wildcard label, which matches exactly one non-empty
	// segment holding no '.' or '/' — see api/middleware/cors.go's matcher.
	AllowedOrigins []string
	// CoinGeckoPlan (coingecko.plan) selects the tier that secrets.yaml's
	// `coingecko_api_key` belongs to. It must be configured, not derived: demo
	// and paid keys are indistinguishable by inspection, yet each works only
	// against its own host and header pair. Absent means demo.
	CoinGeckoPlan coingecko.Plan
	// CoinGeckoBaseURL (dev.coingecko_base_url) replaces the CoinGecko host
	// derived from CoinGeckoPlan. Empty outside the local e2e stack, which
	// points it at the scheduler dev API's canned /coins/markets so the suite
	// does not depend on a third party's rate limiter. It sits under `dev:` and
	// in forbiddenDevMockFlags, so a production boot with it set panics: an
	// arbitrary price host decides every score and prize.
	CoinGeckoBaseURL string
	// SchedulerCadenceSet reports that dev.scheduler_cadence changed a value.
	SchedulerCadenceSet bool
	// FarcasterAPIBaseURL (farcaster.api_base_url) is where the wallet-ownership
	// check reads Farcaster verifications. Empty means farcaster.DefaultBaseURL.
	FarcasterAPIBaseURL string
	// RateLimit carries the raw, un-defaulted rate_limit: block. LoadAPI applies
	// withDefaults before handing it to the middleware; the scheduler ignores it.
	RateLimit RateLimit

	// Push carries the non-secret half of the Web Push identity. Its private
	// counterpart is secrets.yaml's vapid_private_key.
	Push PushConfig

	// Telegram carries the non-secret half of the announcement bot's config:
	// the webhook and web-app URLs. The bot token and webhook secret live in
	// secrets.yaml.
	Telegram TelegramConfig

	Discord DiscordConfig

	// settlement is the raw settlement group. loadSettlement resolves it with
	// the Solana RPC secret.
	settlement settlementConfigDoc
	reporter   reporterConfigDoc
	dbPools    servicePools

	// Chains names each chain on pages and links into its explorer.
	Chains []ChainDisplay

	// SignerRunway grades the Base signer's runway (signer: in config.yaml).
	SignerRunway signerhealth.Thresholds

	// InviteSharedFunders is invites.shared_funders.
	InviteSharedFunders []string

	// RepostPollInterval is repost.poll_interval.
	RepostPollInterval time.Duration
}

// TelegramConfig is the public side of the announcement bot's config.
// pkg/config.Telegram is the resolved view that adds the secrets.
type TelegramConfig struct {
	WebhookURL string
	WebAppURL  string
}

// PushConfig is the public side of the VAPID identity (RFC 8292).
//
// The public key is config, not a secret: every subscribing browser needs it as
// `applicationServerKey`, and GET /notifications/push serves it
// unauthenticated. It lives here rather than in the web build so the API is the
// single source; a stale copy in a deployed bundle produces subscriptions the
// server can never sign for, and the only symptom is pushes nobody receives.
//
// Subject is the RFC 8292 `sub` claim: a mailto: or https: URL a push service
// operator can use to make contact. Push services reject tokens without one, so
// it is required whenever a key is configured.
//
// Both empty, the default and the state of local dev and CI, leaves push
// dormant: no dispatcher is constructed and notifications stay inbox-only.
type PushConfig struct {
	VAPIDPublicKey string
	Subject        string
}

// configFileDoc is the YAML shape of the per-server config/config.yaml,
// grouped one level deep by concern. LoadConfig is the only place that
// unmarshals it. Service loaders build their views from the parsed document.
type configFileDoc struct {
	Card      CardConfig         `yaml:"card"`
	Contract  contractConfigDoc  `yaml:"contract"`
	Leagues   leaguesConfigDoc   `yaml:"leagues"`
	Privy     privyConfigDoc     `yaml:"privy"`
	Dev       devConfigDoc       `yaml:"dev"`
	Features  featuresConfigDoc  `yaml:"features"`
	Cors      corsConfigDoc      `yaml:"cors"`
	CoinGecko coinGeckoConfigDoc `yaml:"coingecko"`
	Farcaster farcasterConfigDoc `yaml:"farcaster"`
	RateLimit rateLimitConfigDoc `yaml:"rate_limit"`
	Push      pushConfigDoc      `yaml:"push"`
	Telegram  telegramConfigDoc  `yaml:"telegram"`
	Discord   discordConfigDoc   `yaml:"discord"`
	Admin     adminConfigDoc     `yaml:"admin"`
	// Settlement configures Merkle settlement: prize files and Solana deployments.
	Settlement settlementConfigDoc `yaml:"settlement"`
	Reporter   reporterConfigDoc   `yaml:"reporter"`
	Database   databaseConfigDoc   `yaml:"database"`
	Chains     []ChainDisplay      `yaml:"chains"`
	Signer     signerConfigDoc     `yaml:"signer"`
	Invites    invitesConfigDoc    `yaml:"invites"`
	Repost     repostConfigDoc     `yaml:"repost"`
	// SentryDSN is the error-tracking ingest URL (docs/KEYS.md).
	//
	// It belongs in this non-secret tier because a DSN is a write-only ingest
	// key, not a read credential; the frontend DSNs ship inside public JS
	// bundles. The deploy pipeline never ships secrets.yaml, so a DSN parked
	// there could only be set by someone with shell access on the box.
	// config.yaml ships on every deploy, so this is a repository variable
	// ({TEST,PROD}_API_SENTRY_DSN) that deploy-api.yml substitutes in.
	SentryDSN string `yaml:"sentry_dsn"`
}

// adminConfigDoc groups non-secret admin-panel settings. The TOTP encryption
// key is a secret and lives in secrets.yaml instead.
type adminConfigDoc struct {
	TOTPIssuer string `yaml:"totp_issuer"`
}

// pushConfigDoc groups the non-secret Web Push identity. It is its own
// top-level group because it is neither a feature flag nor dev-only: it is a
// per-server credential half, set on every environment that wants push.
type pushConfigDoc struct {
	VAPIDPublicKey string `yaml:"vapid_public_key"`
	Subject        string `yaml:"vapid_subject"`
}

// telegramConfigDoc groups the non-secret half of the announcement bot's
// config. The bot token and the webhook secret are bearer credentials and live
// in secrets.yaml, the same split as push's VAPID pair.
type telegramConfigDoc struct {
	// WebhookURL is the full public URL Telegram posts updates to, for example
	// "https://test-api.league.fun/telegram/webhook". The API registers it at
	// every boot through SetWebhook, which is an upsert, so a second environment
	// gets its webhook by deploying rather than by a manual runbook step.
	WebhookURL string `yaml:"webhook_url"`
	// WebAppURL is this deployment's public web origin, for example
	// "https://test.league.fun". It only builds the join link in an
	// announcement. Omit it and announcements send without a link.
	WebAppURL string `yaml:"web_app_url"`
}

// DiscordConfig is the non-secret side of the Discord bot.
type DiscordConfig struct {
	AppID             string
	APIBaseURL        string
	MinAccountAgeDays int
	CommunityGuildID  string
}

type discordConfigDoc struct {
	AppID             string `yaml:"app_id"`
	APIBaseURL        string `yaml:"api_base_url"`
	MinAccountAgeDays int    `yaml:"min_account_age_days"`
	CommunityGuildID  string `yaml:"community_guild_id"`
}

// contractConfigDoc groups the gateway contract and payment-token identity
// fields: addresses, chain id, token decimals, and voucher validity.
type contractConfigDoc struct {
	GatewayContractAddress string `yaml:"gateway_contract_address"`
	// PreviousGatewayAddresses lists the retired Gateway proxy addresses of this
	// server's deployment lineage. Absent on a server that has never swapped its
	// proxy.
	PreviousGatewayAddresses []string `yaml:"previous_gateway_addresses"`
	GatewayAddress           string   `yaml:"gateway_address"`
	TokenAddress             string   `yaml:"token_address"`
	ChainID                  string   `yaml:"gateway_chain_id"`
	TokenDecimals            uint8    `yaml:"gateway_token_decimals"`
	VoucherValiditySeconds   int64    `yaml:"gateway_voucher_validity_seconds"`
}

// leaguesConfigDoc holds what is NOT a property of one schedule.
//
// A scheduled league's calendar, durations, fee, prize ladder and coin pool are
// columns on `scheduled_jobs`, owned by the operator through /admin/schedules.
// What is left here is the round cadence for a league that carries none of its
// own: a custom league, or one older than `leagues.round_duration_ns`.
type leaguesConfigDoc struct {
	MatchmakingInterval string `yaml:"matchmaking_interval"`
}

// privyConfigDoc groups the public Privy dashboard identifiers.
type privyConfigDoc struct {
	AppID    string `yaml:"app_id"`
	ClientID string `yaml:"client_id"`
}

// devConfigDoc groups dev-only affordances that must be false/empty in
// production (enforced by LoadAPI/LoadScheduler's hard-guards).
type devConfigDoc struct {
	DevAPI bool `yaml:"dev_api"`
	// CoinGeckoBaseURL overrides the CoinGecko host for the local e2e stack. It
	// sits here rather than under `coingecko:`, which holds operational config
	// present in production, so that it inherits this group's production
	// hard-guard.
	CoinGeckoBaseURL string `yaml:"coingecko_base_url"`
	// SchedulerCadence shortens the scheduler's payout cadence for the local
	// stack. It is here for this group's production hard-guard.
	SchedulerCadence cadenceDoc `yaml:"scheduler_cadence"`
}

// featuresConfigDoc groups product feature flags: toggles that are safe and
// meaningful to flip in production, unlike the dev-only affordances in
// devConfigDoc. They sit outside `dev:` so they escape its production
// hard-guard.
type featuresConfigDoc struct {
	WalletResolutionDryRun bool `yaml:"wallet_resolution_dry_run"`
}

// corsConfigDoc groups the CORS origin allowlist. `cors:` is its own top-level
// group, neither `dev:` nor `features:`, because a correct allowlist is
// required operational config in every environment; an empty one is always a
// misconfiguration, which api/main.go's boot guard reports.
type corsConfigDoc struct {
	AllowedOrigins []string `yaml:"allowed_origins"`
}

// coinGeckoConfigDoc groups the CoinGecko tier selector. Its own top-level
// group rather than a `features:` toggle, because it is required operational
// config that has to match whichever key the server's secrets.yaml holds. The
// key itself stays in secrets.yaml.
type coinGeckoConfigDoc struct {
	Plan string `yaml:"plan"`
}

// farcasterConfigDoc groups the Farcaster read behind the wallet-ownership
// check. It is operational config present in production, so it is not under
// `dev:`.
type farcasterConfigDoc struct {
	APIBaseURL string `yaml:"api_base_url"`
}

// rateLimitConfigDoc groups the sensitive-route rate-limit tuning. An absent
// key unmarshals to zero, which LoadAPI's withDefaults turns into the built-in
// default; an explicit -1 disables that limiter. See RateLimit for the field
// semantics.
type rateLimitConfigDoc struct {
	TrustedProxies        []string `yaml:"trusted_proxies"`
	PerIPRPM              int      `yaml:"per_ip_rpm"`
	PerIPBurst            int      `yaml:"per_ip_burst"`
	SensitivePerUserRPM   int      `yaml:"sensitive_per_user_rpm"`
	SensitivePerUserBurst int      `yaml:"sensitive_per_user_burst"`
	ByCodePerUserRPM      int      `yaml:"bycode_per_user_rpm"`
	ByCodePerUserBurst    int      `yaml:"bycode_per_user_burst"`
}

// LoadConfig reads config/config.yaml at path once and returns both views over
// it: AppConfig for API and scheduler boot, and SchedulerTuning for the
// scheduler. appEnv selects nothing; it only feeds the production hard-guard
// below.
//
// It panics on a missing or malformed file, a non-positive duration, or an
// empty or invalid scheduled_leagues.leagues list, rather than boot on a
// guessed value.
func LoadConfig(appEnv, path string) (AppConfig, SchedulerTuning) {
	raw, err := os.ReadFile(path)
	if err != nil {
		panic(fmt.Sprintf("config %q: failed to read: %v", path, err))
	}

	var doc configFileDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		panic(fmt.Sprintf("config %q: failed to parse: %v", path, err))
	}

	// A typo'd plan would resolve to the demo tier and 400 every price call
	// against a paid key, presenting as blank coin symbols rather than as a
	// config error.
	cgPlan, err := coingecko.ParsePlan(doc.CoinGecko.Plan)
	if err != nil {
		panic(fmt.Sprintf("config %q: coingecko.plan: %v", path, err))
	}
	chains, err := parseChains(doc.Chains)
	if err != nil {
		panic(fmt.Sprintf("config %q: %v", path, err))
	}
	dbPools, err := resolvePools(doc.Database)
	if err != nil {
		panic(fmt.Sprintf("config %q: %v", path, err))
	}

	// A host-less value would send every mini app join to a request that
	// cannot resolve, which reads as "wallet not linked", not as a config error.
	fcBaseURL := strings.TrimSpace(doc.Farcaster.APIBaseURL)
	if fcBaseURL != "" {
		u, perr := url.Parse(fcBaseURL)
		if perr != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
			panic(fmt.Sprintf("config %q: farcaster.api_base_url must be an absolute http(s) URL, got %q", path, fcBaseURL))
		}
	}
	discordBaseURL := strings.TrimRight(strings.TrimSpace(doc.Discord.APIBaseURL), "/")
	if discordBaseURL == "" {
		discordBaseURL = DefaultDiscordAPIBaseURL
	}
	if u, perr := url.Parse(discordBaseURL); perr != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		panic(fmt.Sprintf("config %q: discord.api_base_url must be an absolute http(s) URL, got %q", path, discordBaseURL))
	}
	if ResolveMode(appEnv) == ModeProduction && discordBaseURL != DefaultDiscordAPIBaseURL {
		panic(fmt.Sprintf("config %q: discord.api_base_url must be %q in production", path, DefaultDiscordAPIBaseURL))
	}
	discordMinAge := doc.Discord.MinAccountAgeDays
	if discordMinAge == 0 {
		discordMinAge = 30
	}
	if discordMinAge < 0 {
		panic(fmt.Sprintf("config %q: discord.min_account_age_days must not be negative", path))
	}

	appCfg := AppConfig{
		Card:                     doc.Card,
		GatewayContractAddress:   doc.Contract.GatewayContractAddress,
		PreviousGatewayAddresses: doc.Contract.PreviousGatewayAddresses,
		GatewayAddress:           doc.Contract.GatewayAddress,
		TokenAddress:             doc.Contract.TokenAddress,
		SentryDSN:                doc.SentryDSN,
		ChainID:                  doc.Contract.ChainID,
		TokenDecimals:            doc.Contract.TokenDecimals,
		VoucherValiditySeconds:   doc.Contract.VoucherValiditySeconds,
		PrivyAppID:               doc.Privy.AppID,
		PrivyClientID:            doc.Privy.ClientID,
		DevAPI:                   doc.Dev.DevAPI,
		WalletResolutionDryRun:   doc.Features.WalletResolutionDryRun,
		AllowedOrigins:           doc.Cors.AllowedOrigins,
		AdminTOTPIssuer:          strings.TrimSpace(doc.Admin.TOTPIssuer),
		Push: PushConfig{
			VAPIDPublicKey: doc.Push.VAPIDPublicKey,
			Subject:        doc.Push.Subject,
		},
		Telegram: TelegramConfig{
			WebhookURL: doc.Telegram.WebhookURL,
			WebAppURL:  doc.Telegram.WebAppURL,
		},
		Discord: DiscordConfig{
			AppID:             strings.TrimSpace(doc.Discord.AppID),
			APIBaseURL:        discordBaseURL,
			MinAccountAgeDays: discordMinAge,
			CommunityGuildID:  strings.TrimSpace(doc.Discord.CommunityGuildID),
		},
		settlement:          doc.Settlement,
		reporter:            doc.Reporter,
		dbPools:             dbPools,
		Chains:              chains,
		SignerRunway:        loadSignerRunway(path, doc.Signer),
		InviteSharedFunders: doc.Invites.SharedFunders,
		RepostPollInterval:  loadRepostPollInterval(path, doc.Repost),
		CoinGeckoPlan:       cgPlan,
		CoinGeckoBaseURL:    doc.Dev.CoinGeckoBaseURL,
		FarcasterAPIBaseURL: fcBaseURL,
		RateLimit: RateLimit{
			TrustedProxies:        doc.RateLimit.TrustedProxies,
			PerIPRPM:              doc.RateLimit.PerIPRPM,
			PerIPBurst:            doc.RateLimit.PerIPBurst,
			SensitivePerUserRPM:   doc.RateLimit.SensitivePerUserRPM,
			SensitivePerUserBurst: doc.RateLimit.SensitivePerUserBurst,
			ByCodePerUserRPM:      doc.RateLimit.ByCodePerUserRPM,
			ByCodePerUserBurst:    doc.RateLimit.ByCodePerUserBurst,
		},
	}

	// A required field left blank or at the placeholder must never reach a real
	// boot. The guard fires for any mode that resolves to ModeProduction, an
	// unset or mistyped APP_ENV included, so a stray typo cannot let a
	// REPLACE_ME through. The dev: group is guarded by LoadAPI and
	// LoadScheduler instead, where false and empty are the safe values.
	if ResolveMode(appEnv) == ModeProduction {
		required := map[string]string{
			"gateway_contract_address": appCfg.GatewayContractAddress,
			"privy_app_id":             appCfg.PrivyAppID,
			"privy_client_id":          appCfg.PrivyClientID,
		}
		var unfilled []string
		for field, v := range required {
			if v == "" || v == requireMeConfigPlaceholder {
				unfilled = append(unfilled, field)
			}
		}
		if len(unfilled) > 0 {
			panic(fmt.Sprintf("config %q: has unfilled/placeholder required field(s) %v — fill in real values before a production boot", path, unfilled))
		}
	}

	cadence, cadenceSet := parseCadence(path, doc.Dev.SchedulerCadence)
	appCfg.SchedulerCadenceSet = cadenceSet
	tuning := SchedulerTuning{
		MatchmakingInterval: mustParseTuningDuration(path, "matchmaking_interval", doc.Leagues.MatchmakingInterval),
		TokenDecimals:       tokenDecimalsOrDefault(doc.Contract.TokenDecimals),
		Cadence:             cadence,
	}

	return appCfg, tuning
}

// tokenDecimalsOrDefault mirrors LoadAPI's default: an unset
// gateway_token_decimals falls back to 6, never 0. A 0 would collapse the sponsor
// seed scaling (cents * 10^decimals / 100) to cents/100 and under-seed a league
// by 10^6.
func tokenDecimalsOrDefault(d uint8) uint8 {
	if d == 0 {
		return 6
	}
	return d
}

// configPath returns the configured path to config.yaml, defaulting to
// defaultConfigPath. Overridable via APP_CONFIG_PATH.
func configPath() string {
	if p := os.Getenv("APP_CONFIG_PATH"); p != "" {
		return p
	}
	return defaultConfigPath
}
