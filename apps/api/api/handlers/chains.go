package handlers

import (
	"net/http"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// HandleGetChains lists the chains this box takes leagues on: the Base
// deployment first, then each Solana deployment in config order.
func (app *App) HandleGetChains(c *gin.Context) {
	chains := []apimodels.ChainResponse{}
	if app.chains == nil {
		c.JSON(http.StatusOK, chains)
		return
	}
	ctx := c.Request.Context()
	cfg := app.chains.config
	if base, ok := app.deploymentOf(ctx, cfg.BaseDeployment); ok && cfg.BaseDeployment != "" {
		entry := app.chainEntry(base, cfg.BaseDeployment, encodingEVM)
		if cfg.BasePaymentToken != (common.Address{}) {
			entry.PaymentToken = cfg.BasePaymentToken.Hex()
		}
		entry.TokenDecimals = app.TokenDecimals
		if entry.TokenDecimals == 0 {
			entry.TokenDecimals = 6
		}
		entry.ChainID, entry.Gateway = cfg.BaseChainID, cfg.BaseGateway
		chains = append(chains, entry)
	}
	for _, id := range cfg.SolanaOrder {
		chain, ok := app.deploymentOf(ctx, id)
		deployment, configured := cfg.SolanaDeployments[id]
		if !ok || !configured {
			continue
		}
		entry := app.chainEntry(chain, id, encodingSolana)
		entry.PaymentToken = solanatx.PublicKey(deployment.PaymentMint).String()
		entry.TokenDecimals = solanaPaymentDecimals
		entry.Program = solanatx.PublicKey(deployment.Program).String()
		tables := app.solanaLookupTables(id)
		entry.LookupTables = &tables
		chains = append(chains, entry)
	}
	c.Header("Cache-Control", "public, max-age=60")
	c.JSON(http.StatusOK, chains)
}

func (app *App) chainEntry(chain deploymentChain, deployment, encoding string) apimodels.ChainResponse {
	entry := apimodels.ChainResponse{Key: chain.key, Name: chain.name, Encoding: encoding, DeploymentID: deployment}
	if display, ok := app.chainDisplay(chain.key); ok {
		entry.ExplorerTx, entry.ExplorerAddress = display.ExplorerTx, display.ExplorerAddress
	}
	return entry
}

func (app *App) chainDisplay(key string) (config.ChainDisplay, bool) {
	for _, chain := range app.chains.config.Chains {
		if chain.Key == key {
			return chain, true
		}
	}
	return config.ChainDisplay{}, false
}

// solanaLookupTables is never nil, so a transaction always carries the key.
func (app *App) solanaLookupTables(deployment string) []string {
	if app.chains == nil || len(app.chains.config.SolanaLookupTables[deployment]) == 0 {
		return []string{}
	}
	return app.chains.config.SolanaLookupTables[deployment]
}
