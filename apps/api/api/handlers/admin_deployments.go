package handlers

import (
	"context"
	"fmt"
	"net/http"
	"sort"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// adminDeploymentRow is one deployment an operator can create leagues on.
type adminDeploymentRow struct {
	ID        string `json:"id"`
	Chain     string `json:"chain"`
	ChainName string `json:"chain_name"`
	// Name is the operator's config key for the deployment.
	Name string `json:"name"`
	// Default marks the deployment a create that names none resolves to.
	Default bool `json:"default"`
	// Schedulable is false for a deployment this box cannot create scheduled
	// leagues on, which a schedule create refuses.
	Schedulable bool `json:"schedulable"`
}

// adminChainRow is one chain a page can filter by and link into.
type adminChainRow struct {
	Key             string `json:"key"`
	Name            string `json:"name"`
	ExplorerTx      string `json:"explorer_tx"`
	ExplorerAddress string `json:"explorer_address"`
}

// HandleAdminListDeployments implements GET /admin/deployments: the
// deployments this box creates leagues on, the Base deployment first, and every
// chain a registered deployment or config.yaml names, config order first.
func (app *App) HandleAdminListDeployments(c *gin.Context) {
	rows := []adminDeploymentRow{}
	chains := []adminChainRow{}
	if app.chains == nil {
		c.JSON(http.StatusOK, gin.H{"deployments": rows, "chains": chains})
		return
	}
	registered := app.deployments(c.Request.Context(), "")
	row := func(id, name string, isDefault, schedulable bool) (adminDeploymentRow, bool) {
		chain, ok := registered[id]
		return adminDeploymentRow{ID: id, Chain: chain.key, ChainName: chain.name, Name: name, Default: isDefault, Schedulable: schedulable}, ok
	}
	if base, ok := row(app.chains.config.BaseDeployment, "base", true, true); ok {
		rows = append(rows, base)
	}
	solana := make([]adminDeploymentRow, 0, len(app.chains.config.SolanaDeployments))
	for id := range app.chains.config.SolanaDeployments {
		if deployment, ok := row(id, app.chains.config.SolanaKeys[id], false, app.solanaSchedulable(id)); ok {
			solana = append(solana, deployment)
		}
	}
	sort.Slice(solana, func(i, j int) bool { return solana[i].Name < solana[j].Name })
	rows = append(rows, solana...)

	listed := map[string]bool{}
	for _, chain := range app.chains.config.Chains {
		listed[chain.Key] = true
		chains = append(chains, adminChainRow{Key: chain.Key, Name: chain.Name, ExplorerTx: chain.ExplorerTx, ExplorerAddress: chain.ExplorerAddress})
	}
	var unnamed []string
	for _, deployment := range registered {
		if !listed[deployment.key] {
			listed[deployment.key] = true
			unnamed = append(unnamed, deployment.key)
		}
	}
	sort.Strings(unnamed)
	for _, key := range unnamed {
		chains = append(chains, adminChainRow{Key: key, Name: key})
	}
	c.JSON(http.StatusOK, gin.H{"deployments": rows, "chains": chains})
}

// adminChainFilter parses the admin league list's chain and deployment_id. A
// chain with no registered deployment matches no league.
func (app *App) adminChainFilter(ctx context.Context, chain, deployment string) (store.LeagueChainFilter, error) {
	var filter store.LeagueChainFilter
	if chain == "" && deployment == "" {
		return filter, nil
	}
	registered := app.deployments(ctx, deployment)
	if deployment != "" {
		if _, known := registered[deployment]; !known {
			return filter, fmt.Errorf("invalid deployment_id %q", deployment)
		}
		filter.DeploymentID = deployment
	}
	if chain == "" {
		return filter, nil
	}
	for _, candidate := range registered {
		if candidate.key == chain {
			filter.Chain = &store.ChainIdentity{Family: uint8(candidate.family), NetworkIdentity: candidate.network}
			return filter, nil
		}
	}
	for _, configured := range app.configuredChains() {
		if configured == chain {
			filter.DeploymentID = noDeployment
			return filter, nil
		}
	}
	return filter, fmt.Errorf("invalid chain %q", chain)
}

// noDeployment is a deployment ID no row can hold, so a filter on a chain with
// no deployment returns nothing.
const noDeployment = "lfd1_none"

func (app *App) configuredChains() []string {
	if app.chains == nil {
		return nil
	}
	keys := make([]string, 0, len(app.chains.config.Chains))
	for _, chain := range app.chains.config.Chains {
		keys = append(keys, chain.Key)
	}
	return keys
}
