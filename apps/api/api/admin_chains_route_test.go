package main

import (
	"os"
	"strings"
	"testing"
)

func TestAdminChainRoutesRequireAdmin(t *testing.T) {
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	if !strings.Contains(src, `admin := router.Group("/admin", mw.RequireAdmin())`) {
		t.Fatal("the /admin group is not gated by mw.RequireAdmin() in main.go")
	}
	for _, route := range []string{
		`admin.GET("/chains", app.HandleAdminListChains)`,
		`admin.GET("/chains/:key", app.HandleAdminGetChain)`,
		`admin.GET("/reports/daily", app.HandleAdminDailyReport)`,
		`admin.POST("/reports/recompute", app.HandleAdminRecomputeReport)`,
	} {
		if !strings.Contains(src, route) {
			t.Fatalf("missing gated route %s", route)
		}
	}
	if strings.Contains(src, `admin.GET("/signer"`) {
		t.Fatal("the retired /admin/signer route is still registered")
	}
}

func TestBaseDeploymentExpectedReadsTheCommittedManifest(t *testing.T) {
	mainnet := baseDeploymentExpected("0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB")
	if mainnet == nil || mainnet.ChainID != 8453 || mainnet.Proxy == "" {
		t.Fatalf("mainnet deployment = %+v", mainnet)
	}
	if unknown := baseDeploymentExpected("0x0000000000000000000000000000000000000001"); unknown != nil {
		t.Fatalf("unknown deployment = %+v", unknown)
	}
	sepolia := baseDeploymentExpected("0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7")
	if sepolia == nil || sepolia.ChainID != 84532 || sepolia.Proxy == mainnet.Proxy {
		t.Fatalf("Sepolia deployment = %+v", sepolia)
	}
}
