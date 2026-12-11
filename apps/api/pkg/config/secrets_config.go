package config

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

// defaultSecretsConfigPath is where each API service looks for the
// secrets YAML. compose.yaml delivers it as a Docker Compose file-based secret,
// mounted read-only at /run/secrets/<secret_name>, which keeps real credentials
// out of `docker inspect` and env; non-secret config.yaml needs only a plain
// bind mount. SECRETS_CONFIG_PATH overrides it for local and non-Docker runs.
const defaultSecretsConfigPath = "/run/secrets/app_secrets"

const defaultReporterSecretsPath = "/run/reporter-secrets/secrets.yaml"

// ReporterSecrets limits the long-running reporter to credentials that it needs.
type ReporterSecrets struct {
	PrivyAppSecret           string `yaml:"privy_app_secret"`
	GatewayRPCURL            string `yaml:"gateway_rpc_url"`
	SolanaRPCURL             string `yaml:"solana_rpc_url"`
	CloudflareAnalyticsToken string `yaml:"cloudflare_analytics_token"`
}

// SecretsConfig holds the secret configuration values. Every field here must
// also be registered in registerSecretsForRedaction, which
// TestEverySecretsConfigFieldIsRegisteredForRedaction enforces.
type SecretsConfig struct {
	AureaTenantAPIKey       string
	AureaTenantAPISecret    string
	GatewaySignerPrivateKey string // optional; empty disables voucher signing
	PrivyVerificationKey    string
	PrivyAppSecret          string // optional
	// CoinGeckoAPIKey is the single CoinGecko credential. Its tier is not
	// encoded here, because demo and paid key formats are indistinguishable; it
	// comes from config.yaml's non-secret `coingecko.plan`.
	CoinGeckoAPIKey     string
	TestVerificationKey string // optional; test-only, forbidden in production
	// GatewayRPCURL is the HTTP RPC endpoint. A secret, because a production RPC
	// URL embeds the provider's API key.
	GatewayRPCURL   string
	GatewayWSRPCURL string // optional on the API service; required and scheme-checked at scheduler boot
	// AdminKeys is the raw ADMIN_KEYS credential string: comma-separated
	// "name:key" pairs gating the /admin surface, parsed by parseAdminKeys. The
	// keys are bearer tokens, so it lives here rather than in config.yaml.
	// Optional; empty disables the admin surface.
	AdminKeys string
	// AdminTOTPEncKey is the base64-encoded 32-byte AES-256-GCM key encrypting
	// admin users' TOTP seeds at rest (docs/ADMIN_AUTH.md). Optional and
	// fail-closed: empty makes the /admin/auth/* session-login surface answer
	// 503, while the ADMIN_KEYS bearer path keeps working. LoadAPI decodes and
	// length-checks it.
	AdminTOTPEncKey string
	// VAPIDPrivateKey is the Web Push signing key (RFC 8292): the raw 32-byte
	// P-256 scalar in unpadded base64url. Empty, the state of local dev and CI,
	// constructs no push dispatcher and leaves notifications inbox-only.
	//
	// Its public half is in config.yaml, because GET /notifications/push serves
	// it to every browser. webpush.ParseVAPIDKeys cross-checks the pair at boot,
	// which catches rotating one and not the other.
	//
	// Rotating this key invalidates every row in push_subscriptions: a browser's
	// subscription is bound to the applicationServerKey it was created with.
	VAPIDPrivateKey string
	// TelegramBotToken authenticates every call the announcement bot makes:
	// sending a message and registering the webhook. Empty constructs no
	// telegram.Dispatcher, the same way an empty VAPIDPrivateKey leaves push
	// dormant. The whole token is the credential, with no public half, so
	// rotation is a plain swap: revoke through @BotFather, set, restart.
	TelegramBotToken string
	DiscordBotToken  string
	// TelegramWebhookSecret is an independently generated random string, not
	// derived from the bot token, presented back as the
	// X-Telegram-Bot-Api-Secret-Token header on every webhook call. Keeping the
	// two separate means a leaked webhook secret cannot send as the bot, and a
	// leaked bot token cannot forge a webhook call.
	TelegramWebhookSecret string
	// SolanaRPCURL is the Solana cluster endpoint the scheduler reads. A secret,
	// because a production RPC URL embeds the provider's API key. Required when
	// config.yaml names a Solana deployment.
	SolanaRPCURL string
	// SolanaVoucherSignerKey is the Ed25519 keypair that signs Solana create and
	// join vouchers, as a Solana CLI JSON array or base58. It must be each
	// deployment's current voucher_signer. Separate from every Base key.
	SolanaVoucherSignerKey string
	// SolanaSettlementAuthorityKey signs and pays for Solana publishes, operator
	// cancels, and scheduled creates. It must be the Config's settlement
	// authority; a cancel also needs the admin or maintainer role. Empty leaves
	// all three off.
	SolanaSettlementAuthorityKey string
	// R2AccessKeyID and R2SecretAccessKey are the Cloudflare R2 API token that
	// writes prize files. Empty unless settlement.prize_files names R2.
	R2AccessKeyID     string
	R2SecretAccessKey string
	// TwitterAPIIOKey is the twitterapi.io key behind the X follow gate on
	// free public leagues. Empty leaves the gate off.
	TwitterAPIIOKey string
	// CloudflareAnalyticsToken reads site analytics for the reporter.
	// Empty keeps site visits missing without stopping the reporter.
	CloudflareAnalyticsToken string `yaml:"cloudflare_analytics_token"`
}

