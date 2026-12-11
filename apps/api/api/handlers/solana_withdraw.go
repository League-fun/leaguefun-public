package handlers

import (
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// recipientTokenAccountMissing is the error code for a recipient with no
// usable USDC token account. packages/core API_ERROR_CODES lists it.
const recipientTokenAccountMissing = "recipient_token_account_missing"

// HandleSolanaWithdraw implements POST /users/self/solana/withdraw: the
// unsigned transaction that moves USDC from one of the caller's Solana wallets
// to another wallet. The caller's wallet signs it.
//
// The recipient must already hold a USDC token account that it owns. The
// transaction creates no account: under gas sponsorship the sponsor paid the
// rent, and a recipient that closed the account kept it (docs/DECISIONS.md,
// 2026-11-09).
//
// Responses:
//
//	200 — the transaction
//	400 — a malformed or refused request, including an amount above the balance
//	      and recipient_token_account_missing
//	403 — the sender is not one of the caller's wallets
//	503 — this server has no Solana RPC or does not run the deployment
func (app *App) HandleSolanaWithdraw(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	transfer, ok := app.bindSolanaUSDCTransfer(c)
	if !ok {
		return
	}
	if !app.ownsChainWallet(c, user.PrivyUserID, chainidentity.FamilySolana, transfer.from) {
		c.JSON(http.StatusForbidden, gin.H{"error": "from is not one of your wallets"})
		return
	}
	destination, ok := app.readSolanaUSDCTransfer(c, transfer)
	if !ok {
		return
	}
	if !solanatx.TokenAccountReceives(destination, transfer.deployment.TokenProgram, transfer.deployment.PaymentMint, transfer.recipient()) {
		c.JSON(http.StatusBadRequest, gin.H{"error": recipientTokenAccountMissing})
		return
	}
	c.JSON(http.StatusOK, app.solanaTransaction(transfer.chain.key, transfer.deploymentID, transfer.from.text, transfer.instruction()))
}

// solanaUSDCTransfer is a checked request to move USDC between two Solana
// wallets. The withdraw and the deposit share it.
type solanaUSDCTransfer struct {
	deploymentID string
	deployment   solanaprogram.Deployment
	chain        deploymentChain
	from, to     joinWallet
	amount       uint64
}

func (t solanaUSDCTransfer) sender() solanatx.PublicKey    { return solanatx.PublicKey(t.from.bytes) }
func (t solanaUSDCTransfer) recipient() solanatx.PublicKey { return solanatx.PublicKey(t.to.bytes) }

// instruction is the TransferChecked between the two wallets' token accounts.
func (t solanaUSDCTransfer) instruction() solanatx.Instruction {
	return solanatx.TransferChecked(t.deployment.TokenAccount(t.sender()), t.deployment.PaymentMint,
		t.deployment.TokenAccount(t.recipient()), t.sender(), t.amount, solanaPaymentDecimals, t.deployment.TokenProgram)
}

// bindSolanaUSDCTransfer reads and checks a SolanaWithdrawRequest. It checks
// neither wallet's owner. It writes the error response and returns false on a
// refused request.
func (app *App) bindSolanaUSDCTransfer(c *gin.Context) (solanaUSDCTransfer, bool) {
	var request apimodels.SolanaWithdrawRequest
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return solanaUSDCTransfer{}, false
	}
	if app.chainStore() == nil || app.chains.config.SolanaRPC == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "this server cannot read Solana"})
		return solanaUSDCTransfer{}, false
	}
	deployment, configured := app.solanaDeployment(request.DeploymentID)
	chain, known := app.deploymentOf(c.Request.Context(), request.DeploymentID)
	if !configured || !known {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "this server does not run that Solana deployment"})
		return solanaUSDCTransfer{}, false
	}
	from, valid := parseJoinWallet(chainidentity.FamilySolana, request.From)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "from must be a Solana wallet address"})
		return solanaUSDCTransfer{}, false
	}
	to, valid := parseJoinWallet(chainidentity.FamilySolana, request.To)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "to must be a Solana wallet address"})
		return solanaUSDCTransfer{}, false
	}
	// A token account or a program address is off the curve. Its own token
	// account would be one no wallet controls, so the USDC would be lost.
	if !solanatx.IsOnCurve([32]byte(to.bytes)) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "to must be a wallet address, not a token account"})
		return solanaUSDCTransfer{}, false
	}
	if to.text == from.text {
		c.JSON(http.StatusBadRequest, gin.H{"error": "to is the sending wallet"})
		return solanaUSDCTransfer{}, false
	}
	amount, err := strconv.ParseUint(request.Amount, 10, 64)
	if err != nil || amount == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "amount must be a positive number of atomic units"})
		return solanaUSDCTransfer{}, false
	}
	return solanaUSDCTransfer{deploymentID: request.DeploymentID, deployment: deployment, chain: chain, from: from, to: to, amount: amount}, true
}

// readSolanaUSDCTransfer reads both token accounts in one RPC call and refuses
// an amount above the sender's balance. It returns the recipient's token
// account, nil when none exists. It writes the error response and returns
// false on a refused request.
func (app *App) readSolanaUSDCTransfer(c *gin.Context, t solanaUSDCTransfer) (*solanatx.Account, bool) {
	source, destination := t.deployment.TokenAccount(t.sender()), t.deployment.TokenAccount(t.recipient())
	accounts, _, err := app.chains.config.SolanaRPC.Accounts(c.Request.Context(), []solanatx.PublicKey{source, destination}, solanatx.Confirmed)
	if err != nil {
		c.Error(err)
		return nil, false
	}
	var balance uint64
	if accounts[0] != nil {
		if balance, err = solanatx.TokenAccountAmount(accounts[0].Data); err != nil {
			c.Error(err)
			return nil, false
		}
	}
	if t.amount > balance {
		c.JSON(http.StatusBadRequest, gin.H{"error": "amount is more than the wallet holds"})
		return nil, false
	}
	return accounts[1], true
}
