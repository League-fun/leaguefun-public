package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
)

// Database holds PostgreSQL connection parameters.
type Database struct {
	Host     string
	User     string
	Password string
	Name     string
	// SSLMode is POSTGRES_SSLMODE, passed to libpq/pgx (disable, require,
	// prefer, verify-ca, verify-full). Unset means "disable": the deployed and
	// local Postgres run without TLS, and pgx's own "prefer" default would
	// attempt TLS and log a refusal on every connect.
	SSLMode string
	// Pool bounds the connections this process holds.
	Pool Pool
}

func (d Database) sslMode() string {
	if d.SSLMode != "" {
		return d.SSLMode
	}
	return "disable"
}

// DSN returns a GORM-style connection string. Empty Password and Name are
// omitted so libpq applies its own defaults (no password; dbname == user).
func (d Database) DSN() string {
	parts := []string{"host=" + d.Host, "user=" + d.User}
	if d.Password != "" {
		parts = append(parts, "password="+d.Password)
	}
	if d.Name != "" {
		parts = append(parts, "dbname="+d.Name)
	}
	parts = append(parts, "sslmode="+d.sslMode())
	return strings.Join(parts, " ")
}

// PostgresURL returns a postgres:// URL, used by pgnotify. An empty Password
// is omitted so libpq applies its own default.
func (d Database) PostgresURL() string {
	auth := d.User
	if d.Password != "" {
		auth = d.User + ":" + d.Password
	}
	return fmt.Sprintf("postgres://%s@%s/%s?sslmode=%s", auth, d.Host, d.Name, d.sslMode())
}

// Gateway holds Ethereum gateway parameters shared between services.
type Gateway struct {
	RPCURL string
	// WSRPCURL is the WebSocket RPC endpoint the scheduler's eth_subscribe
	// streams use. Separate from RPCURL so bursty eth_getLogs polling cannot
	// corrupt the long-lived subscription socket. Empty on the API service,
	// which never subscribes; hard-required at scheduler boot.
	WSRPCURL        string
	ContractAddress string
	// PreviousContractAddresses is the operator-declared lineage of retired
	// Gateway proxy addresses for this server, newest-retired first, lowercased.
	// The Gateway is a UUPS proxy, so an upgrade keeps the address; only a proxy
	// swap retires one. A swap resets `_claimables`, which makes pre-swap DB debt
	// rows un-comparable against the live contract, and this list is how the
	// scheduler recognizes them. Declared per server in config/config.yaml
	// because the lineage is deployment history, not code.
	PreviousContractAddresses []string
	SignerPrivateKey          string        // optional; empty disables voucher signing
	VoucherValidity           time.Duration // how long issued vouchers remain valid
	MockNonce                 string        // optional: "" | "random" | decimal integer
	// ConfirmationBlocks is the reorg confirmation depth for the scheduler's
	// chain-event ingestion: money events (PlayerApplied, PrizeDistributed,
	// Claimed, ProBought) are not committed to the DB until they are this many
	// blocks deep, so a shallow reorg cannot leave a confirmed write referencing
	// an event that no longer exists on chain. Default 5, about 10s on a
	// Base/OP-Stack L2. Only an instant-finality dev chain may set 0; the
	// integration suite mines too few blocks to reach any confirmation depth.
	ConfirmationBlocks uint64
}

// Shared is embedded in service-specific config structs.
type Shared struct {
	Database Database
	Gateway  Gateway
	Discord  Discord
	// Push is the resolved Web Push identity: both halves of the VAPID pair plus
	// the contact subject. Shared because both binaries send pushes.
	Push Push
	// Telegram is the group-announcement bot's identity. Shared because both
	// binaries need the bot token — the scheduler to send, the API to send and
	// to register the webhook that keeps the audience current.
	Telegram Telegram
	// Settlement is shared because both binaries register the configured
	// deployments at boot; only the scheduler runs the settlement loops.
	Settlement Settlement
	// SignerRunway grades signer runway for scheduler alerts and chain reports.
	SignerRunway signerhealth.Thresholds
}

