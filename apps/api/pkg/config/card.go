package config

import (
	"fmt"
	"math/big"
	"net/url"
	"os"

	"gopkg.in/yaml.v3"

	"github.com/League-fun/leaguefun/apps/api/pkg/card"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

type CardConfig struct {
	Enabled   bool `yaml:"enabled"`
	IsTestnet bool `yaml:"is_testnet"`
	// SolanaEnabled needs Aurea to offer usdc/solana in this environment.
	SolanaEnabled bool   `yaml:"solana_enabled"`
	ReturnURL     string `yaml:"return_url"`
	// ClientIPHeader is trusted only behind a firewall that admits the proxy
	// alone (docs/CARD-ONRAMP.md, "Player IP address").
	ClientIPHeader string `yaml:"client_ip_header"`
}

func loadCard(public CardConfig, secrets SecretsConfig, chain *big.Int) card.Options {
	options := card.Options{Enabled: public.Enabled, IsTestnet: public.IsTestnet, SolanaEnabled: public.SolanaEnabled, TenantAPIKey: secrets.AureaTenantAPIKey, TenantAPISecret: secrets.AureaTenantAPISecret, ReturnURL: public.ReturnURL, ClientIPHeader: public.ClientIPHeader}
	if options.TenantAPIKey == "" && options.TenantAPISecret == "" && !public.Enabled {
		return options
	}
	// A shorter secret would be skipped by error-report redaction.
	if len(options.TenantAPIKey) < 32 || len(options.TenantAPISecret) < errtrack.MinSecretLength {
		panic(fmt.Sprintf("card: configure aurea_tenant_api_key and an aurea_tenant_api_secret of at least %d characters together", errtrack.MinSecretLength))
	}
	// Any other header fails every purchase closed with no sign at startup.
	if public.ClientIPHeader != "" && public.ClientIPHeader != "CF-Connecting-IP" {
		panic("card: card.client_ip_header must be empty or CF-Connecting-IP")
	}
	if parsed, err := url.Parse(public.ReturnURL); err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		panic("card: card.return_url must be an https URL that Aurea has registered")
	}
	if !public.IsTestnet && (chain == nil || chain.Cmp(big.NewInt(8453)) != 0) {
		panic("card: live purchases require Base chain 8453")
	}
	if public.IsTestnet && chain != nil && chain.Cmp(big.NewInt(8453)) == 0 {
		panic("card: sandbox must not run on the live Base deployment")
	}
	return options
}

// CheckCardDeployment validates card settings before the deployment stops the running API.
func CheckCardDeployment(configPath, secretsPath, deployment string) (err error) {
	defer func() {
		if failure := recover(); failure != nil {
			err = fmt.Errorf("card deployment configuration: %v", failure)
		}
	}()
	if deployment != "test" && deployment != "prod" {
		return fmt.Errorf("card deployment must be test or prod")
	}
	raw, err := os.ReadFile(configPath)
	if err != nil {
		return fmt.Errorf("cannot read deployment configuration")
	}
	var doc configFileDoc
	if yaml.Unmarshal(raw, &doc) != nil {
		return fmt.Errorf("cannot parse deployment configuration")
	}
	// Parser errors can quote the secrets file, and this output goes to deploy logs.
	raw, err = os.ReadFile(secretsPath)
	var secretsFile secretsDoc
	if err != nil || yaml.Unmarshal(raw, &secretsFile) != nil {
		return fmt.Errorf("cannot read or parse deployment secrets")
	}
	secrets := SecretsConfig(secretsFile)
	chain := ParseChainID(doc.Contract.ChainID)
	expectedChain := int64(8453)
	if deployment == "test" {
		expectedChain = 84532
	}
	if chain.Cmp(big.NewInt(expectedChain)) != 0 || doc.Card.IsTestnet != (deployment == "test") {
		return fmt.Errorf("card environment and gateway chain must match the deployment")
	}
	_ = loadCard(doc.Card, secrets, chain)
	return nil
}
