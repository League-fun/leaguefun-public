package handlers

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
)

var (
	errSolanaUnreadable = errors.New("this server cannot read the league's Solana deployment")
	errSolanaNotLive    = errors.New("this league is not live on chain yet")
	// The token account error codes are in packages/core API_ERROR_CODES.
	// errSolanaTokenAccountClosed: the sponsor paid for the wallet's account,
	// and the account is gone.
	errSolanaTokenAccountClosed = errors.New("solana_token_account_closed")
	// errSolanaTokenAccountUnusable: an account is at the address, and it
	// cannot pay the entry: frozen, owned by another wallet, or no USDC account.
	errSolanaTokenAccountUnusable = errors.New("solana_token_account_unusable")
	// errSolanaTokenAccountPending: the wallet's join of another league offers
	// the create, and its voucher is still live.
	errSolanaTokenAccountPending = errors.New("solana_token_account_pending")
)

// respondSolanaReadError answers a failed read of a Solana account a player
// transaction is built from.
func respondSolanaReadError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, errSolanaNotLive), errors.Is(err, errSolanaTokenAccountClosed),
		errors.Is(err, errSolanaTokenAccountUnusable), errors.Is(err, errSolanaTokenAccountPending):
		c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
	case errors.Is(err, errSolanaUnreadable):
		// A wrapped RPC error stays out of the player's answer.
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": errSolanaUnreadable.Error()})
	default:
		c.Error(err)
	}
}

// respondSolanaJoinReadError is respondSolanaReadError on the join route, where
// the 503 also logs the RPC error that caused it.
func (app *App) respondSolanaJoinReadError(c *gin.Context, league models.League, err error) {
	if errors.Is(err, errSolanaUnreadable) {
		app.respondJoinUnavailable(c, league, causeSolanaUnreadable, err, gin.H{"error": errSolanaUnreadable.Error()})
		return
	}
	respondSolanaReadError(c, err)
}

// solanaLeague reads a League account at confirmed commitment, the state the
// next transaction lands against.
func (app *App) solanaLeague(ctx context.Context, deployment solanaprogram.Deployment, league solanaprogram.PublicKey) (solanaprogram.League, error) {
	rpc := app.chains.config.SolanaRPC
	if rpc == nil {
		return solanaprogram.League{}, errSolanaUnreadable
	}
	accounts, _, err := rpc.Accounts(ctx, []solanatx.PublicKey{league}, solanatx.Confirmed)
	if err == nil && len(accounts) != 1 {
		err = errors.New("the Solana RPC returned no League account")
	}
	if err != nil {
		return solanaprogram.League{}, err
	}
	if accounts[0] == nil || accounts[0].Owner != deployment.Program {
		return solanaprogram.League{}, errSolanaNotLive
	}
	return solanaprogram.DecodeLeague(accounts[0].Data)
}

func (app *App) solanaDeploymentOf(id string) (solanaprogram.Deployment, error) {
	deployment, ok := app.solanaDeployment(id)
	if !ok {
		return solanaprogram.Deployment{}, fmt.Errorf("Solana deployment %s is not configured", id)
	}
	return deployment, nil
}

// solanaTransaction is the wire form of instructions one wallet signs.
func (app *App) solanaTransaction(chain, deployment, from string, instructions ...solanatx.Instruction) apimodels.SolanaTransactionRequest {
	bodies := make([]apimodels.SolanaAccountInstruction, len(instructions))
	for i, instruction := range instructions {
		bodies[i] = solanaInstructionBody(instruction)
	}
	return apimodels.SolanaTransactionRequest{
		Encoding: encodingSolana, Chain: chain, DeploymentID: deployment, From: from,
		Instructions: bodies, LookupTables: app.solanaLookupTables(deployment),
	}
}

// solanaJoinTransaction places the voucher's verification immediately before
// the join, after create when the wallet's token account needs one.
func (app *App) solanaJoinTransaction(ctx context.Context, route chainRoute, w joinWallet, voucher solanavoucher.Voucher, create *solanatx.Instruction) (apimodels.SolanaTransactionRequest, error) {
	deployment, err := app.solanaDeploymentOf(route.deployment)
	if err != nil {
		return apimodels.SolanaTransactionRequest{}, err
	}
	if _, err := app.solanaLeague(ctx, deployment, voucher.League); err != nil {
		return apimodels.SolanaTransactionRequest{}, err
	}
	if create == nil {
		return app.solanaTransaction(route.chain.key, route.deployment, w.text, voucher.Verification, voucher.Instruction), nil
	}
	return app.solanaTransaction(route.chain.key, route.deployment, w.text, *create, voucher.Verification, voucher.Instruction), nil
}

