package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseChainsAcceptsCAIP2Keys(t *testing.T) {
	chains, err := parseChains([]ChainDisplay{
		{Key: " eip155:8453 ", Name: " Base ", ExplorerTx: "https://basescan.org/tx/{}", ExplorerAddress: "https://basescan.org/address/{}"},
		{Key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", Name: "Solana devnet", ExplorerTx: "https://explorer.solana.com/tx/{}?cluster=devnet"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if chains[0].Key != "eip155:8453" || chains[0].Name != "Base" || chains[1].ExplorerAddress != "" {
		t.Fatalf("chains = %+v", chains)
	}
}

func TestParseChainsRefusesAMalformedEntry(t *testing.T) {
	for name, entry := range map[string]ChainDisplay{
		"family key":     {Key: "evm", Name: "Base"},
		"no chain id":    {Key: "eip155:", Name: "Base"},
		"short genesis":  {Key: "solana:EtWT", Name: "Solana"},
		"empty name":     {Key: "eip155:8453"},
		"no placeholder": {Key: "eip155:8453", Name: "Base", ExplorerTx: "https://basescan.org/tx/"},
		"http explorer":  {Key: "eip155:8453", Name: "Base", ExplorerTx: "http://basescan.org/tx/{}"},
		"script link":    {Key: "eip155:8453", Name: "Base", ExplorerAddress: "javascript:alert({})"},
		"no host":        {Key: "eip155:8453", Name: "Base", ExplorerTx: "https:///tx/{}"},
	} {
		if _, err := parseChains([]ChainDisplay{entry}); err == nil {
			t.Errorf("%s: accepted %+v", name, entry)
		}
	}
	duplicate := ChainDisplay{Key: "eip155:8453", Name: "Base"}
	if _, err := parseChains([]ChainDisplay{duplicate, duplicate}); err == nil {
		t.Error("duplicate key accepted")
	}
}

func TestLoadConfigReadsChains(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	body := strings.Join([]string{
		"coingecko: {plan: demo}",
		"leagues: {matchmaking_interval: 12h}",
		"chains:",
		`  - {key: "eip155:84532", name: "Base Sepolia", explorer_tx: "https://sepolia.basescan.org/tx/{}"}`,
	}, "\n")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	app, _ := LoadConfig("development", path)
	if len(app.Chains) != 1 || app.Chains[0].Name != "Base Sepolia" {
		t.Fatalf("chains = %+v", app.Chains)
	}
}
