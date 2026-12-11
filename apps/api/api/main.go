package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/card"
	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboard"
	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboarddata"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/farcaster"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgnotify"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/push"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlementboot"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	storepkg "github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/telegram"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// apiDrainBudget bounds the graceful-shutdown request drain. It must exceed the
// longest handler hold time: the long-poll confirm handlers block up to 30s on
// a pg NOTIFY, and http.Server.Shutdown does not cancel in-flight request
// contexts, so a smaller budget cuts those requests off mid-flight. 35s leaves
// headroom to flush the response and stays under the api's compose
// stop_grace_period of 45s, so Docker never SIGKILLs mid-drain.
const apiDrainBudget = 35 * time.Second

// newServer bounds header reads and idle keep-alives so a stalled client cannot
// hold a connection forever. It sets no ReadTimeout or WriteTimeout: the
// long-poll confirm handlers hold a request for up to 30s.
func newServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
}

// runServer runs srv until ctx is cancelled, then drains in-flight requests
// within the drain budget. ListenAndServe runs in its own goroutine and panics
// on a real bind error; the http.ErrServerClosed that Shutdown causes is not an
// error. The drain timeout is rooted in context.Background() so it is
// independent of the already-cancelled signal context.
func runServer(ctx context.Context, srv *http.Server, drain time.Duration) error {
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			panic(err)
		}
	}()

	<-ctx.Done()

	drainCtx, cancel := context.WithTimeout(context.Background(), drain)
	defer cancel()
	return srv.Shutdown(drainCtx)
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--check-card-config" {
		if len(os.Args) != 5 {
			fmt.Fprintln(os.Stderr, "usage: api --check-card-config CONFIG SECRETS test|prod")
			os.Exit(1)
		}
		if err := config.CheckCardDeployment(os.Args[2], os.Args[3], os.Args[4]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Println("card deployment configuration valid")
		return
	}

	// Process-wide structured logger so handler-side slog calls share the JSON
	// shape and timezone of ErrorsMiddleware. It is installed before
	// config.LoadAPI so the lines LoadAPI itself emits land in this logger
	// rather than the bare default. LogHandlerOptions reads LOG_TZ at package
	// init, not from config, so building it before config is safe.
	log.SetOutput(errtrack.RedactingWriter(os.Stderr))
	slog.SetDefault(slog.New(slog.NewJSONHandler(errtrack.RedactingWriter(os.Stderr), middleware.LogHandlerOptions())))

	cfg := config.LoadAPI()
	if cfg.Discord.Enabled() {
		slog.Info("Discord client configured", "base_url", cfg.Discord.APIBaseURL)
	}

	// Error tracking, dormant unless secrets.yaml carries a sentry_dsn. It runs
	// right after LoadAPI, which supplies the DSN and has already registered
	// every credential with the scrubber, and before anything below can fail.
	errtrackEnabled := errtrack.Init(errtrack.Options{
		DSN: cfg.SentryDSN,
		// The chain this deployment talks to, not APP_ENV. The two can disagree,
		// and a staging deployment pointed at mainnet is a mainnet incident
		// however it was launched. Sepolia is always testnet (owner, 2026-09-02).
		Environment: errtrack.EnvironmentForChain(cfg.ChainID),
		Service:     "api",
	})
	defer errtrack.Flush(2 * time.Second)
	// Report a panic escaping main, which is a boot failure, then re-panic so
	// crash semantics are unchanged.
	defer errtrack.RecoverRepanic()

	if errtrackEnabled {
		// Print the environment Sentry got, not APP_ENV. This line is how an
		// operator checks the setting landed, so it must not disagree with the
		// environment events are filed under.
		fmt.Printf("✅ Error tracking: enabled (environment=%s)\n", errtrack.EnvironmentForChain(cfg.ChainID))
	} else {
		fmt.Println("⚠️  sentry_dsn not set in secrets.yaml — error tracking dormant (no SDK initialised)")
	}

	store, err := gormstore.NewStoreWithPool(cfg.Database.DSN(), cfg.Database.Pool)
	if err != nil {
		panic(fmt.Sprintf("failed to connect to database: %v", err))
	}
	chains := registerDeployments(store, cfg)

	// The first SIGTERM or SIGINT cancels ctx, which drives runServer's drain.
	// This ctx also scopes the pg listener; long-poll confirm handlers hold
	// their own request contexts, which Shutdown drains and never cancels.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()

	// Restore default signal handling as shutdown begins so a second signal
	// force-kills during the drain window instead of being swallowed by
	// signal.NotifyContext.
	go func() {
		<-ctx.Done()
		stop()
	}()

	listener, err := pgnotify.NewListener(ctx, cfg.Database.PostgresURL(), "league_confirmed", "participation_confirmed")
	if err != nil {
		panic(fmt.Sprintf("failed to start pg listener: %v", err))
	}
	defer listener.Close(context.Background())

	// Log the resolved tier: demo and paid keys look identical, and a plan
	// mismatch surfaces only as 400s that blank every coin symbol, so this line
	// is the one place to check it. base_url is empty on every real deploy; a
	// non-empty one means this process does not talk to CoinGecko at all.
	// LoadAPI refuses to boot when it is set in production.
	slog.Info("coingecko client configured", "plan", string(cfg.CoinGeckoPlan), "base_url_override", cfg.CoinGeckoBaseURL)
	cgClient := coingecko.NewClientWithBaseURL(cfg.CoinGeckoAPIKey, cfg.CoinGeckoPlan, cfg.CoinGeckoBaseURL)

	gwClient, err := gateway.NewClient(cfg.Gateway.RPCURL, cfg.Gateway.ContractAddress)
	if err != nil {
		panic(err)
	}
	defer gwClient.Close()

	var voucherService *gateway.VoucherService
	if cfg.Gateway.SignerPrivateKey != "" {
		vs, err := gateway.NewVoucherService(cfg.Gateway.SignerPrivateKey, gwClient, cfg.ChainID, cfg.Gateway.VoucherValidity, cfg.Gateway.MockNonce)
		if err != nil {
			panic(fmt.Sprintf("failed to initialize voucher service: %v", err))
		}
		voucherService = vs
		fmt.Printf("✅ Voucher signer: %s\n", vs.SignerAddress.Hex())
	} else {
		fmt.Println("⚠️  GATEWAY_SIGNER_PRIVATE_KEY not set — voucher signing disabled")
	}

	// The transactor for POST /admin/leagues/:id/sponsor. Same key as the
	// voucher signer, because sponsorLeague is permissionless and the money
	// comes from whoever calls it — this is the wallet the platform already
	// operates, not a new one.
	var sponsorSigner *bind.TransactOpts
	if cfg.Gateway.SignerPrivateKey != "" {
		key, kerr := crypto.HexToECDSA(strings.TrimPrefix(cfg.Gateway.SignerPrivateKey, "0x"))
		if kerr != nil {
			panic(fmt.Sprintf("failed to parse the gateway signer key: %v", kerr))
		}
		sponsorSigner, err = bind.NewKeyedTransactorWithChainID(key, cfg.ChainID)
		if err != nil {
			panic(fmt.Sprintf("failed to build the sponsorship transactor: %v", err))
		}
	}

	// The referral treasury sits behind a cofounder multisig the backend cannot
	// access: there is no treasury client and no treasury key. Referrers
	// self-claim on-chain through the Gateway, and the backend only mirrors
	// ReferralAccrued and ReferralClaimed events into read-only referral_*
	// columns.
	//
	// privyWallet resolves a user's Privy embedded wallet, the canonical
	// on-chain referrer wallet. Dev mode injects a mock so integration tests
	// never reach real Privy; they assign wallets through POST /dev/user/wallet.
	// Production builds the real client when PRIVY_APP_SECRET is set, and
	// otherwise leaves it nil, which every call site treats as best-effort.
	var privyWallet privy.WalletResolver
	switch {
	case cfg.DevAPI:
		privyWallet = &privy.MockResolver{}
		fmt.Println("⚠️  Privy wallet resolver: MOCK (dev mode) — embedded wallets via /dev/user/wallet")
	case cfg.Privy.AppSecret != "":
		privyWallet = privy.New(cfg.Privy.AppID, cfg.Privy.AppSecret, nil)
		fmt.Println("✅ Privy wallet resolver: live")
	default:
		fmt.Println("⚠️  PRIVY_APP_SECRET not set — embedded-wallet resolution disabled (wallets backfilled lazily from joins only)")
	}

	// pkg/walletresolve owns the whole wallet-resolution policy — Privy fetch,
	// bucket classification, backoff and the fill-only write — for the
	// registration handler and the Authenticated() middleware. With privyWallet
	// nil the core stays usable and records the privy_unconfigured bucket
	// instead of panicking or silently doing nothing. Start spawns the bounded
	// worker pool, 8 workers over a 256-slot queue; Stop drains it.
	walletResolve := walletresolve.New(store, privyWallet)
	walletResolve.Start()
	defer walletResolve.Stop()

	// The wallet-ownership checker reuses the same resolver as walletresolve, so
	// the process holds exactly one Privy client. With privyWallet nil the
	// checker answers from users.wallet_address alone: it allows a user joining
	// from their recorded wallet and refuses everything else. That degraded
	// posture cannot validate a second embedded wallet, so it warns at boot.
	walletMembership := walletmembership.New(store.User(), privyWallet)
	if privyWallet == nil {
		fmt.Println("⚠️  Wallet-ownership checks will run WITHOUT Privy — only each user's recorded wallet_address can be validated")
	}
	// A mini app signs with the Farcaster client's wallet, which Privy does not
	// always link (docs/DECISIONS.md, 2026-09-14).
	var farcasterWallets *farcaster.AccountWallets
	if fids, ok := privyWallet.(privy.FarcasterFIDResolver); ok {
		farcasterWallets = farcaster.NewAccountWallets(fids, farcaster.New(cfg.FarcasterAPIBaseURL, nil))
		walletMembership.WithFarcaster(farcasterWallets)
		fmt.Println("✅ Wallet-ownership checks accept the Farcaster client wallet")
	}

	// Web Push (RFC 8291/8292). nil when no VAPID keys are configured, the
	// default locally and in CI, which leaves notifications inbox-only.
	//
	// A present but invalid key is loud and non-fatal. Every push would be
	// signed under an identity no push service accepts and the only symptom is
	// silence, so boot must say it; it must not stop an API that still serves
	// money endpoints.
	pusher, err := push.FromConfig(cfg.Push, store, cfg.TokenDecimals, slog.Default())
	if err != nil {
		slog.Error("web push disabled — VAPID configuration is invalid", "err", err)
	}
	//
	// The advertised key is tied to the dispatcher, not to the config. A key
	// that failed to parse would otherwise make the API answer Supported=true,
	// hand browsers an applicationServerKey and accept their subscriptions
	// while delivering nothing, because app.Pusher is nil. Every one of those
	// users would believe they are subscribed.
	vapidPublicKey := ""
	if pusher != nil {
		vapidPublicKey = cfg.Push.VAPIDPublicKey
		// Drain in-flight pushes rather than dropping them with the process.
		defer pusher.Close()
		fmt.Println("🔔 Web Push enabled")
	}

	// `pusher` is a typed nil when push is off, so the interface it becomes is
	// not nil and notifications.deliver's nil check does not fire. That is safe
	// only because (*Dispatcher).Deliver is nil-receiver-safe, which
	// TestDeliver_NilDispatcherIsSafe pins.
	//
	// pkg/config already parsed cfg.ChainID or panicked, so only the narrowing
	// needs a guard, and it is bounded by what the wire carries rather than by
	// int64: chain_id goes out as a bare JSON number, so a JS client reads it as
	// a float64 and anything above 2^53-1 arrives silently wrong. EIP-2294 caps
	// chain ids there for the same reason. Out of range passes 0 and the
	// handler's guard answers 503.
	const maxJSSafeChainID = int64(1)<<53 - 1
	var apiChainID int64
	if cfg.ChainID != nil && cfg.ChainID.IsInt64() && cfg.ChainID.Int64() <= maxJSSafeChainID {
		apiChainID = cfg.ChainID.Int64()
	}

	// Telegram announcement bot. Registration runs in the background because a
	// fresh deployment's DNS and TLS for its own webhook host can still be
	// propagating when this process starts; see registerTelegramWebhook. Every
	// boot still attempts it, and SetWebhook is an idempotent upsert, so this
	// stays create-if-absent provisioning.
	//
	// A bot token without webhook config, and webhook config without a bot
	// token, are both valid logged states — see config.Telegram.
	if cfg.Telegram.CanRegisterWebhook() {
		go registerTelegramWebhook(cfg.Telegram)
	} else if cfg.Telegram.Enabled() {
		slog.Warn("telegram bot token is set but webhook_url/telegram_webhook_secret is not — the bot can send but will never learn about a group it's added to")
	}

	app := handlers.New(store, listener, cgClient, gwClient, voucherService, privyWallet, walletResolve, walletMembership, cfg.TokenDecimals, pusher, cfg.Telegram.WebhookSecret, vapidPublicKey, apiChainID)
	app.ReporterLaunchDate = cfg.ReporterLaunchDate
	if cfg.Discord.Enabled() {
		app.ConfigureDiscord(discord.NewClient(cfg.Discord.BotToken, cfg.Discord.APIBaseURL, 10*time.Second), cfg.Discord.AppID, cfg.Discord.MinAccountAgeDays, cfg.Privy.AppSecret != "")
		app.DiscordCommunityGuildID = cfg.Discord.CommunityGuildID
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			if err := app.CheckDiscordCommunityGuild(ctx); err != nil {
				slog.Error(err.Error())
				errtrack.CaptureMessageWithFingerprint(ctx, err.Error(), []string{"discord_quest_guild"}, nil)
			}
		}()
	}
	app.DevAPI = cfg.DevAPI
	app.XFollow = xFollowGate(cfg, privyWallet)
	if token, _, err := gwClient.GetPaymentTokenMetadata(ctx); err == nil {
		chains.BasePaymentToken = token
	} else {
		slog.Error("read Base payment token; GET /chains omits it", "err", err)
	}
	if _, err := gwClient.Gateway.MerkleLiability(&bind.CallOpts{Context: ctx}); err != nil {
		slog.Warn("new Base leagues are legacy: the Gateway has no merkleLiability()", "err", err)
	} else {
		chains.BaseMerkle = true
		switch {
		case !cfg.Settlement.PrizeFiles.Configured():
			slog.Warn("new Base league creation is unavailable: settlement.prize_files names no store")
		case voucherService == nil:
			slog.Warn("new Base league creation is unavailable: no Gateway signer is configured")
		default:
			chains.BaseMerklePublishing = true
		}
	}
	app.ConfigureChains(chains)
	if dashboard, ok := store.(chaindashboarddata.Store); ok {
		app.ChainDashboard = dashboard
	}

	// The one transaction this service sends: an admin topping up a live
	// league's prizepool. Set after construction rather than threaded through
	// New's parameter list, because it is optional and every other caller of
	// New is a test that never sends one.
	app.SponsorSigner = sponsorSigner
	if sponsorSigner != nil {
		app.SignerHealth = &handlers.SignerHealthSource{
			Address:    sponsorSigner.From,
			Chain:      gwClient.EthClient,
			Thresholds: cfg.SignerRunway,
		}
	}
	// BaseCanceller stays nil: a backend key that can cancel is the wrong
	// custody model (issue #263), so a Base cancel goes through the Safe.
	if farcasterWallets != nil {
		app.FarcasterWallets = farcasterWallets
	}

	router := gin.Default()

	// Trust only the configured proxies. gin otherwise trusts every proxy, which
	// makes c.ClientIP() honor a spoofable X-Forwarded-For. An empty
	// TrustedProxies list, the default, trusts none, so ClientIP is the direct
	// socket peer and the per-IP rate-limit key cannot be spoofed. Set
	// rate_limit.trusted_proxies to the fronting proxy CIDRs only when the API
	// sits behind one.
	if err := router.SetTrustedProxies(cfg.RateLimit.TrustedProxies); err != nil {
		panic(fmt.Sprintf("failed to set trusted proxies: %v", err))
	}

	// Register CORS unconditionally. Skipping registration on an empty allowlist
	// makes every response carry zero Access-Control-* headers, which hides the
	// misconfiguration until a browser hits it.
	if len(cfg.AllowedOrigins) == 0 {
		if cfg.AppEnv == "production" {
			panic("APP_ENV=production but cors.allowed_origins is empty in config.yaml — refusing to start (every browser request would be blocked)")
		}
		fmt.Println("⚠️  WARNING: cors.allowed_origins is empty in config/config.yaml — no browser origin will be allowed")
	} else {
		fmt.Printf("✅ CORS: %d allowed origin(s) loaded from config.yaml\n", len(cfg.AllowedOrigins))
	}
	router.Use(middleware.CORSMiddleware(cfg.AllowedOrigins))

	// Sentry's gin integration registers only when a DSN is configured, so a
	// dormant deployment pays for no middleware frame, cloned hub, or
	// per-request transaction.
	//
	// Repanic: true is load-bearing. sentrygin catches a panicking handler,
	// reports it and re-raises it, so gin.Default()'s own Recovery still
	// produces the 500 and its stack trace. This middleware is a side channel
	// and must never shape the response.
	//
	// It also puts a per-request hub on the request context, which keeps
	// concurrent requests from contaminating each other's scope when
	// ErrorsMiddleware reports. errtrack.Scrub strips the attached request down
	// to method plus scrubbed URL before anything is sent.
	if errtrackEnabled {
		router.Use(sentrygin.New(sentrygin.Options{Repanic: true}))
	}

	router.Use(middleware.ErrorsMiddleware())
	seenStore, ok := store.(storepkg.SeenStore)
	if !ok {
		panic("API store cannot record seen days")
	}
	// RecordSeen runs after downstream handlers, when route auth has set user_id.
	router.Use(middleware.RecordSeen(seenStore.Seen(), time.Now))

	app.CardEnabled = cfg.Card.Enabled
	app.CardIsTestnet = cfg.Card.IsTestnet
	if cfg.Card.TenantAPIKey != "" {
		cardService, err := card.New(cfg.Card)
		if err != nil {
			panic(fmt.Sprintf("card purchases: %v", err))
		}
		app.Card = cardService
	}

	mw := middleware.New(store, cfg.Privy, cfg.AdminKeys, walletResolve)

	// Per-IP and per-user token buckets guard the sensitive money and auth
	// routes. State is in-process, which is correct because exactly one API
	// container runs per server. StartPruning reclaims idle buckets until ctx
	// is cancelled at shutdown.
	rl := middleware.NewRateLimiters(cfg.RateLimit)
	rl.StartPruning(ctx)

	// Liveness and readiness probe: 200 once the database answers SELECT 1, 503
	// otherwise. Unauthenticated so orchestrators and load balancers can poll
	// it. Ping lives on the concrete gorm store, hence the type assertion.
	router.GET("/healthz", func(c *gin.Context) {
		if p, ok := store.(interface{ Ping(context.Context) error }); ok {
			if err := p.Ping(c.Request.Context()); err != nil {
				c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error"})
				return
			}
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	router.GET("/leagues/:league_id/teams/:user_id", mw.Optional(), app.HandleGetTeam)
	router.GET("/leagues/:league_id/leaderboard", mw.Optional(), app.HandleLeaderboard)
	router.GET("/leaderboard", app.HandleGetGlobalLeaderboard)
	// Read-only prices from coin_snapshots, the same rows scoring reads, so the
	// draft screen needs no direct browser CoinGecko fetch. The path and shape
	// mirror CoinGecko /simple/price — see handlers/coins.go. Rate-limited per
	// IP so an unauthenticated caller cannot farm it as a free price mirror.
	router.GET("/coins/simple/price", rl.PerIP(), app.HandleGetCoinPrices)

	// Optional auth: these are public, but a resolved caller populates `joined`.
	router.GET("/leagues", mw.Optional(), app.HandleGetLeagues)
	router.GET("/leagues/:league_id", mw.Optional(), app.HandleGetLeague)
	router.GET("/leagues/:league_id/eligibility", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleLeagueEligibility)
	router.GET("/users/:id", mw.Optional(), app.HandleGetUser)
	// Pre-registration referral-code check. It must be callable before Privy
	// login so a bad code surfaces without forcing the user through auth first.
	// Optional auth still lets a logged-in caller's self-referral guard fire.
	router.GET("/auth/referral/verify", mw.Optional(), app.HandleVerifyReferralCode)

	// Fully public and build-time facts only: contract address, chain id, and
	// the voucher tuple this build signs. There is no caller identity to read
	// and no DB or RPC call, so it needs neither mw.Optional() nor rl.PerIP().
	router.GET("/gateway/config", app.HandleGetGatewayConfig)
	router.GET("/chains", app.HandleGetChains)
	router.GET("/card/config", app.HandleCardConfig)
	router.POST("/card/purchases", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleOpenCardPurchase)
	// Polled, so no PerIP: behind the edge that bucket is one bucket for every player.
	router.GET("/card/purchases/:id", mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleGetCardPurchase)

	// Protected routes. A rate-limited sensitive route runs PerIP as a pre-auth
	// flood cap, then auth, then PerUser keyed on the JWT, then the handler. The
	// join replay path is idempotent, so a 429 there issues no voucher and
	// mutates nothing. The long-poll /confirm routes hold a connection open by
	// design and carry no limiter.
	router.POST("/auth/register", rl.PerIP(), mw.AuthenticatedRegistration(), rl.PerUser(middleware.ClassSensitive), app.HandleRegister)
	router.GET("/leagues/:league_id/confirm", mw.Optional(), app.HandleAwaitLeagueConfirm)
	router.POST("/leagues/create", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleCreateLeague)
	router.POST("/leagues/:league_id/join", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleJoinLeague)
	router.GET("/leagues/:league_id/application", mw.Authenticated(), app.HandleGetLeagueApplication)
	// Rate-limited like the join: every call can cost a paid vendor check.
	router.GET("/leagues/:league_id/x-follow", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleGetXFollow)
	router.GET("/leagues/by-code/:code", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassByCode), app.HandleGetLeagueByEntryCode)
	router.POST("/leagues/:league_id/teams/me/swap", mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleSwapTeam)
	router.GET("/leagues/:league_id/teams/me/confirm", mw.Authenticated(), app.HandleAwaitParticipationConfirm)
	router.GET("/leagues/:league_id/rewards", mw.Authenticated(), app.HandleGetReward)
	router.POST("/leagues/:league_id/reveal", mw.Authenticated(), app.HandleRevealLeague)
	router.GET("/leagues/:league_id/next-match", mw.Authenticated(), app.HandleGetNextMatch)
	router.POST("/users/self", mw.Authenticated(), app.HandleUpdateSelf)
	router.GET("/users/self/streak", mw.Authenticated(), app.HandleGetSelfStreak)
	router.GET("/users/self/rewards", mw.Authenticated(), app.HandleListSelfRewards)
	router.GET("/users/self/claims", mw.Authenticated(), app.HandleListSelfClaims)
	router.POST("/users/self/solana/withdraw", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleSolanaWithdraw)
	router.POST("/users/self/solana/deposit", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleSolanaDeposit)
	router.GET("/users/self/farcaster-wallets", mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleGetSelfFarcasterWallets)
	router.POST("/users/self/badge/claim", mw.Authenticated(), app.HandleClaimBadge)
	router.POST("/users/self/x/sync", mw.Authenticated(), app.HandleSyncXHandle)
	router.POST("/users/self/onboarding/complete", mw.Authenticated(), app.HandleCompleteOnboarding)
	router.POST("/users/self/referrer", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleSetReferrer)
	router.GET("/users/self/reward-hub", mw.Authenticated(), app.HandleGetRewardHub)
	router.GET("/users/self/xp-history", mw.Authenticated(), app.HandleGetXPHistory)
	// A claim can cost a Privy call and a paid X or Discord call.
	router.POST("/users/self/quests/:id/claim", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleClaimQuest)
	router.GET("/referrals/me", mw.Authenticated(), app.HandleGetReferralStatus)
	router.GET("/referrals/me/referees", mw.Authenticated(), app.HandleListReferees)
	router.GET("/notifications", mw.Authenticated(), app.HandleListNotifications)
	router.POST("/notifications/:id/read", mw.Authenticated(), app.HandleMarkNotificationRead)
	// Web push. Every route is authenticated: a subscription belongs to a user,
	// and no notification could address an anonymous one.
	router.GET("/notifications/push", mw.Authenticated(), app.HandleGetPushStatus)
	router.POST("/notifications/push/subscribe", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleSubscribePush)
	router.POST("/notifications/push/unsubscribe", mw.Authenticated(), app.HandleUnsubscribePush)
	router.PUT("/notifications/preferences", mw.Authenticated(), app.HandleUpdateNotificationPreference)

	// Telegram's webhook, not a player's. Telegram cannot present the app's JWT,
	// so the handler authenticates on X-Telegram-Bot-Api-Secret-Token instead
	// (telegram.VerifyWebhookSecret). rl.PerIP() bounds a caller hammering the
	// endpoint before that check runs; the budget covers real Telegram traffic.
	router.POST("/telegram/webhook", rl.PerIP(), app.HandleTelegramWebhook)

	// Paid-PRO purchase path. GET is public so the frontend reads the price
	// before sign-in; POST is authenticated because it binds a user to a wallet.
	router.GET("/pro/price", app.HandleGetProPrice)
	router.POST("/pro/purchase/init", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleInitProPurchase)
	// The rate limits are what keep the code space out of reach of a guesser.
	router.POST("/pro/redeem", rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleRedeemProCode)

	// Dev-only routes, gated behind cfg.DevAPI and warned about at boot.
	if cfg.DevAPI {
		fmt.Println("⚠️  WARNING: dev API is ENABLED - anyone can mutate user badges")
		fmt.Println("⚠️  This should ONLY be used for development/debugging")
		router.POST("/dev/user/become_pro", mw.Authenticated(), app.HandleDevBecomePro)
		router.POST("/dev/user/remove_pro", mw.Authenticated(), app.HandleDevRemovePro)
		router.POST("/dev/referrals/influencer", mw.Authenticated(), app.HandleDevSetInfluencer)
		// Test seam: set the caller's canonical wallet_address directly, standing
		// in for a Privy embedded-wallet fetch, so a non-joining influencer gets
		// a known wallet without joining a league.
		router.POST("/dev/user/wallet", mw.Authenticated(), app.HandleDevSetWallet)
		router.POST("/dev/user/discord", mw.Authenticated(), app.HandleDevSetDiscord)
		router.POST("/dev/user/xp", mw.Authenticated(), app.HandleDevSetXP)
		// Test seam: declare the caller's full Privy embedded-wallet set against
		// MockResolver and invalidate the membership cache, which makes
		// multi-wallet membership checks reachable from the Deno suite.
		router.POST("/dev/user/wallets", mw.Authenticated(), app.HandleDevAddWallets)
		// Test seam: record verified Solana wallets, which Privy lists in production.
		router.POST("/dev/user/solana-wallets", mw.Authenticated(), app.HandleDevAddSolanaWallets)
		// Test seam: set what the dev X follow gate answers for the caller.
		router.POST("/dev/user/x-follow", mw.Authenticated(), app.HandleDevSetXFollow)
	}

	// Admin session auth (docs/ADMIN_AUTH.md): email, password and mandatory
	// TOTP for the admin panel. These endpoints sit outside RequireAdmin
	// because they are how a browser earns the session RequireAdmin accepts.
	// They fail closed: without admin_totp_enc_key every one answers 503, which
	// makes login impossible, while the ADMIN_KEYS bearer path keeps working.
	adminAuth := handlers.NewAdminAuth(store, cfg.AdminTOTPEncKey, cfg.AdminTOTPIssuer)
	authGroup := router.Group("/admin/auth")
	authGroup.POST("/login", adminAuth.HandleLogin)
	authGroup.POST("/totp/enroll", adminAuth.HandleTOTPEnroll)
	authGroup.POST("/totp/activate", adminAuth.HandleTOTPActivate)
	authGroup.POST("/totp/verify", adminAuth.HandleTOTPVerify)
	authGroup.GET("/session", adminAuth.HandleSession)
	authGroup.POST("/logout", adminAuth.HandleLogout)

	// Internal admin surface. mw.RequireAdmin() accepts either an ADMIN_KEYS
	// bearer key for machine access or a fully authenticated admin session
	// cookie, both independent of Privy and the users table. These routes ship
	// unconditionally, unlike the dev routes, because the gate is the access
	// control: with empty ADMIN_KEYS and no admin users every request 401s.
	admin := router.Group("/admin", mw.RequireAdmin())
	admin.POST("/admins", adminAuth.HandleCreateAdmin)
	admin.GET("/referrals", app.HandleListReferralAdmin)
	admin.GET("/referrals/summary", app.HandleReferralSummary)
	admin.POST("/users/influencer", app.HandleSetInfluencer)
	admin.POST("/users/note", app.HandleSetNote)
	admin.GET("/wallets/unresolved", app.HandleListUnresolvedWallets)
	admin.GET("/audit", app.HandleListAuditLog)
	// The Reward Hub operator surface (docs/DECISIONS.md, 2026-11-20, row 18).
	admin.GET("/quests", app.HandleAdminListQuests)
	admin.PATCH("/quests/:id", app.HandleAdminUpdateQuest)
	admin.POST("/xp/grants", app.HandleAdminGrantXP)
	admin.POST("/users/xp-ban", app.HandleAdminSetXPBan)
	admin.GET("/xp/ledger.csv", app.HandleAdminLedgerCSV)
	// The repost quest's post and the invite review (docs/DECISIONS.md, 2026-11-21).
	admin.GET("/repost-post", app.HandleAdminGetRepostPost)
	admin.PUT("/repost-post", app.HandleAdminSetRepostPost)
	admin.GET("/invites", app.HandleAdminListInvites)
	admin.POST("/invites/:friend/approve", app.HandleAdminApproveInvite)
	admin.GET("/pro-codes", app.HandleAdminListProCodes)
	admin.GET("/pro-codes/batches", app.HandleAdminListProCodeBatches)
	admin.POST("/pro-codes", app.HandleAdminCreateProCodes)
	admin.POST("/pro-codes/:code/revoke", app.HandleAdminRevokeProCode)
	// Bot players (docs/DECISIONS.md, 2026-12-03).
	admin.GET("/bots/:game_mode/:competition_id", app.HandleAdminGetBots)
	admin.PUT("/bots/:game_mode/:competition_id", app.HandleAdminSetBots)
	// Read-only league views: leagues plus pending, and the per-league roster,
	// leaderboard and rewards drill-down. No mutations. See docs/DECISIONS.md,
	// "Read-only admin league views".
	admin.GET("/leagues", app.HandleAdminListLeagues)
	admin.GET("/leagues/:league_id", app.HandleAdminGetLeague)
	admin.GET("/deployments", app.HandleAdminListDeployments)
	admin.GET("/chains", app.HandleAdminListChains)
	admin.GET("/chains/:key", app.HandleAdminGetChain)
	admin.GET("/reports/daily", app.HandleAdminDailyReport)
	admin.POST("/reports/recompute", app.HandleAdminRecomputeReport)
	admin.GET("/discord/invite-url", app.HandleAdminDiscordInviteURL)
	admin.GET("/discord/guilds", app.HandleAdminDiscordGuilds)
	admin.GET("/discord/guilds/:id/roles", app.HandleAdminDiscordRoles)
	admin.GET("/discord/guilds/:id/channels", app.HandleAdminDiscordChannels)

	// The operator's schedule surface, and the first admin MUTATIONS here.
	// api/handlers/admin_schedule.go carries the two rules they enforce: an
	// edit must not silently split a wave, and a job that has fired is
	// disabled rather than deleted.
	admin.GET("/schedules", app.HandleAdminListSchedules)
	// A preview is a READ of a schedule an operator is still typing, so it takes
	// the same body as a save and writes nothing.
	admin.POST("/schedules/preview", app.HandleAdminPreviewSchedule)
	admin.GET("/schedules/cron-presets", app.HandleAdminCronPresets)
	// What a prize ladder pays, rendered by the function that pays it.
	admin.POST("/payout-preview", app.HandleAdminPayoutPreview)
	admin.POST("/schedules", app.HandleAdminCreateSchedule)
	admin.PATCH("/schedules/:id", app.HandleAdminUpdateSchedule)
	admin.POST("/schedules/:id/enabled", app.HandleAdminSetScheduleEnabled)
	admin.DELETE("/schedules/:id", app.HandleAdminDeleteSchedule)
	// Hiding a league instead of deleting its row, which is what orphaned four
	// on-chain leagues.
	// Opening ONE league. It is a one_shot schedule underneath, because the
	// engine's claim, voucher and nonce sequence are what make a mint safe —
	// but an operator asking for a single league is not writing a calendar.
	admin.POST("/leagues", app.HandleAdminCreateOneOffLeague)
	admin.POST("/leagues/:league_id/hidden", app.HandleAdminSetLeagueHidden)
	admin.POST("/leagues/:league_id/sponsor", app.HandleAdminSponsorLeague)
	// One route for both chains; the league's deployment picks how the cancel is sent.
	admin.POST("/leagues/:league_id/cancel", app.HandleAdminCancelLeague)
	// Issue #160: a seed that degraded to unseeded is a query, not a log line.

	// Bind where gin's router.Run() would: the PORT env var if set, otherwise
	// :8080. This code owns the http.Server for graceful shutdown instead of
	// delegating to router.Run(), so it must replicate that default itself.
	addr := ":8080"
	if port := os.Getenv("PORT"); port != "" {
		addr = ":" + port
	}
	srv := newServer(addr, router)

	if err := runServer(ctx, srv, apiDrainBudget); err != nil {
		panic(fmt.Sprintf("server shutdown error: %v", err))
	}
}

// xFollowGate builds the X follow gate for free public leagues, or nil to
// leave it off. Dev mode gets the gate the test seam drives.
func xFollowGate(cfg *config.API, resolver privy.WalletResolver) xfollow.Gate {
	switch {
	case cfg.DevAPI:
		fmt.Println("⚠️  X follow gate: DEV (every player passes until POST /dev/user/x-follow)")
		return xfollow.NewDevGate()
	case cfg.TwitterAPIIOKey == "":
		fmt.Println("ℹ️  twitterapi_io_api_key not set — the X follow gate on free leagues is off")
		return nil
	case resolver == nil:
		slog.Error("twitterapi_io_api_key is set but PRIVY_APP_SECRET is not — the X follow gate needs Privy, so free public leagues refuse every join")
		return xfollow.NewClosedGate()
	}
	fmt.Println("✅ X follow gate: live (free public leagues need a follow of @" + xfollow.Handle + ")")
	return xfollow.NewLiveGate(resolver, xfollow.NewTwitterAPIIO(cfg.TwitterAPIIOKey))
}

// registerTelegramWebhook calls SetWebhook with bounded retry in its own
// goroutine, so a Telegram outage or DNS lag never delays main from opening the
// listener. It is provisioning, not a health check, so it does not poll
// forever: every later boot makes another idempotent attempt, and a deployment
// that exhausts these retries self-heals on its next restart.
//
// The backoff runs 5 attempts with 5s, 10s, 20s and 40s between them, about 75s
// in total. It is sized so registration survives a fresh subdomain whose DNS
// and TLS are still propagating while this process already serves traffic.
func registerTelegramWebhook(cfg config.Telegram) {
	client := telegram.NewClient(cfg.BotToken, 10*time.Second)
	const maxAttempts = 5
	backoff := 5 * time.Second
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := client.SetWebhook(ctx, cfg.WebhookURL, cfg.WebhookSecret)
		cancel()
		if err == nil {
			fmt.Println("📣 Telegram webhook registered")
			return
		}
		slog.Error("telegram webhook registration attempt failed", "attempt", attempt, "of", maxAttempts, "err", err)
		if attempt < maxAttempts {
			time.Sleep(backoff)
			backoff *= 2
		}
	}
	slog.Error("telegram webhook registration exhausted its retries — group-chat announcements will not learn about new members until the next restart")
}