// solanaJoinAccountCreate returns the create of the wallet's token account for
// a join of league whose voucher lives until offeredUntil, or nil when the
// wallet holds a usable account. join_league requires the account even for a
// free league. Gas sponsorship pays the rent of a created account, and its
// owner keeps the rent when it closes the account, so the sponsor pays for
// each wallet's account once, by the API's own record (docs/DECISIONS.md,
// 2026-11-09).
func (app *App) solanaJoinAccountCreate(ctx context.Context, route chainRoute, league models.LeagueID, w joinWallet, offeredUntil time.Time) (*solanatx.Instruction, error) {
	deployment, err := app.solanaDeploymentOf(route.deployment)
	if err != nil {
		return nil, err
	}
	rpc := app.chains.config.SolanaRPC
	if rpc == nil {
		return nil, errSolanaUnreadable
	}
	wallet := solanatx.PublicKey(w.bytes)
	accounts, _, err := rpc.Accounts(ctx, []solanatx.PublicKey{deployment.TokenAccount(wallet)}, solanatx.Confirmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errSolanaUnreadable, err)
	}
	if solanatx.TokenAccountReceives(accounts[0], deployment.TokenProgram, deployment.PaymentMint, wallet) {
		return nil, nil
	}
	// Anyone can send SOL to the address. The associated token program still
	// creates the account on such a plain address, so it does not block the join.
	plain := accounts[0] != nil && accounts[0].Owner == solanatx.SystemProgram && len(accounts[0].Data) == 0
	if accounts[0] != nil && !plain {
		return nil, errSolanaTokenAccountUnusable
	}
	// An offer that ended can still land until the event reader passes its
	// expiry and the margin, as with a pending team (scheduler expirePending).
	// A reader with no finished pass frees nothing.
	through, err := app.chainStore().DeploymentProcessedThrough(ctx, route.deployment)
	if err != nil {
		return nil, err
	}
	var freeBefore time.Time
	if through != nil {
		freeBefore = through.Add(-solanavoucher.FinalityMargin)
	}
	taken, landed, err := app.chainStore().TakeSolanaTokenAccountCreate(ctx, route.deployment, w.text, league, offeredUntil, freeBefore)
	switch {
	case err != nil:
		return nil, err
	case landed:
		return nil, errSolanaTokenAccountClosed
	case !taken:
		return nil, errSolanaTokenAccountPending
	}
	create, err := solanatx.CreateAssociatedTokenAccount(wallet, wallet, deployment.PaymentMint, deployment.TokenProgram)
	if err != nil {
		return nil, err
	}
	return &create, nil
}

func (app *App) solanaCreateTransaction(chain string, deployment solanaprogram.Deployment, creator joinWallet, voucher solanavoucher.Voucher) apimodels.SolanaTransactionRequest {
	return app.solanaTransaction(chain, string(deployment.ID), creator.text, voucher.Verification, voucher.Instruction)
}

func (app *App) solanaReferralChains(ctx context.Context, userID models.UserID) []apimodels.ReferralChainBalance {
	balances := []apimodels.ReferralChainBalance{}
	cs := app.chainStore()
	if cs == nil || len(app.chains.config.SolanaOrder) == 0 {
		return balances
	}
	wallets, err := cs.VerifiedChainWallets(ctx, userID, uint8(chainidentity.FamilySolana))
	if err != nil {
		slog.Error("read verified Solana wallets", "user", userID, "err", err)
		return balances
	}
	for _, id := range app.chains.config.SolanaOrder {
		deployment, configured := app.solanaDeployment(id)
		chain, known := app.deploymentOf(ctx, id)
		if !configured || !known {
			continue
		}
		for _, wallet := range wallets {
			balance, err := app.solanaReferralBalance(ctx, deployment, chain, wallet)
			if err != nil {
				slog.Error("read Solana referral balance", "deployment", id, "err", err)
				continue
			}
			balances = append(balances, balance)
		}
	}
	return balances
}

// solanaReferralBalance reads the referrer's ReferralBalance account, the
// program's own record of what the referrer can claim.
func (app *App) solanaReferralBalance(ctx context.Context, deployment solanaprogram.Deployment, chain deploymentChain, wallet []byte) (apimodels.ReferralChainBalance, error) {
	if len(wallet) != 32 {
		return apimodels.ReferralChainBalance{}, fmt.Errorf("a verified Solana wallet is %d bytes", len(wallet))
	}
	rpc := app.chains.config.SolanaRPC
	if rpc == nil {
		return apimodels.ReferralChainBalance{}, errSolanaUnreadable
	}
	referrer := solanaprogram.PublicKey(wallet)
	accounts, _, err := rpc.Accounts(ctx, []solanatx.PublicKey{deployment.ReferralBalance(referrer)}, solanatx.Confirmed)
	if err != nil {
		return apimodels.ReferralChainBalance{}, err
	}
	var claimable uint64
	if len(accounts) == 1 && accounts[0] != nil && accounts[0].Owner == deployment.Program {
		if claimable, err = solanaprogram.DecodeReferralBalance(accounts[0].Data); err != nil {
			return apimodels.ReferralChainBalance{}, err
		}
	}
	balance := apimodels.ReferralChainBalance{
		Chain: chain.key, ChainName: chain.name, DeploymentID: string(deployment.ID), Encoding: encodingSolana,
		Wallet: referrer.String(), Claimable: strconv.FormatUint(claimable, 10),
	}
	if claimable > 0 {
		body := solanaInstructionBody(deployment.ClaimReferral(referrer))
		balance.Instruction = &body
	}
	return balance, nil
}
