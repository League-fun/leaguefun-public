package handlers

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// sponsorMineTimeout bounds the wait for the approve and the sponsorship. It is
// generous because a stuck sponsorship is an operator staring at a spinner, and
// bounded because a wedged node must answer rather than hold the request open.
const sponsorMineTimeout = 90 * time.Second

// errSponsorNotDeployed is the one failure an operator can do nothing about.
var errSponsorNotDeployed = errors.New("gateway does not implement sponsorLeague")

// errSponsorReverted marks a transaction that mined with status 0.
//
// It is the opposite of an unknown outcome: the receipt is proof the transfer
// did NOT happen, so retrying is both safe and necessary. A timeout has no
// receipt and no proof, and that is the only case the operator must not retry.
var errSponsorReverted = errors.New("the sponsorship transaction reverted")

// HandleAdminSponsorLeague implements POST /admin/leagues/:league_id/sponsor.
//
// Any league still ACTIVE on chain can be topped up, whoever created it and
// whether or not its schedule asked for a seed (owner, 2026-09-11). That is why
// this is an action on the league rather than a page of its own: a shortfall is
// a state of one league, and so is the answer to it.
//
// It is NOT the mechanism a scheduled league's seed uses.
// `voucher.initialPrizepool` draws on the Gateway's own allocable excess and can
// only happen at createLeague. `sponsorLeague` moves the CALLER's tokens into an
// existing league's prizepool, so this path needs a balance and an allowance
// where the seed path needs neither.
//
// The caller is the backend signer, the same key the scheduler creates leagues
// with — no second custody surface. `docs/DECISIONS.md` 2026-09-10 §4 is the
// call that an admin mutation may spend gas and move money.
//
// A Gateway that does not implement `sponsorLeague` answers 501 here rather than
// a bare revert an operator has to decode. The mainnet Gateway implements it for
// Merkle leagues since the 2026-10-22 upgrade
// (packages/contracts/deployments/base-mainnet.json).
//
// A Solana league answers with an unsigned sponsor_league transaction for the
// sponsor's own wallet instead (respondSolanaSponsor).
func (app *App) HandleAdminSponsorLeague(c *gin.Context) {
	id, err := uuid.Parse(c.Param("league_id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "league_id is not a uuid"})
		return
	}
	var body struct {
		AmountCents uint `json:"amount_cents"`
		// WalletAddress is the sponsor's wallet on a Solana league; Base ignores it.
		WalletAddress string `json:"wallet_address"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if body.AmountCents == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "amount_cents must be greater than 0"})
		return
	}

	ctx := c.Request.Context()
	// nil user: this is the trusted internal path, and an operator sponsors a
	// hidden league the same as any other.
	league, err := app.store.League().GetByID(ctx, models.LeagueID(id), nil)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "league_not_found"})
			return
		}
		c.Error(err)
		return
	}
	if !app.refuseSponsorWithBots(c, league) {
		return
	}
	route, bound, err := app.routeLeague(ctx, league)
	if err != nil {
		respondRouteError(c, err)
		return
	}
	if bound && route.family == chainidentity.FamilySolana {
		app.respondSolanaSponsor(c, league, route, body.AmountCents, body.WalletAddress)
		return
	}
	if reason, ok := sponsorRefusal(league); !ok {
		c.JSON(http.StatusConflict, gin.H{"error": reason})
		return
	}
	if app.GatewayClient == nil || app.SponsorSigner == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error": "this server holds no signer key, so it cannot send a sponsorship"})
		return
	}

	onChainID := new(big.Int).SetUint64(*league.ContractLeagueID)
	amount := sponsorAtomic(body.AmountCents, app.TokenDecimals)
	broadcast, err := sponsorOnChain(ctx, app.GatewayClient, app.SponsorSigner, onChainID, amount)
	if err != nil {
		if errors.Is(err, errSponsorNotDeployed) {
			c.JSON(http.StatusNotImplemented, gin.H{
				"error": "this Gateway does not implement sponsorLeague; it needs an upgraded implementation"})
			return
		}
		c.Error(fmt.Errorf("sponsor league %s: %w", id, err))
		if !broadcast {
			return
		}
		// Broadcast, outcome unknown — a wait that timed out, not a refusal.
		// The transaction may still mine, and there is no idempotency key here,
		// so reporting failure would invite a second transfer. 202 says what is
		// true: it is sent, and the LeagueSponsored listener credits the pool
		// when it lands.
		c.JSON(http.StatusAccepted, gin.H{
			"league_id":    id,
			"amount_cents": body.AmountCents,
			"status":       "sent, not yet confirmed — do not send it again; the prize pool updates when it mines",
		})
		return
	}

	// Nothing is written to the league here. The Gateway emits LeagueSponsored
	// and the indexer credits prize_pool and the sponsored share from it
	// (scheduler/leaguesponsored.go), which is the only path that also catches a
	// sponsorship somebody sent without going through this endpoint —
	// `sponsorLeague` is permissionless.

	// The transfer has mined. From here the request ALWAYS answers 200.
	//
	// There is no idempotency key on this endpoint, so a non-2xx is an
	// instruction to the operator to click again, and clicking again sends a
	// second transfer. An audit row that failed to insert is a lost record of
	// who asked; a 500 here is a second payment. The audit failure is reported
	// to Sentry through c.Error and the response still says what happened.
	detail := fmt.Sprintf("league=%s amount_cents=%d", id, body.AmountCents)
	name := c.MustGet("admin_name").(string)
	if err := app.store.AdminAudit().Insert(ctx, models.AdminAuditLog{
		AdminName: name, Action: "league_sponsored", Detail: &detail,
	}); err != nil {
		c.Error(fmt.Errorf("league %s sponsored on chain but the audit row was not written: %w", id, err))
	}
	c.JSON(http.StatusOK, gin.H{"league_id": id, "amount_cents": body.AmountCents})
}

// refuseSponsorWithBots refuses a sponsorship of a league that holds bots,
// planned or joined. A sponsored league pays money, and no bot may stand
// between a real player and money (docs/DECISIONS.md, 2026-12-03, row 16).
// On false it has written the response.
func (app *App) refuseSponsorWithBots(c *gin.Context, league models.League) bool {
	repo, ok := app.botRepo(c)
	if !ok {
		return false
	}
	entries, err := repo.Entries(c.Request.Context(), models.GameModeLeague, uuid.UUID(league.ID))
	if err != nil {
		c.Error(err)
		return false
	}
	if len(entries) > 0 {
		c.JSON(http.StatusConflict, gin.H{"error": "this league holds bot players. Remove them on the league page before you sponsor it."})
		return false
	}
	return true
}

// sponsorRefusal states why a league cannot take a sponsorship, in the words an
// operator needs. The contract is the authority — it reverts LeagueNotSponsorable
// on anything but Active — and these read the same rules off the row, so the
// panel refuses before spending gas to be told no.
func sponsorRefusal(l models.League) (string, bool) {
	if l.ContractLeagueID == nil {
		return "this league is not live on chain yet, so it has no prizepool to add to", false
	}
	if !time.Now().Before(l.EndTime) {
		return "this league has ended — the contract accepts a sponsorship only while it is active", false
	}
	return "", true
}

// sponsorAtomic converts minor units (cents) to the payment token's atomic
// units. Invariant 2: money is atomic USDC end to end, and a league's own
// amounts are stored in cents.
func sponsorAtomic(cents uint, decimals uint8) *big.Int {
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	atomic := new(big.Int).Mul(new(big.Int).SetUint64(uint64(cents)), scale)
	return atomic.Div(atomic, big.NewInt(100))
}

// sponsorOnChain approves the Gateway for this amount if the allowance is short,
// then sponsors.
//
// The approve is conditional rather than unconditional: an approve on every
// top-up is a second gas bill every time, and some tokens refuse a
// non-zero-to-non-zero approve outright.
// It reports whether the sponsorship was BROADCAST, which is the distinction
// the caller needs: a transaction that reached the mempool may still mine, and
// re-sending it is a second transfer.
func sponsorOnChain(
	ctx context.Context,
	gw *gateway.Client,
	auth *bind.TransactOpts,
	leagueID, amount *big.Int,
) (broadcast bool, err error) {
	token, _, err := gw.GetPaymentTokenMetadata(ctx)
	if err != nil {
		return false, fmt.Errorf("read payment token: %w", err)
	}
	erc20, err := gateway.NewERC20(token, gw.EthClient)
	if err != nil {
		return false, fmt.Errorf("bind payment token: %w", err)
	}

	allowance, err := erc20.Allowance(&bind.CallOpts{Context: ctx}, auth.From, gw.Address)
	if err != nil {
		return false, fmt.Errorf("read allowance: %w", err)
	}
	if allowance.Cmp(amount) < 0 {
		tx, aerr := erc20.Approve(auth, gw.Address, amount)
		if aerr != nil {
			return false, fmt.Errorf("approve: %w", signerhealth.Explain(ctx, gw.EthClient, auth.From, signerhealth.Approve, aerr))
		}
		// An approve moves no money, so a failed wait here is safely retryable.
		if werr := waitMined(ctx, gw, tx); werr != nil {
			return false, fmt.Errorf("approve: %w", werr)
		}
	}

	tx, err := gw.Gateway.SponsorLeague(auth, leagueID, amount)
	if err != nil {
		if isMissingSelector(err) {
			return false, errSponsorNotDeployed
		}
		// The operator reads this error while waiting, so a drained signer must say so (issue #244).
		return false, fmt.Errorf("sponsorLeague: %w", signerhealth.Explain(ctx, gw.EthClient, auth.From, signerhealth.SponsorLeague, err))
	}
	if err := waitMined(ctx, gw, tx); err != nil {
		return sponsorMayStillMine(err), fmt.Errorf("sponsorLeague %s: %w", tx.Hash().Hex(), err)
	}
	return true, nil
}

// sponsorMayStillMine reports whether a failed sponsorship might yet land, which
// is the only question the HTTP layer needs: there is no idempotency key, so
// "might still land" has to mean "do not send it again".
//
// A REVERT is settled — the receipt is proof nothing moved — so it is an
// ordinary failure the operator should see and retry. A timeout or a dropped
// connection has no receipt and no proof, and that transaction may still be in
// the mempool.
func sponsorMayStillMine(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, errSponsorReverted)
}

// isMissingSelector recognises a call against an implementation that does not
// carry the function.
//
// It matches EMPTY revert data, which is what a missing selector produces: the
// Gateway has no fallback, so the call reverts with nothing to decode. Every
// real Gateway failure carries a custom error, and a node reports those as
// `execution reverted` plus opaque hex — the error NAME never appears on the
// wire, so an exclusion list of names never matches and would send almost every
// revert here. `leagues_nonce_test.go` pins that shape:
// `execution reverted: custom error 0x756688fe`.
//
// A league that ended between the panel render and the click, a paused Gateway
// and a signer with no balance all revert WITH data, and each must reach the
// operator as itself rather than as "this Gateway needs an upgrade".
func isMissingSelector(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	if !strings.Contains(msg, "execution reverted") {
		return false
	}
	// Anything after "execution reverted" is revert data — a custom error
	// selector, a Error(string) reason, or a decoded name. Data means the
	// function ran and refused; no data means it is not there.
	_, after, found := strings.Cut(msg, "execution reverted")
	if !found {
		return false
	}
	return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(after), ":")) == ""
}

// waitMined bounds the receipt wait and distinguishes the two ways it fails.
//
// A status-0 receipt wraps errSponsorReverted: the chain has answered, and the
// answer is that nothing moved. Anything else — a timeout, a dropped
// connection — leaves the outcome genuinely unknown, and the caller must treat
// the transaction as possibly still in flight.
func waitMined(ctx context.Context, gw *gateway.Client, tx *types.Transaction) error {
	wctx, cancel := context.WithTimeout(ctx, sponsorMineTimeout)
	defer cancel()
	receipt, err := bind.WaitMined(wctx, gw.EthClient, tx)
	if err != nil {
		return fmt.Errorf("wait for %s: %w", tx.Hash().Hex(), err)
	}
	if receipt.Status != types.ReceiptStatusSuccessful {
		return fmt.Errorf("transaction %s: %w", tx.Hash().Hex(), errSponsorReverted)
	}
	return nil
}