const DefaultDiscordAPIBaseURL = "https://discord.com/api/v10"

// Discord holds the bot settings shared by both services.
type Discord struct {
	AppID             string
	APIBaseURL        string
	MinAccountAgeDays int
	BotToken          string
	// CommunityGuildID is the League.fun community server that the
	// discord_join quest checks. Empty leaves the quest unavailable.
	CommunityGuildID string
}

func (d Discord) Enabled() bool {
	return d.AppID != "" && d.BotToken != ""
}

func loadDiscord(cfg DiscordConfig, botToken string) Discord {
	return Discord{
		AppID:             cfg.AppID,
		APIBaseURL:        cfg.APIBaseURL,
		MinAccountAgeDays: cfg.MinAccountAgeDays,
		CommunityGuildID:  cfg.CommunityGuildID,
		BotToken:          botToken,
	}
}

// Telegram is the announcement bot's complete configuration: the token that
// can send and register webhooks, the secret that authenticates Telegram's
// calls back, the URL Telegram calls, and the base URL used to build the join
// link in an announcement.
type Telegram struct {
	BotToken      string
	WebhookSecret string
	WebhookURL    string
	WebAppURL     string
}

// Enabled reports whether the bot can send. pkg/telegram.FromConfig gates
// Dispatcher construction on it. It does not require the webhook fields:
// sending and receiving are independently useful, so a deployment can hold a
// token before DNS and TLS are ready for the webhook URL.
func (t Telegram) Enabled() bool {
	return t.BotToken != ""
}

// CanRegisterWebhook reports whether every field SetWebhook needs is present.
// Enabled but not this is valid and incomplete: the bot can send, but
// telegram_chats never gains a row, so every announcement reaches zero chats.
func (t Telegram) CanRegisterWebhook() bool {
	return t.BotToken != "" && t.WebhookURL != "" && t.WebhookSecret != ""
}

// loadTelegram assembles Telegram from config.yaml's non-secret half and
// secrets.yaml's bot token and webhook secret. No combination panics: unlike
// the VAPID pair these fields are not bound to each other, so there is nothing
// to cross-validate. CanRegisterWebhook reports an incomplete configuration.
func loadTelegram(botToken, webhookSecret, webhookURL, webAppURL string) Telegram {
	return Telegram{
		BotToken:      botToken,
		WebhookSecret: webhookSecret,
		WebhookURL:    webhookURL,
		WebAppURL:     webAppURL,
	}
}

// Push is the complete VAPID identity, assembled from config.yaml's public
// half and secrets.yaml's private half.
type Push struct {
	VAPIDPublicKey  string
	VAPIDPrivateKey string
	Subject         string
}

// Enabled reports whether push is configured. The loaders panic on partial
// configuration rather than reaching this: half a VAPID pair is a deployment
// mistake, and push silently disabled stays unnoticed.
func (p Push) Enabled() bool {
	return p.VAPIDPublicKey != "" && p.VAPIDPrivateKey != ""
}

// loadPush combines the two halves and rejects a half-configured pair. The key
// pair itself is cross-validated later by webpush.ParseVAPIDKeys at dispatcher
// construction; this catches only setting some of the three values.
func loadPush(publicKey, privateKey, subject string) Push {
	p := Push{VAPIDPublicKey: publicKey, VAPIDPrivateKey: privateKey, Subject: subject}
	set := 0
	for _, v := range []string{publicKey, privateKey, subject} {
		if v != "" {
			set++
		}
	}
	if set != 0 && set != 3 {
		panic("config: web push needs all three of push.vapid_public_key, push.vapid_subject and secrets vapid_private_key, or none of them")
	}
	return p
}

// requireEnv returns the value of key or panics with a clear message.
func requireEnv(key string) string {
	v := os.Getenv(key)
	if v == "" {
		panic(fmt.Sprintf("required environment variable %q is not set", key))
	}
	return v
}

