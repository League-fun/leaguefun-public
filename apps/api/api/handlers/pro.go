package handlers

import (
	"log/slog"
	"net/http"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// proPriceResponse is the wire shape of GET /pro/price. Amounts are strings to
// preserve uint256 precision through JSON.
type proPriceResponse struct {
	Price         string `json:"price"`
	PriceDecimal  string `json:"price_decimal"`
	TokenDecimals uint8  `json:"token_decimals"`
}

// initProPurchaseResponse carries what the frontend needs to construct the
// approve(gateway, amount) and buyPRO(amount) calls.
type initProPurchaseResponse struct {
	Amount         string `json:"amount"`
	GatewayAddress string `json:"gateway_address"`
	TokenAddress   string `json:"token_address"`
}

type initProPurchaseRequest struct {
	WalletAddress string `json:"wallet_address" binding:"required"`
	// DeploymentID names a Solana deployment; absent means the Base Gateway.
	DeploymentID *string `json:"deployment_id"`
}

// HandleGetProPrice returns the current PRO price as an atomic-unit string and
// a decimal string. Public. 503 pro_purchase_not_configured when proPrice() is
// 0, the state before setProPrice has been called.
func (app *App) HandleGetProPrice(c *gin.Context) {
	if id := c.Query("deployment_id"); id != "" && (app.chains == nil || id != app.chains.config.BaseDeployment) {
		app.respondSolanaProPrice(c, id)
		return
	}
	price, err := app.GatewayClient.Gateway.ProPrice(nil)
	if err != nil {
		c.Error(err)
		return
	}
	if price == nil || price.Sign() == 0 {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "pro_purchase_not_configured"})
		return
	}

	priceStr := price.String()
	c.JSON(http.StatusOK, proPriceResponse{
		Price:         priceStr,
		PriceDecimal:  formatAtomicAsDecimal(priceStr, app.TokenDecimals),
		TokenDecimals: app.TokenDecimals,
	})
}

// HandleInitProPurchase inserts a pending_pro_purchases row binding the
// authenticated user to the wallet they are about to send buyPRO from, and
// returns the contract surface for approve(gateway, amount) + buyPRO(amount).
//
// Idempotent for the same user: an open pending row for this wallet that
// belongs to the caller is reused with 200. 409 is for a pending row owned by
// a different user, where reuse would mis-attribute the ProBought event.
//
// Errors:
//   - 400 invalid_wallet_address — wallet_address is not a hex address.
//   - 409 pending_purchase_exists — open pending row for this wallet owned by a
//     different user (UNIQUE(deployment_id, LOWER(wallet_address)) in DB).
//   - 503 pro_purchase_not_configured — no Base deployment is registered, or
//     the chain returned proPrice() == 0.
func (app *App) HandleInitProPurchase(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var req initProPurchaseRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if req.DeploymentID != nil {
		app.initSolanaProPurchase(c, userID, req)
		return
	}
	if !common.IsHexAddress(req.WalletAddress) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_wallet_address"})
		return
	}

	if app.chains == nil || app.chains.config.BaseDeployment == "" {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "pro_purchase_not_configured"})
		return
	}
	deployment := app.chains.config.BaseDeployment

	// The caller may only bind a wallet they own: the scheduler attributes the
	// on-chain ProBought event to the pending row by buyer address, so naming a
	// victim's wallet and waiting for their buyPRO would collect their badge.
	//
	// Before both chain RPCs, so an unauthorized caller cannot drive an eth_call.
	if !app.requireProPurchaseWallet(c, userID, deployment, req.WalletAddress) {
		return
	}

	// buyPRO reverts unless amount == _proPrice; surfacing the price lets the
	// frontend skip a doomed approve/buyPRO when the contract is unconfigured.
	price, err := app.GatewayClient.Gateway.ProPrice(nil)
	if err != nil {
		c.Error(err)
		return
	}
	if price == nil || price.Sign() == 0 {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "pro_purchase_not_configured"})
		return
	}

	// TODO(perf): GetPaymentTokenMetadata is an RPC per call; the token address
	// rarely changes after deploy, so it could be cached on App at boot.
	tokenAddr, _, err := app.GatewayClient.GetPaymentTokenMetadata(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}

	pending := models.PendingProPurchase{
		DeploymentID:  deployment,
		UserID:        userID,
		WalletAddress: wallet.Normalize(req.WalletAddress),
		Amount:        price.String(),
	}
	if !app.claimProPending(c, userID, pending) {
		return
	}

	c.JSON(http.StatusOK, initProPurchaseResponse{
		Amount:         price.String(),
		GatewayAddress: app.GatewayClient.Address.Hex(),
		TokenAddress:   tokenAddr.Hex(),
	})
}

// requireProPurchaseWallet is requireWalletOwnership plus one exemption: an
// open pending row for this wallet that already belongs to the caller was
// validated when it was written, and refusing the retry would turn a Privy blip
// into a failure to resume a purchase. HandleInitProPurchase discovers a retry
// only from the INSERT's unique violation, so the exemption is evaluated on the
// refusal path, where the extra read costs nothing in the common case.
//
// The refusal is byte-identical to requireWalletOwnership's, so "a pending row
// exists for that wallet" is not leaked to a caller who does not own it.
func (app *App) requireProPurchaseWallet(c *gin.Context, userID models.UserID, deployment, addr string) bool {
	ctx := c.Request.Context()
	if app.WalletMembership != nil {
		if owned, _ := app.WalletMembership.IsOwned(ctx, userID, addr); owned {
			return true
		}
	}
	// Refusal path only.
	if existing, err := app.store.ProPurchase().GetPendingByWallet(ctx, deployment, addr); err == nil && existing.UserID == userID {
		slog.Info("pro purchase: ownership check bypassed for same-user pending retry", "user", userID)
		return true
	}
	slog.Warn("wallet ownership refused", "user", userID, "site", "pro_purchase_init", "requested_wallet", addr)
	c.JSON(http.StatusForbidden, gin.H{"error": errWalletNotOwned})
	return false
}