// secretsDoc is the YAML shape of secrets.yaml: flat, single-environment, since
// each server holds only its own secrets.
type secretsDoc struct {
	AureaTenantAPIKey            string `yaml:"aurea_tenant_api_key"`
	AureaTenantAPISecret         string `yaml:"aurea_tenant_api_secret"`
	GatewaySignerPrivateKey      string `yaml:"gateway_signer_private_key"`
	PrivyVerificationKey         string `yaml:"privy_verification_key"`
	PrivyAppSecret               string `yaml:"privy_app_secret"`
	CoinGeckoAPIKey              string `yaml:"coingecko_api_key"`
	TestVerificationKey          string `yaml:"test_verification_key"`
	GatewayRPCURL                string `yaml:"gateway_rpc_url"`
	GatewayWSRPCURL              string `yaml:"gateway_ws_rpc_url"`
	AdminKeys                    string `yaml:"admin_keys"`
	AdminTOTPEncKey              string `yaml:"admin_totp_enc_key"`
	VAPIDPrivateKey              string `yaml:"vapid_private_key"`
	TelegramBotToken             string `yaml:"telegram_bot_token"`
	DiscordBotToken              string `yaml:"discord_bot_token"`
	TelegramWebhookSecret        string `yaml:"telegram_webhook_secret"`
	SolanaRPCURL                 string `yaml:"solana_rpc_url"`
	SolanaVoucherSignerKey       string `yaml:"solana_voucher_signer_key"`
	SolanaSettlementAuthorityKey string `yaml:"solana_settlement_authority_key"`
	R2AccessKeyID                string `yaml:"r2_access_key_id"`
	R2SecretAccessKey            string `yaml:"r2_secret_access_key"`
	TwitterAPIIOKey              string `yaml:"twitterapi_io_api_key"`
	CloudflareAnalyticsToken     string `yaml:"cloudflare_analytics_token"`
}

// LoadSecretsConfig reads the flat secrets YAML at path, panicking on a
// missing or malformed file. The service loader decides
// which fields are required.
func LoadSecretsConfig(path string) SecretsConfig {
	raw, err := os.ReadFile(path)
	if err != nil {
		panic(fmt.Sprintf("secrets config: failed to read %q: %v", path, err))
	}

	var doc secretsDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		panic(fmt.Sprintf("secrets config: failed to parse %q: %v", path, err))
	}

	// secretsDoc and SecretsConfig hold identical fields; the doc only adds yaml
	// tags. The conversion is a field-by-field copy.
	return SecretsConfig(doc)
}

