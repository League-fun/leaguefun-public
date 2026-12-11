package handlers

import (
	"encoding/base64"
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// respondSolanaSponsor returns the unsigned sponsor_league transaction for the
// sponsor's own wallet to sign; the backend holds no Solana key that spends
// (owner, 2026-09-12). The expected funding state comes from the confirmed
// League account. A join that lands first makes the program refuse the stale
// values, and the operator requests a new transaction.
func (app *App) respondSolanaSponsor(c *gin.Context, league models.League, route chainRoute, amountCents uint, walletAddress string) {
	deployment, known := app.solanaDeployment(route.deployment)
	rpc := app.chains.config.SolanaRPC
	if !known || rpc == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "this server cannot read the league's Solana deployment"})
		return
	}
	sponsor, valid := parseJoinWallet(chainidentity.FamilySolana, walletAddress)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "wallet_address must be the sponsor's Solana wallet"})
		return
	}
	address := solanaprogram.PublicKey(route.reference)
	accounts, _, err := rpc.Accounts(c.Request.Context(), []solanatx.PublicKey{solanatx.PublicKey(address)}, solanatx.Confirmed)
	if err == nil && len(accounts) != 1 {
		err = errors.New("the Solana RPC returned no League account")
	}
	if err != nil {
		c.Error(err)
		return
	}
	if accounts[0] == nil || accounts[0].Owner != solanatx.PublicKey(deployment.Program) {
		c.JSON(http.StatusConflict, gin.H{"error": "this league is not live on chain yet, so it has no prizepool to add to"})
		return
	}
	checkpoint, err := solanaprogram.DecodeLeague(accounts[0].Data)
	if err != nil {
		c.Error(err)
		return
	}
	if reason, ok := solanaSponsorRefusal(checkpoint, time.Now()); !ok {
		c.JSON(http.StatusConflict, gin.H{"error": reason})
		return
	}
	amount := sponsorAtomic(amountCents, solanaPaymentDecimals)
	if !amount.IsUint64() || amount.Sign() == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "amount_cents is out of range"})
		return
	}
	instruction := deployment.SponsorLeague(solanaprogram.PublicKey(sponsor.bytes), address, amount.Uint64())
	c.JSON(http.StatusOK, apimodels.SolanaSponsorResponse{
		LeagueID: uuid.UUID(league.ID).String(), AmountCents: amountCents, Amount: amount.String(),
		Encoding: encodingSolana, Chain: route.chain.key, DeploymentID: route.deployment, SettlementEligibleAt: int64(checkpoint.SettlementEligibleAt),
		Transaction: apimodels.SolanaTransactionRequest{
			Encoding: encodingSolana, Chain: route.chain.key, DeploymentID: route.deployment, From: sponsor.text,
			Instructions: []apimodels.SolanaAccountInstruction{solanaInstructionBody(instruction)},
			LookupTables: app.solanaLookupTables(route.deployment),
		},
	})
}

// solanaSponsorRefusal applies the program's sponsor_league rules, so the panel
// refuses before a wallet signs a transaction that reverts.
func solanaSponsorRefusal(league solanaprogram.League, now time.Time) (string, bool) {
	if league.State != solanaprogram.LeagueOpen {
		return "this league is not open, so it takes no sponsorship", false
	}
	if uint64(now.Unix()) >= league.SettlementEligibleAt {
		return "sponsorship closed at this league's settlement eligibility time", false
	}
	return "", true
}

func solanaInstructionBody(instruction solanatx.Instruction) apimodels.SolanaAccountInstruction {
	accounts := make([]apimodels.SolanaAccountMeta, len(instruction.Accounts))
	for i, account := range instruction.Accounts {
		accounts[i] = apimodels.SolanaAccountMeta{Pubkey: account.Key.String(), IsSigner: account.IsSigner, IsWritable: account.IsWritable}
	}
	return apimodels.SolanaAccountInstruction{
		Program: instruction.Program.String(), Accounts: accounts, Data: base64.StdEncoding.EncodeToString(instruction.Data),
	}
}
