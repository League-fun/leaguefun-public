package config

import (
	"fmt"
	"log/slog"
	"math/big"
	"os"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
)

// Scheduler is the full configuration for the scheduler service.
type Scheduler struct {
	Shared
	CoinGeckoAPIKey string
	CoinGeckoPlan   coingecko.Plan // coingecko.plan — which tier CoinGeckoAPIKey belongs to
	// CoinGeckoBaseURL is dev.coingecko_base_url: a local stub host that
	// replaces the tier host from CoinGeckoPlan. The scheduler's snapshot tick
	// is a CoinGecko caller, so it honors the override; the hard-guard at the
	// bottom of LoadScheduler forbids it in production, where it would mean
	// attacker-chosen prices in coin_snapshots.
	CoinGeckoBaseURL string
	DevAPI           bool
	AppEnv           string
	// Tuning holds the matchmaking cadence, the enrollment and league windows,
	// and the scheduled-league definitions, from the same config/config.yaml as
	// the rest of this struct.
	Tuning SchedulerTuning
	// Privy carries the server-API credentials the wallet-resolution backfill
	// ticker needs. Only AppID and AppSecret are populated, because the
	// scheduler never verifies JWTs. Missing Privy config must not panic at
	// boot: the production scheduler moves real money on its other tickers, so
	// taking it down over a backfill is worse than skipping the backfill. The
	// caller logs an error and does not register the ticker.
	Privy Privy
	// WalletResolutionDryRun (features.wallet_resolution_dry_run) makes the
	// wallet-resolution backfill tick report what it would resolve and write
	// nothing. Default false resolves for real. It sits on Scheduler rather than
	// in Tuning, and outside `dev:`, because it must stay settable in
	// production.
	WalletResolutionDryRun bool
	// SentryDSN is config.yaml's sentry_dsn. Empty, the default and the state of
	// every local dev and CI run, leaves error tracking dormant — see
	// pkg/errtrack's package doc for what that guarantees.
	SentryDSN string
	// ChainID is config.yaml's gateway_chain_id, resolved by ParseChainID as the
	// api resolves it. The scheduler reports its Sentry environment as the chain
	// it indexes rather than as APP_ENV, which can disagree with reality.
	ChainID *big.Int
	// TwitterAPIIOKey is secrets.yaml's twitterapi_io_api_key, the key the API
	// uses for the X follow gate. The scheduler uses it to find the newest
	// League.fun post for the repost quest. Empty leaves the poll off.
	TwitterAPIIOKey string
	// InviteSharedFunders is invites.shared_funders.
	InviteSharedFunders []string
	// RepostPollInterval is repost.poll_interval: how often the repost poll
	// searches X.
	RepostPollInterval time.Duration
}

// PrivyConfigured reports whether the scheduler has enough Privy credentials
// to run the wallet-resolution backfill. False is valid and non-fatal: the
// caller logs an error and skips registering the ticker.
func (c *Scheduler) PrivyConfigured() bool {
	return c.Privy.AppID != "" && c.Privy.AppSecret != ""
}

