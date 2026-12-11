package handlers

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// errPrivyUnavailable is the error code when the deposit cannot read the
// caller's wallet roles from Privy.
const errPrivyUnavailable = "privy_unavailable"

// solanaWalletRoles is the Privy lookup that gives each linked Solana wallet
// its role.
type solanaWalletRoles interface {
	GetSolanaLinkedWallets(ctx context.Context, privyUserID models.UserID) ([]privy.SolanaLinkedWallet, error)
}

var (
	_ solanaWalletRoles = (*privy.Client)(nil)
	_ solanaWalletRoles = (*privy.MockResolver)(nil)
)

// HandleSolanaDeposit implements POST /users/self/solana/deposit: the unsigned
// transaction that moves USDC from a Solana wallet the caller brought (Phantom,
// Solflare, a Mobile Wallet Adapter wallet) into the caller's League.fun
// Solana wallet. The brought wallet signs it and pays the fee and any rent.
//
// The roles come from Privy only. user_chain_wallets and WalletMembership
// cannot tell a managed wallet from a brought one, so a Privy failure refuses
// the request.
//
// Responses:
//
//	200 — the transaction
//	400 — a malformed or refused request, including an amount above the balance
//	      and solana_token_account_unusable
//	403 — from is not a wallet the caller brought, or to is not the caller's
//	      League.fun wallet
//	502 — Privy did not answer (privy_unavailable)
//	503 — this server has no Privy lookup (privy_unavailable), no Solana RPC,
//	      or does not run the deployment
func (app *App) HandleSolanaDeposit(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	transfer, ok := app.bindSolanaUSDCTransfer(c)
	if !ok {
		return
	}
	roles, ok := app.PrivyWallet.(solanaWalletRoles)
	if !ok {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": errPrivyUnavailable})
		return
	}
	wallets, err := roles.GetSolanaLinkedWallets(c.Request.Context(), user.PrivyUserID)
	if err != nil {
		slog.Warn("read Privy Solana wallet roles", "user", user.PrivyUserID, "err", err)
		c.JSON(http.StatusBadGateway, gin.H{"error": errPrivyUnavailable})
		return
	}
	if !linksSolanaWallet(wallets, transfer.from, isBroughtSolanaWallet) {
		c.JSON(http.StatusForbidden, gin.H{"error": "from is not a wallet you brought"})
		return
	}
	// The web signs Solana only from the managed wallet at HD index 0
	// (docs/DECISIONS.md, 2026-09-29 #2). USDC in another wallet splits the
	// account's money.
	if !linksSolanaWallet(wallets, transfer.to, isSigningSolanaWallet) {
		c.JSON(http.StatusForbidden, gin.H{"error": "to is not your League.fun Solana wallet"})
		return
	}
	destination, ok := app.readSolanaUSDCTransfer(c, transfer)
	if !ok {
		return
	}
	deployment, recipient := transfer.deployment, transfer.recipient()
	if solanatx.TokenAccountReceives(destination, deployment.TokenProgram, deployment.PaymentMint, recipient) {
		c.JSON(http.StatusOK, app.solanaTransaction(transfer.chain.key, transfer.deploymentID, transfer.from.text, transfer.instruction()))
		return
	}
	// Anyone can send SOL to the address. The associated token program still
	// creates the account on such a plain address, as the join does.
	plain := destination != nil && destination.Owner == solanatx.SystemProgram && len(destination.Data) == 0
	if destination != nil && !plain {
		c.JSON(http.StatusBadRequest, gin.H{"error": errSolanaTokenAccountUnusable.Error()})
		return
	}
	create, err := solanatx.CreateAssociatedTokenAccount(transfer.sender(), recipient, deployment.PaymentMint, deployment.TokenProgram)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, app.solanaTransaction(transfer.chain.key, transfer.deploymentID, transfer.from.text, create, transfer.instruction()))
}

// isBroughtSolanaWallet accepts a wallet the user linked from outside Privy.
func isBroughtSolanaWallet(w privy.SolanaLinkedWallet) bool { return !w.Embedded && !w.Imported }

// isSigningSolanaWallet accepts the managed wallet at HD index 0. A wallet with
// no index is refused, because nothing shows that it is index 0.
func isSigningSolanaWallet(w privy.SolanaLinkedWallet) bool {
	return w.Embedded && !w.Imported && w.WalletIndex != nil && *w.WalletIndex == 0
}

// linksSolanaWallet reports whether a wallet that role accepts is w. It
// compares raw bytes, because base58 text is case-sensitive.
func linksSolanaWallet(wallets []privy.SolanaLinkedWallet, w joinWallet, role func(privy.SolanaLinkedWallet) bool) bool {
	for _, linked := range wallets {
		parsed, valid := parseJoinWallet(chainidentity.FamilySolana, linked.Address)
		if valid && role(linked) && bytes.Equal(parsed.bytes, w.bytes) {
			return true
		}
	}
	return false
}
