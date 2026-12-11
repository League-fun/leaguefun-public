package handlers

import (
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboarddata"
	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgnotify"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
)

type App struct {
	Card           cardService
	CardEnabled    bool
	CardIsTestnet  bool
	store          store.Store
	listener       *pgnotify.Listener
	CgClient       *coingecko.Client
	GatewayClient  *gateway.Client
	VoucherService *gateway.VoucherService
	// PrivyWallet resolves a user's Privy embedded wallet from their DID. May be
	// nil, and every fetch is best-effort: a Privy outage never blocks signup or
	// join.
	PrivyWallet              privy.WalletResolver
	PrivyDiscord             privy.DiscordIDResolver
	discordMembers           discordMembers
	discordEligibilityCache  *discordMemberCache
	discordMinAccountAgeDays int
	discordAdmin             discordAdmin
	discordAppID             string
	discordPrivyConfigured   bool
	// DiscordCommunityGuildID is the League.fun server that the discord_join
	// quest checks. Empty leaves the quest unavailable.
	DiscordCommunityGuildID string
	// noLeagueWallet remembers referrers Privy reported with no embedded wallet,
	// so their referees' joins do not each pay a Privy call. Nil-safe.
	noLeagueWallet *noWalletCache
	// WalletResolve is the wallet-resolution policy engine (pkg/walletresolve).
	// May be nil; every Core method is nil-receiver-safe.
	WalletResolve *walletresolve.Core
	// WalletMembership answers "is this address one of the caller's Privy
	// wallets?". Not best-effort: requireWalletOwnership refuses the request when
	// it is nil, because an authorization control that silently disappears is
	// worse than one that is loudly absent.
	WalletMembership walletOwnershipChecker
	// FarcasterWallets names the caller's Farcaster client wallet for GET
	// /users/self/farcaster-wallets. Nil when Privy cannot resolve a fid; the
	// endpoint then answers an empty list.
	FarcasterWallets walletmembership.FarcasterWallets
	// SponsorSigner sends an admin sponsorship, using the same key the scheduler
	// creates leagues with. nil when this server holds no signer key, and then
	// POST /admin/leagues/:id/sponsor answers 503 rather than pretending.
	//
	// It is the ONE path on which the API sends a transaction; everything else
	// it signs is an off-chain voucher the player broadcasts.
	SponsorSigner *bind.TransactOpts
	// SignerHealth supplies Base signer reads to the chain dashboard.
	SignerHealth *SignerHealthSource
	// ChainDashboard is the database view behind GET /admin/chains.
	ChainDashboard chaindashboarddata.Store
	// XFollow gates free public leagues on following League.fun on X. nil
	// leaves the gate off.
	XFollow xfollow.Gate
	// BaseCanceller sends POST /admin/leagues/:id/cancel for a Base Merkle league.
	// api/main.go leaves it nil: the backend key does not cancel (issue #263).
	BaseCanceller BaseCanceller

	// Payment token config used for entry-fee calculations.
	TokenDecimals uint8
	// DevAPI is dev.dev_api: the dev-only seams, never on in production.
	DevAPI bool
	// Pusher fans notifications out to subscribed browsers. Nil when Web Push is
	// unconfigured, which is a complete state: notifications still land in the
	// inbox, and every call through it is nil-safe.
	Pusher notifications.Pusher
	// VAPIDPublicKey is served by GET /notifications/push. Empty whenever the
	// dispatcher is absent, so that endpoint reports Supported=false and the
	// client hides push: advertising a key we cannot send with would collect
	// subscriptions that never receive anything.
	VAPIDPublicKey string
	// ChainID is served as a JSON number by GET /gateway/config. Not used for
	// signing; VoucherService holds its own copy. Zero or negative means
	// unconfigured, and the endpoint 503s rather than advertising chain 0.
	ChainID int64
	// TelegramWebhookSecret authenticates POST /telegram/webhook against the
	// X-Telegram-Bot-Api-Secret-Token header. Empty means the route always
	// refuses, whether Telegram is unconfigured or only its webhook half is.
	TelegramWebhookSecret string

	// chains holds the deployment-aware wiring; nil keeps every league on the
	// legacy Base path. Set through ConfigureChains.
	chains *chainState

	// now is the clock seam; nil means time.Now.
	now                func() time.Time
	ReporterLaunchDate time.Time
}

func (app *App) clock() time.Time {
	if app.now != nil {
		return app.now()
	}
	return time.Now()
}

func New(
	store store.Store,
	listener *pgnotify.Listener,
	cgClient *coingecko.Client,
	gwClient *gateway.Client,
	vs *gateway.VoucherService,
	privyWallet privy.WalletResolver, // OREF-09 — embedded-wallet resolver (may be nil)
	walletResolve *walletresolve.Core, // WALL-01/WALL-02 — shared resolution core (may be nil)
	walletMembership walletOwnershipChecker, // VOUC-01..04 — ownership checker (may be nil in test wiring only)
	tokenDecimals uint8,
	pusher notifications.Pusher, // Web Push fan-out; nil when unconfigured
	telegramWebhookSecret string, // "" disables POST /telegram/webhook entirely
	vapidPublicKey string, // public half of the VAPID identity; "" when unconfigured
	chainID int64, // EVM chain id, already parsed by pkg/config; 0 = unconfigured
) *App {
	app := &App{
		store:                 store,
		listener:              listener,
		CgClient:              cgClient,
		GatewayClient:         gwClient,
		VoucherService:        vs,
		PrivyWallet:           privyWallet,
		noLeagueWallet:        newNoWalletCache(),
		WalletResolve:         walletResolve,
		WalletMembership:      walletMembership,
		TokenDecimals:         tokenDecimals,
		Pusher:                pusher,
		TelegramWebhookSecret: telegramWebhookSecret,
		VAPIDPublicKey:        vapidPublicKey,
		ChainID:               chainID,
	}
	if resolver, ok := privyWallet.(privy.DiscordIDResolver); ok {
		app.PrivyDiscord = resolver
	}
	return app
}
