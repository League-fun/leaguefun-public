package handlers

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// initSolanaProPurchase binds the caller to a Solana wallet for buy_pro and
// returns the instruction. The event reader confirms the purchase through the same
// ConfirmFromPending as Base, keyed by the base58 wallet, so PRO is granted per
// account from either chain (docs/DECISIONS.md 2026-09-23 #3).
func (app *App) initSolanaProPurchase(c *gin.Context, userID models.UserID, req initProPurchaseRequest) {
	deployment, known := app.solanaDeployment(*req.DeploymentID)
	if !known {
		c.JSON(http.StatusBadRequest, gin.H{"error": "unknown_deployment"})
		return
	}
	buyer, valid := parseJoinWallet(chainidentity.FamilySolana, req.WalletAddress)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_wallet_address"})
		return
	}
	ctx := c.Request.Context()
	if !app.ownsChainWallet(c, userID, chainidentity.FamilySolana, buyer) {
		existing, err := app.store.ProPurchase().GetPendingByWallet(ctx, string(deployment.ID), buyer.text)
		if err != nil || existing.UserID != userID {
			c.JSON(http.StatusForbidden, gin.H{"error": errWalletNotOwned})
			return
		}
	}
	config, ok := app.solanaProConfig(c, deployment)
	if !ok {
		return
	}
	if config.ProPrice == 0 {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "pro_purchase_not_configured"})
		return
	}
	price := strconv.FormatUint(config.ProPrice, 10)
	if !app.claimProPending(c, userID, models.PendingProPurchase{DeploymentID: string(deployment.ID), UserID: userID, WalletAddress: buyer.text, Amount: price}) {
		return
	}
	id := string(deployment.ID)
	chain, _ := app.deploymentOf(c.Request.Context(), id)
	c.JSON(http.StatusOK, apimodels.SolanaProPurchaseResponse{
		Encoding: encodingSolana, Chain: chain.key, DeploymentID: id, Amount: price,
		Instruction: solanaInstructionBody(deployment.BuyPro(solanaprogram.PublicKey(buyer.bytes), config.ProPrice)),
	})
}

func (app *App) solanaDeployment(id string) (solanaprogram.Deployment, bool) {
	if app.chains == nil {
		return solanaprogram.Deployment{}, false
	}
	deployment, ok := app.chains.config.SolanaDeployments[id]
	return deployment, ok
}

// claimProPending writes the pending row that attributes the purchase event, or
// reuses the caller's own. It writes the error response and returns false when
// another user holds the wallet's pending row.
func (app *App) claimProPending(c *gin.Context, userID models.UserID, pending models.PendingProPurchase) bool {
	ctx := c.Request.Context()
	_, err := app.store.ProPurchase().CreatePending(ctx, pending)
	if err == nil {
		return true
	}
	if !errors.Is(err, store.ErrProPurchasePendingExists) {
		c.Error(err)
		return false
	}
	existing, gErr := app.store.ProPurchase().GetPendingByWallet(ctx, pending.DeploymentID, pending.WalletAddress)
	switch {
	case gErr == nil && existing.UserID == userID:
		return true
	case gErr == nil:
		c.JSON(http.StatusConflict, gin.H{"error": "pending_purchase_exists"})
		return false
	case app.store.IsErrNotFound(gErr):
		if _, cErr := app.store.ProPurchase().CreatePending(ctx, pending); cErr != nil {
			if errors.Is(cErr, store.ErrProPurchasePendingExists) {
				c.JSON(http.StatusConflict, gin.H{"error": "pending_purchase_exists"})
				return false
			}
			c.Error(cErr)
			return false
		}
		return true
	default:
		c.Error(gErr)
		return false
	}
}

// solanaProConfig reads the deployment's Config account, which holds the PRO
// price. It writes the error response and returns false when it cannot.
func (app *App) solanaProConfig(c *gin.Context, deployment solanaprogram.Deployment) (solanaprogram.Config, bool) {
	rpc := app.chains.config.SolanaRPC
	if rpc == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "pro_purchase_not_configured"})
		return solanaprogram.Config{}, false
	}
	accounts, _, err := rpc.Accounts(c.Request.Context(), []solanatx.PublicKey{solanatx.PublicKey(deployment.Config)}, solanatx.Confirmed)
	if err != nil || len(accounts) != 1 || accounts[0] == nil {
		c.Error(errors.Join(errors.New("read Solana Config account"), err))
		return solanaprogram.Config{}, false
	}
	config, err := solanaprogram.DecodeConfig(accounts[0].Data)
	if err != nil {
		c.Error(err)
		return solanaprogram.Config{}, false
	}
	return config, true
}

// respondSolanaProPrice answers GET /pro/price?deployment_id= for a Solana
// deployment from its Config account.
func (app *App) respondSolanaProPrice(c *gin.Context, id string) {
	deployment, known := app.solanaDeployment(id)
	if !known {
		c.JSON(http.StatusBadRequest, gin.H{"error": "unknown_deployment"})
		return
	}
	config, ok := app.solanaProConfig(c, deployment)
	if !ok {
		return
	}
	if config.ProPrice == 0 {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "pro_purchase_not_configured"})
		return
	}
	price := strconv.FormatUint(config.ProPrice, 10)
	c.JSON(http.StatusOK, proPriceResponse{Price: price, PriceDecimal: formatAtomicAsDecimal(price, solanaPaymentDecimals), TokenDecimals: solanaPaymentDecimals})
}