// LoadScheduler loads and validates configuration for the scheduler service.
// It panics on missing required values so the service fails fast at startup.
func LoadScheduler() *Scheduler {
	appEnv := os.Getenv("APP_ENV")

	// Non-secret config is config/config.yaml; secrets are config/secrets.yaml,
	// delivered as a Docker Compose file-based secret. LoadConfig reads and
	// parses config.yaml once and returns both views.
	appCfg, tuning := LoadConfig(appEnv, configPath())
	secrets := LoadSecretsConfig(secretsConfigPath())

	// Hand every credential to the error-tracking scrubber before any later
	// step here can panic and produce an event carrying one.
	registerSecretsForRedaction(secrets)

	cfg := &Scheduler{
		Shared: Shared{
			Database: loadDatabase(appCfg.dbPools.scheduler),
			// Split transports: RPCURL (HTTP) carries all request/response RPC;
			// WSRPCURL carries the Watch* eth_subscribe streams. The WS URL is
			// required and scheme-checked below.
			Gateway:      loadGateway(secrets, appCfg.GatewayContractAddress, appCfg.PreviousGatewayAddresses, appCfg.VoucherValiditySeconds),
			Discord:      loadDiscord(appCfg.Discord, secrets.DiscordBotToken),
			Push:         loadPush(appCfg.Push.VAPIDPublicKey, secrets.VAPIDPrivateKey, appCfg.Push.Subject),
			Telegram:     loadTelegram(secrets.TelegramBotToken, secrets.TelegramWebhookSecret, appCfg.Telegram.WebhookURL, appCfg.Telegram.WebAppURL),
			Settlement:   loadSettlement(appCfg.settlement, secrets),
			SignerRunway: appCfg.SignerRunway,
		},
		CoinGeckoAPIKey:  secrets.CoinGeckoAPIKey,
		CoinGeckoPlan:    appCfg.CoinGeckoPlan,
		CoinGeckoBaseURL: appCfg.CoinGeckoBaseURL,
		DevAPI:           appCfg.DevAPI,
		AppEnv:           appEnv,
		// Error tracking (docs/KEYS.md). Empty leaves pkg/errtrack dormant; never
		// required and never validated here, as in the API loader.
		SentryDSN: appCfg.SentryDSN,

		TwitterAPIIOKey:     secrets.TwitterAPIIOKey,
		InviteSharedFunders: appCfg.InviteSharedFunders,
		RepostPollInterval:  appCfg.RepostPollInterval,
	}
	// coingecko_api_key is required outside dev-API mode. In dev an empty key is
	// allowed, because dev/up.sh boots the stack keyless: both the top-coins
	// fetch and the mock-snapshot path go through dev.coingecko_base_url, and
	// the local fixture tolerates a blank x-cg-demo-api-key header. Without the
	// carve-out the dev scheduler panics on the config dev/up.sh generates.
	if !cfg.DevAPI {
		requireField("coingecko_api_key", secrets.CoinGeckoAPIKey)
	}

	cfg.Tuning = tuning

	// Not wrapped in requireField: missing Privy config must not panic here —
	// see the Privy field's doc on the Scheduler struct.
	cfg.Privy = Privy{
		AppID:     appCfg.PrivyAppID,
		AppSecret: secrets.PrivyAppSecret,
	}

	cfg.WalletResolutionDryRun = appCfg.WalletResolutionDryRun
	cfg.ChainID = ParseChainID(appCfg.ChainID)

	// The scheduler requires GATEWAY_WS_RPC_URL: event ingestion runs on
	// eth_subscribe, which needs a WebSocket endpoint. The scheme is checked
	// too, because an https endpoint pasted into the wrong variable cannot
	// carry a subscription and would fail obscurely at dial time.
	wsURL := cfg.Gateway.WSRPCURL
	if wsURL == "" {
		panic("required environment variable \"GATEWAY_WS_RPC_URL\" is not set — the scheduler needs a WebSocket endpoint for event subscriptions")
	}
	if !strings.HasPrefix(wsURL, "ws://") && !strings.HasPrefix(wsURL, "wss://") {
		panic(fmt.Sprintf("GATEWAY_WS_RPC_URL must be a WebSocket URL (ws:// or wss://), got %q", wsURL))
	}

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

	// The unauthenticated scheduler dev API and mocked nonces must never be
	// enabled in production. The dev API binds 0.0.0.0 so Docker port mapping
	// reaches it from the integration tests, so this boot guard, not the network
	// binding, is the production protection. The API-only test key is passed
	// empty.
	if mode == ModeProduction {
		forbidden := forbiddenDevMockFlags(cfg.DevAPI, "", cfg.Gateway.MockNonce, cfg.CoinGeckoBaseURL)
		if appCfg.SchedulerCadenceSet {
			forbidden = append(forbidden, "SCHEDULER_CADENCE")
		}
		if len(forbidden) > 0 {
			panic(forbiddenDevMockPanicMessage(appEnv, forbidden))
		}
		// GATEWAY_CONFIRMATION_BLOCKS=0 disables the reorg confirmation gate
		// event ingestion relies on, so syncBlockchainEvents commits money
		// events immediately. Safe only on instant-finality dev and test chains.
		if !confirmationBlocksSafeInProduction(mode, cfg.Gateway.ConfirmationBlocks) {
			panic(confirmationBlocksPanicMessage(appEnv))
		}
	}

	return cfg
}