// registerDeployments records this box's deployments at boot, as the scheduler
// does, so the API never serves a league whose deployment row is absent. A stored
// row with another identity stops the boot. It returns the wiring of the
// deployment-aware league endpoints: each Solana deployment, keyed by ID, with
// its voucher signer when solana_voucher_signer_key signs for it.
func registerDeployments(s any, cfg *config.API) handlers.ChainConfig {
	registrar, ok := s.(settlementboot.Registrar)
	if !ok {
		panic("deployment registration requires the gorm store")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	id, active, err := settlementboot.RegisterConfigured(ctx, registrar, cfg.ChainID, cfg.Gateway.ContractAddress, cfg.Settlement)
	if err != nil {
		panic(fmt.Sprintf("register chain deployments: %v", err))
	}
	slog.Info("Base deployment registered", "deployment_id", string(id))
	chains := handlers.ChainConfig{
		BaseDeployment:       string(id),
		SolanaSigners:        map[string]*solanavoucher.Signer{},
		SolanaDeployments:    map[string]solanaprogram.Deployment{},
		SolanaKeys:           map[string]string{},
		SolanaLookupTables:   map[string][]string{},
		Chains:               cfg.Chains,
		BaseChainID:          cfg.ChainID.Int64(),
		BaseGateway:          common.HexToAddress(cfg.Gateway.ContractAddress).Hex(),
		BaseExpected:         baseDeploymentExpected(cfg.Gateway.ContractAddress),
		SignerThresholds:     cfg.SignerRunway,
		PrizeFilesURL:        cfg.Settlement.PrizeFiles.PublicURL,
		PrizeFilesConfigured: cfg.Settlement.PrizeFiles.Configured(),
	}
	if chainDB, ok := s.(handlers.ChainStore); ok {
		chains.Store = chainDB
	}
	signers := settlementboot.SolanaVoucherSigners(cfg.Settlement, active)
	for _, entry := range active {
		deployment, err := settlementboot.SolanaDeployment(entry)
		if err != nil {
			settlementboot.ReportSolanaDisabled(entry.Key, err)
			continue
		}
		chains.SolanaDeployments[string(deployment.ID)] = deployment
		chains.SolanaKeys[string(deployment.ID)] = entry.Key
		chains.SolanaOrder = append(chains.SolanaOrder, string(deployment.ID))
		chains.SolanaLookupTables[string(deployment.ID)] = lookupTables(entry)
		if signer, ok := signers[entry.Key]; ok {
			chains.SolanaSigners[string(deployment.ID)] = signer
			slog.Info("Solana voucher signer ready", "deployment", entry.Key)
		}
	}
	if cfg.Settlement.SolanaRPCURL != "" && len(chains.SolanaDeployments) > 0 {
		rpc, err := solanatx.NewRPC(cfg.Settlement.SolanaRPCURL, nil)
		if err != nil {
			panic(fmt.Sprintf("Solana RPC: %v", err))
		}
		chains.SolanaRPC = rpc
	}
	if cfg.Settlement.SolanaRPCURL != "" && cfg.Settlement.SolanaSettlementAuthorityKey != "" {
		if _, err := settlementboot.ParseSolanaKey("solana_settlement_authority_key", cfg.Settlement.SolanaSettlementAuthorityKey); err != nil {
			slog.Error("Solana schedules are refused: the settlement authority key is invalid", "err", err)
		} else {
			chains.SolanaSettlementAuthority = true
		}
	}
	return chains
}

func baseDeploymentExpected(proxy string) *handlers.BaseDeploymentExpected {
	raw, err := chaindashboard.BaseDeploymentManifest(proxy)
	if err != nil {
		return nil
	}
	deployment, err := handlers.ParseBaseDeploymentExpected(raw)
	if err != nil {
		slog.Warn("parse Base deployment manifest", "proxy", proxy, "err", err)
		return nil
	}
	return deployment
}

// lookupTables returns a deployment's valid lookup table addresses. An invalid
// entry is dropped and logged: a transaction compiled without it is only larger.
func lookupTables(entry config.SolanaDeployment) []string {
	tables := []string{}
	for _, table := range entry.LookupTables {
		address, err := chainidentity.ParseAddress(chainidentity.FamilySolana, table)
		if err != nil {
			slog.Error("Solana lookup table is not an address", "deployment", entry.Key, "table", table, "err", err)
			continue
		}
		tables = append(tables, address.String())
	}
	return tables
}
