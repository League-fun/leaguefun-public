package handlers

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"net/http"

	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
)

var (
	// errCancelNotActive means the Gateway league is already cancelled or settled.
	errCancelNotActive = errors.New("the league is no longer active on chain")
	// errCancelNotPermitted means the backend signer holds neither role the
	// Gateway's cancelLeague accepts.
	errCancelNotPermitted = errors.New("the backend signer holds neither MAINTAINER_ROLE nor DEFAULT_ADMIN_ROLE; cancel through the Safe")
)

// errBaseCancelCustody answers a Base cancel. A backend key that can cancel is
// the wrong custody model, as for sponsoring (issue #263).
const errBaseCancelCustody = "the backend key does not cancel Base leagues; cancel through the Safe until issue #263 lets an operator wallet sign"

// BaseCanceller sends the Gateway's cancelLeague for one league. broadcast
// reports a transaction that may still mine after an error.
type BaseCanceller interface {
	CancelLeague(ctx context.Context, leagueID *big.Int) (txHash string, broadcast bool, err error)
}

type gatewayCanceller struct {
	gw   *gateway.Client
	auth *bind.TransactOpts
}

// NewGatewayCanceller sends cancelLeague from auth, the key POST
// /admin/leagues/:id/sponsor sends from.
func NewGatewayCanceller(gw *gateway.Client, auth *bind.TransactOpts) BaseCanceller {
	return gatewayCanceller{gw: gw, auth: auth}
}

func (g gatewayCanceller) CancelLeague(ctx context.Context, leagueID *big.Int) (string, bool, error) {
	opts := &bind.CallOpts{Context: ctx}
	record, err := g.gw.Gateway.GetLeague(opts, leagueID)
	if err != nil {
		return "", false, fmt.Errorf("read league: %w", err)
	}
	if record.Status != 0 {
		return "", false, errCancelNotActive
	}
	permitted := false
	for _, read := range []func(*bind.CallOpts) ([32]byte, error){g.gw.Gateway.MAINTAINERROLE, g.gw.Gateway.DEFAULTADMINROLE} {
		role, err := read(opts)
		if err != nil {
			return "", false, fmt.Errorf("read role: %w", err)
		}
		held, err := g.gw.Gateway.HasRole(opts, role, g.auth.From)
		if err != nil {
			return "", false, fmt.Errorf("read role holder: %w", err)
		}
		permitted = permitted || held
	}
	if !permitted {
		return "", false, errCancelNotPermitted
	}
	auth := *g.auth
	auth.Context = ctx
	tx, err := g.gw.Gateway.CancelLeague(&auth, leagueID)
	if err != nil {
		return "", false, fmt.Errorf("cancelLeague: %w", err)
	}
	if err := waitMined(ctx, g.gw, tx); err != nil {
		return tx.Hash().Hex(), sponsorMayStillMine(err), err
	}
	return tx.Hash().Hex(), true, nil
}

// HandleAdminCancelLeague implements POST /admin/leagues/:league_id/cancel. A
// Solana cancel is recorded for the scheduler, whose settlement authority the
// program accepts. A Base league is cancelled through the Safe, and the API
// sends the Gateway call only when a BaseCanceller is set, which api/main.go
// does not do (issue #263). Refunds then go through the published refund list.
func (app *App) HandleAdminCancelLeague(c *gin.Context) {
	id, err := uuid.Parse(c.Param("league_id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "league_id is not a uuid"})
		return
	}
	ctx := c.Request.Context()
	league, err := app.store.League().GetByID(ctx, models.LeagueID(id), nil)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "league_not_found"})
			return
		}
		c.Error(err)
		return
	}
	route, bound, err := app.routeLeague(ctx, league)
	if err != nil {
		respondRouteError(c, err)
		return
	}
	if !bound {
		c.JSON(http.StatusConflict, gin.H{"error": "a legacy league is cancelled through the Safe"})
		return
	}
	if route.family == chainidentity.FamilySolana {
		app.requestSolanaCancel(c, league, route)
		return
	}
	app.cancelBaseMerkle(c, league)
}

func (app *App) requestSolanaCancel(c *gin.Context, league models.League, route chainRoute) {
	ctx := c.Request.Context()
	cs := app.chainStore()
	deployment, err := app.solanaDeploymentOf(route.deployment)
	if err != nil {
		c.Error(err)
		return
	}
	state, err := app.solanaLeague(ctx, deployment, solanaprogram.PublicKey(route.reference))
	if err != nil && !errors.Is(err, errSolanaNotLive) {
		respondSolanaReadError(c, err)
		return
	}
	if err == nil && state.State != solanaprogram.LeagueOpen {
		c.JSON(http.StatusConflict, gin.H{"error": errCancelNotActive.Error()})
		return
	}
	admin := c.MustGet("admin_name").(string)
	created, err := cs.RequestLeagueCancel(ctx, models.LeagueCancelRequest{
		DeploymentID: route.deployment, NativeLeagueReference: route.reference, LeagueID: league.ID, RequestedBy: admin,
	})
	if err != nil {
		c.Error(err)
		return
	}
	if created {
		app.auditCancel(c, league, "requested")
	}
	c.JSON(http.StatusAccepted, gin.H{
		"league_id": league.ID, "chain": route.chain.key,
		"status": "requested; the scheduler sends the cancel, then publishes the refund list",
	})
}

func (app *App) cancelBaseMerkle(c *gin.Context, league models.League) {
	if app.BaseCanceller == nil {
		c.JSON(http.StatusNotImplemented, gin.H{"error": errBaseCancelCustody})
		return
	}
	if league.ContractLeagueID == nil {
		c.JSON(http.StatusConflict, gin.H{"error": "the league has no contract ID yet"})
		return
	}
	hash, broadcast, err := app.BaseCanceller.CancelLeague(c.Request.Context(), new(big.Int).SetUint64(*league.ContractLeagueID))
	switch {
	case errors.Is(err, errCancelNotActive), errors.Is(err, errCancelNotPermitted):
		c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
		return
	case err != nil && broadcast:
		c.Error(fmt.Errorf("cancel league %s: %w", league.ID, err))
		c.JSON(http.StatusAccepted, gin.H{"league_id": league.ID, "tx_hash": hash,
			"status": "sent, not yet confirmed; do not send it again"})
		return
	case err != nil:
		c.Error(fmt.Errorf("cancel league %s: %w", league.ID, err))
		return
	}
	app.auditCancel(c, league, hash)
	c.JSON(http.StatusOK, gin.H{"league_id": league.ID, "tx_hash": hash})
}

// auditCancel records who cancelled. A failed audit write is reported and does
// not change the answer, because the cancel itself already happened.
func (app *App) auditCancel(c *gin.Context, league models.League, outcome string) {
	detail := fmt.Sprintf("league=%s outcome=%s", league.ID, outcome)
	if err := app.store.AdminAudit().Insert(c.Request.Context(), models.AdminAuditLog{
		AdminName: c.MustGet("admin_name").(string), Action: "league_cancelled", Detail: &detail,
	}); err != nil {
		c.Error(fmt.Errorf("league %s cancel recorded but the audit row was not written: %w", league.ID, err))
	}
}