func loadDatabase(pool Pool) Database {
	return Database{
		Pool:     pool,
		Host:     requireEnv("POSTGRES_HOST"),
		User:     requireEnv("POSTGRES_USER"),
		Password: os.Getenv("POSTGRES_PASSWORD"),
		Name:     os.Getenv("POSTGRES_DB"),
		SSLMode:  os.Getenv("POSTGRES_SSLMODE"),
	}
}

// requireField returns value or panics naming label. It is requireEnv's
// equivalent for values sourced from SecretsConfig and AppConfig.
func requireField(label, value string) string {
	if value == "" {
		panic(fmt.Sprintf("required config value %q is not set", label))
	}
	return value
}

// loadGateway reads shared gateway config. secrets carries the RPC URLs and the
// signer key from config/secrets.yaml; contractAddress and voucherValiditySeconds
// come from config/config.yaml. GATEWAY_MOCK_NONCE and
// GATEWAY_CONFIRMATION_BLOCKS are compose-internal operational tuning and stay
// os.Getenv reads, outside either YAML schema.
func loadGateway(secrets SecretsConfig, contractAddress string, previousContractAddresses []string, voucherValiditySeconds int64) Gateway {
	current := requireField("gateway_contract_address", contractAddress)
	gw := Gateway{
		RPCURL: requireField("gateway_rpc_url", secrets.GatewayRPCURL),
		// Optional here; LoadScheduler requires and scheme-validates it.
		WSRPCURL:                  secrets.GatewayWSRPCURL,
		ContractAddress:           current,
		PreviousContractAddresses: normalizePreviousGatewayAddresses(current, previousContractAddresses),
		SignerPrivateKey:          secrets.GatewaySignerPrivateKey,
		VoucherValidity:           5 * time.Minute,
		MockNonce:                 os.Getenv("GATEWAY_MOCK_NONCE"),
		ConfirmationBlocks:        5, // reorg gate default; override via GATEWAY_CONFIRMATION_BLOCKS
	}
	if voucherValiditySeconds != 0 {
		gw.VoucherValidity = time.Duration(voucherValiditySeconds) * time.Second
	}
	// GATEWAY_CONFIRMATION_BLOCKS overrides the reorg confirmation depth; "0"
	// disables the gate. A malformed value keeps the safe default rather than
	// disabling the gate.
	if s := os.Getenv("GATEWAY_CONFIRMATION_BLOCKS"); s != "" {
		if n, err := strconv.ParseUint(s, 10, 64); err == nil {
			gw.ConfirmationBlocks = n
		}
	}
	return gw
}

// normalizePreviousGatewayAddresses canonicalizes
// contract.previous_gateway_addresses: trim, lowercase, de-duplicate, drop
// blanks, preserve declaration order.
//
// It panics on a malformed address, and on the current gateway appearing in the
// retired list. Both would otherwise fail silently: a typo'd address never
// matches, and listing the live proxy as retired moves every wallet into the
// "stranded, not drift" bucket and mutes the only alarm guarding real money.
func normalizePreviousGatewayAddresses(current string, previous []string) []string {
	if len(previous) == 0 {
		return nil
	}
	currentLower := strings.ToLower(strings.TrimSpace(current))
	out := make([]string, 0, len(previous))
	seen := make(map[string]bool, len(previous))
	for i, raw := range previous {
		addr := strings.ToLower(strings.TrimSpace(raw))
		if addr == "" {
			continue
		}
		if !common.IsHexAddress(addr) {
			panic(fmt.Sprintf("config: contract.previous_gateway_addresses[%d] = %q is not a valid hex address", i, raw))
		}
		if addr == currentLower {
			panic(fmt.Sprintf("config: contract.previous_gateway_addresses[%d] = %q is the CURRENT gateway_contract_address — listing the live proxy as retired would mute the claimable-drift alarm; remove it", i, raw))
		}
		if seen[addr] {
			continue
		}
		seen[addr] = true
		out = append(out, addr)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