// ExtractReporterSecrets keeps signer and administrator keys outside the reporter container.
func ExtractReporterSecrets(source, destination string) error {
	raw, err := os.ReadFile(source)
	if err != nil {
		return fmt.Errorf("read source secrets %q: %w", source, err)
	}
	var doc secretsDoc
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return fmt.Errorf("parse source secrets %q: %w", source, err)
	}
	reporter := ReporterSecrets{
		PrivyAppSecret: doc.PrivyAppSecret, GatewayRPCURL: doc.GatewayRPCURL,
		SolanaRPCURL: doc.SolanaRPCURL, CloudflareAnalyticsToken: doc.CloudflareAnalyticsToken,
	}
	encoded, err := yaml.Marshal(reporter)
	if err != nil {
		return fmt.Errorf("encode reporter secrets: %w", err)
	}
	parent := filepath.Dir(destination)
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return fmt.Errorf("create reporter secrets directory %q: %w", parent, err)
	}
	temp, err := os.CreateTemp(parent, ".reporter-secrets-*")
	if err != nil {
		return fmt.Errorf("create reporter secrets temporary file: %w", err)
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	if err := temp.Chmod(0o600); err != nil {
		_ = temp.Close()
		return fmt.Errorf("set reporter secrets mode: %w", err)
	}
	if _, err := temp.Write(encoded); err != nil {
		_ = temp.Close()
		return fmt.Errorf("write reporter secrets: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close reporter secrets: %w", err)
	}
	if err := os.Rename(tempPath, destination); err != nil {
		return fmt.Errorf("publish reporter secrets %q: %w", destination, err)
	}
	return nil
}

func loadReporterSecrets(path string) ReporterSecrets {
	raw, err := os.ReadFile(path)
	if err != nil {
		panic(fmt.Sprintf("reporter secrets: failed to read %q: %v", path, err))
	}
	var secrets ReporterSecrets
	if err := yaml.Unmarshal(raw, &secrets); err != nil {
		panic(fmt.Sprintf("reporter secrets: failed to parse %q: %v", path, err))
	}
	return secrets
}

func reporterSecretsPath() string {
	if path := os.Getenv("REPORTER_SECRETS_PATH"); path != "" {
		return path
	}
	return defaultReporterSecretsPath
}

// registerSecretsForRedaction hands every loaded credential to pkg/errtrack so
// its outbound-event scrubber strips them by exact value rather than by
// guessing at their shape. Service loaders call it immediately after loading
// secrets. Every
// SecretsConfig field must appear here; the redaction guard test enforces it.
//
// Registering the literals is what lets the scrubber keep the on-chain
// identifiers that make error tracking worth running — wallet addresses,
// transaction hashes — instead of redacting every long hex run to be sure of
// catching the signer key.
//
// Two registrations are not one-to-one with the struct:
//
//   - The signer key is registered with and without its 0x prefix, because
//     go-ethereum round-trips it through crypto.FromECDSA and
//     hex.EncodeToString, which drops the prefix.
//   - AdminKeys is registered as the raw "name:key,name:key" string and as each
//     individual key, because what leaks is one key inside an Authorization
//     header, never the whole blob.
//
// errtrack ignores blank and implausibly short values, so an unconfigured
// optional secret registers nothing.
func registerSecretsForRedaction(s SecretsConfig) {
	errtrack.RegisterSecrets(
		s.AureaTenantAPIKey,
		s.AureaTenantAPISecret,
		s.GatewaySignerPrivateKey,
		strings.TrimPrefix(s.GatewaySignerPrivateKey, "0x"),
		s.PrivyAppSecret,
		s.PrivyVerificationKey,
		s.TestVerificationKey,
		s.CoinGeckoAPIKey,
		s.GatewayRPCURL,
		s.GatewayWSRPCURL,
		s.AdminKeys,
		s.AdminTOTPEncKey,
		// errtrack.Init also registers this when Sentry is active, but Init never
		// runs in dormant mode and the guard test's rule is uniform.
		s.VAPIDPrivateKey,
		s.TelegramBotToken,
		s.DiscordBotToken,
		s.TelegramWebhookSecret,
		s.SolanaRPCURL,
		s.SolanaVoucherSignerKey,
		s.SolanaSettlementAuthorityKey,
		s.R2AccessKeyID,
		s.R2SecretAccessKey,
		s.TwitterAPIIOKey,
		s.CloudflareAnalyticsToken,
	)
	for key := range parseAdminKeys(s.AdminKeys) {
		errtrack.RegisterSecrets(key)
	}
}

// secretsConfigPath returns the configured path to secrets.yaml, defaulting
// to defaultSecretsConfigPath (the compose file-secret mount point).
// Overridable via SECRETS_CONFIG_PATH.
func secretsConfigPath() string {
	if p := os.Getenv("SECRETS_CONFIG_PATH"); p != "" {
		return p
	}
	return defaultSecretsConfigPath
}
