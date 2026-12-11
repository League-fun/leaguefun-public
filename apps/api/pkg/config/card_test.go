package config

import (
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

func cardSecrets() SecretsConfig {
	return SecretsConfig{AureaTenantAPIKey: strings.Repeat("k", 32), AureaTenantAPISecret: "tenant-secret"}
}

const returnURL = "https://league.fun/wallet"

func TestCardConfigurationFailClosed(t *testing.T) {
	for _, tc := range []struct {
		name    string
		config  CardConfig
		secrets SecretsConfig
		chain   int64
		panics  bool
	}{
		{"dormant", CardConfig{}, SecretsConfig{}, 31337, false},
		{"enabled without secrets", CardConfig{Enabled: true, ReturnURL: returnURL}, SecretsConfig{}, 8453, true},
		{"partial disabled", CardConfig{}, SecretsConfig{AureaTenantAPIKey: "key"}, 8453, true},
		{"missing return url", CardConfig{Enabled: true}, cardSecrets(), 8453, true},
		{"plain http return url", CardConfig{Enabled: true, ReturnURL: "http://league.fun/wallet"}, cardSecrets(), 8453, true},
		{"live base", CardConfig{Enabled: true, ReturnURL: returnURL}, cardSecrets(), 8453, false},
		{"live wrong chain", CardConfig{Enabled: true, ReturnURL: returnURL}, cardSecrets(), 84532, true},
		{"sandbox live", CardConfig{Enabled: true, IsTestnet: true, ReturnURL: returnURL}, cardSecrets(), 8453, true},
		{"sandbox test", CardConfig{Enabled: true, IsTestnet: true, ReturnURL: returnURL}, cardSecrets(), 84532, false},
		{"disabled resume", CardConfig{ReturnURL: returnURL}, cardSecrets(), 8453, false},
		{"live solana", CardConfig{Enabled: true, SolanaEnabled: true, ReturnURL: returnURL}, cardSecrets(), 8453, false},
		{"sandbox solana", CardConfig{Enabled: true, IsTestnet: true, SolanaEnabled: true, ReturnURL: returnURL}, cardSecrets(), 84532, false},
		{"cloudflare ip header", CardConfig{Enabled: true, IsTestnet: true, ReturnURL: returnURL, ClientIPHeader: "CF-Connecting-IP"}, cardSecrets(), 84532, false},
		{"list ip header", CardConfig{Enabled: true, IsTestnet: true, ReturnURL: returnURL, ClientIPHeader: "X-Forwarded-For"}, cardSecrets(), 84532, true},
		{"secret too short to redact", CardConfig{Enabled: true, ReturnURL: returnURL}, shortSecret(), 8453, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			defer func() {
				if got := recover() != nil; got != tc.panics {
					t.Errorf("panic=%v want %v", got, tc.panics)
				}
			}()
			loadCard(tc.config, tc.secrets, big.NewInt(tc.chain))
		})
	}
}

func shortSecret() SecretsConfig {
	secrets := cardSecrets()
	secrets.AureaTenantAPISecret = strings.Repeat("s", errtrack.MinSecretLength-1)
	return secrets
}

func TestCardPreflightHidesSecretsParseErrors(t *testing.T) {
	dir := t.TempDir()
	configuration := filepath.Join(dir, "config.yaml")
	secrets := filepath.Join(dir, "secrets.yaml")
	if err := os.WriteFile(configuration, []byte("contract:\n  gateway_chain_id: '84532'\ncard:\n  is_testnet: true\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secrets, []byte("aurea_tenant_api_secret: sentinel-value\n\tbad: [sentinel-value\n"), 0600); err != nil {
		t.Fatal(err)
	}
	err := CheckCardDeployment(configuration, secrets, "test")
	if err == nil || strings.Contains(err.Error(), "sentinel") || strings.Contains(err.Error(), "yaml") {
		t.Fatalf("preflight error = %v", err)
	}
}

func TestCardDeploymentPreflight(t *testing.T) {
	for _, tc := range []struct {
		name, environment, cardBlock, chain, secrets string
		valid                                        bool
	}{
		{"dormant test", "test", "enabled: false\n  is_testnet: true", "84532", "", true},
		{"dormant prod", "prod", "enabled: false\n  is_testnet: false", "8453", "", true},
		{"partial secrets", "test", "enabled: false\n  is_testnet: true", "84532", "aurea_tenant_api_key: key\n", false},
		{"enabled missing credentials", "test", "enabled: true\n  is_testnet: true", "84532", "", false},
		{"production sandbox", "prod", "enabled: false\n  is_testnet: true", "8453", "", false},
		{"test live chain", "test", "enabled: false\n  is_testnet: true", "8453", "", false},
		{"configured", "prod", "enabled: true\n  is_testnet: false\n  return_url: " + returnURL, "8453", configuredCardSecretsYAML(), true},
		{"configured missing return url", "prod", "enabled: false\n  is_testnet: false", "8453", configuredCardSecretsYAML(), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			configuration := filepath.Join(dir, "config.yaml")
			secrets := filepath.Join(dir, "secrets.yaml")
			if err := os.WriteFile(configuration, []byte("contract:\n  gateway_chain_id: '"+tc.chain+"'\ncard:\n  "+tc.cardBlock+"\n"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(secrets, []byte(tc.secrets), 0600); err != nil {
				t.Fatal(err)
			}
			if err := CheckCardDeployment(configuration, secrets, tc.environment); (err == nil) != tc.valid {
				t.Fatalf("valid=%v err=%v", tc.valid, err)
			}
		})
	}
}
func configuredCardSecretsYAML() string {
	secrets := cardSecrets()
	return "aurea_tenant_api_key: " + secrets.AureaTenantAPIKey + "\naurea_tenant_api_secret: " + secrets.AureaTenantAPISecret + "\n"
}

func TestDeployWorkflowRunsCardPreflightBeforeShipping(t *testing.T) {
	raw, err := os.ReadFile("../../../../.github/workflows/deploy-api.yml")
	if err != nil {
		t.Fatal(err)
	}
	workflow := string(raw)
	check := strings.Index(workflow, "/usr/local/bin/api --check-card-config")
	archive := strings.Index(workflow, "tar -czf payload.tgz")
	if check < 0 || archive < check {
		t.Fatal("card configuration must pass before the deployment payload is shipped")
	}
	for _, name := range []string{"TEST_AUREA_TENANT_API_KEY", "PROD_AUREA_TENANT_API_KEY", "TEST_AUREA_TENANT_API_SECRET", "PROD_AUREA_TENANT_API_SECRET"} {
		if !strings.Contains(workflow, name+": ${{ secrets."+name+" }}") {
			t.Errorf("missing deployment secret %s", name)
		}
	}
	if strings.Contains(workflow, "CREDENTIALS_KEY") {
		t.Error("the deploy still ships a card credentials key")
	}
}

func TestLoadCardCarriesTheSolanaSwitch(t *testing.T) {
	public := CardConfig{Enabled: true, IsTestnet: true, SolanaEnabled: true, ReturnURL: "https://test.league.fun/wallet"}
	if !loadCard(public, cardSecrets(), big.NewInt(84532)).SolanaEnabled {
		t.Fatal("card.solana_enabled did not reach the service")
	}
}
