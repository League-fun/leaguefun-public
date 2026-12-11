package main

import (
	"context"
	"errors"
	"math/big"
	"net/http"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

type App struct {
	store    store.Store
	cgClient *coingecko.Client
	gwClient *gateway.Client
	auth     *bind.TransactOpts
	// vs signs the createLeague voucher. The schedule seams mint for real,
	// through the same path the tick uses.
	vs *gateway.VoucherService
}

// devErrorsMiddleware turns a handler's c.Error(err) into an error response.
// Without it gin appends to c.Errors and still writes 200 with an empty body, so
// a failed fixture is indistinguishable from a successful one and the e2e suite
// proceeds against state that was never created.
//
// It is a local copy of api/middleware.ErrorsMiddleware's contract rather than
// an import: that package pulls in api/handlers, privy and adminauth, the whole
// API surface, and this is a headless process. Keep the JSON shape
// ({"error": ...}) identical to the main API so clients need no special case.
func devErrorsMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Next()

		if len(c.Errors) == 0 || c.Writer.Written() {
			return
		}

		status := http.StatusInternalServerError
		clientError := "An internal server error occurred."
		for _, e := range c.Errors {
			if errors.Is(e.Err, context.Canceled) {
				status = 499 // client closed request
				clientError = "Client closed request."
				break
			}
			if errors.Is(e.Err, context.DeadlineExceeded) {
				status = http.StatusGatewayTimeout
				clientError = "Request timed out."
				break
			}
		}

		// The dev API is local-only and its callers are tests and operators, so
		// unlike the public API it returns the real error text.
		logErrorf("dev-api %s %s failed: %v", c.Request.Method, c.Request.URL.Path, c.Errors.Errors())
		c.AbortWithStatusJSON(status, gin.H{
			"error":   clientError,
			"details": c.Errors.Errors(),
		})
	}
}

// devMockSnapshots is the dev-only synthetic entry into the price pipeline: the
// suite injects deterministic prices at chosen timestamps instead of fetching
// from a provider. It routes through storeCoinSnapshots, the sole coin_snapshots
// writer, so a mock row obeys the same positive-price guard as a provider quote.
func (app *App) devMockSnapshots(c *gin.Context) {
	var snapshots []models.CoinSnapshot
	if err := c.ShouldBindJSON(&snapshots); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if _, err := storeCoinSnapshots(c.Request.Context(), app.store, snapshots); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{})
}

// devSeedFixtureHistory writes the fixture catalog's last 24 hours of hourly
// prices, so a freshly booted stack can answer a 24h change and a trend line
// instead of a bare current price. fixtureHistorySnapshots holds the shape and
// the reasoning; dev/entrypoints/marketseed.sh is the caller.
//
// Every row is stamped relative to the call moment rather than to a clock hour,
// so a second call cannot collide with the first on the (time, coin_id) primary
// key. It adds a fresher set, and the hourly downsample then reads that one.
func (app *App) devSeedFixtureHistory(c *gin.Context) {
	rows := fixtureHistorySnapshots(time.Now())
	stored, err := storeCoinSnapshots(c.Request.Context(), app.store, rows)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"coins": len(fixtureCatalog), "rows": stored})
}

func (app *App) devSnapshot(c *gin.Context) {
	leagueIdStr := c.Param("league_id")
	leagueId, err := uuid.Parse(leagueIdStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league ID"})
		return
	}

	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueId), nil) // nil skips the visibility predicate: internal dev endpoint
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	if err := snapshotLeague(app.store, app.cgClient, league); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{})
}

func (app *App) devMatchmake(c *gin.Context) {
	leagueIdStr := c.Param("league_id")
	leagueId, err := uuid.Parse(leagueIdStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league ID"})
		return
	}

	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueId), nil) // nil skips the visibility predicate: internal dev endpoint
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	// This endpoint runs both halves, because dev clients call it expecting one
	// request to pair and resolve. Pair first, then resolve.
	if err := generateRoundExclusive(c.Request.Context(), app.store, league); err != nil {
		c.Error(err)
		return
	}
	if err := resolveRound(c.Request.Context(), app.store, league); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{})
}

// devMatchmakePair generates pairings only, for the next unresolved round of
// `league_id`. Re-running for an already-paired round is a no-op.
func (app *App) devMatchmakePair(c *gin.Context) {
	leagueIdStr := c.Param("league_id")
	leagueId, err := uuid.Parse(leagueIdStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league ID"})
		return
	}

	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueId), nil) // nil skips the visibility predicate: internal dev endpoint
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	if err := generateRoundExclusive(c.Request.Context(), app.store, league); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{})
}

// devMatchmakeResolve resolves the current pending round of `league_id`.
// resolveRound generates round R+1 inline, and there is no resolve-without-R+1
// mode. Idempotent through UpdateResolution's and UpdateAutomaticWin's IS NULL
// guards.
func (app *App) devMatchmakeResolve(c *gin.Context) {
	leagueIdStr := c.Param("league_id")
	leagueId, err := uuid.Parse(leagueIdStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league ID"})
		return
	}

	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueId), nil) // nil skips the visibility predicate: internal dev endpoint
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	if err := resolveRound(c.Request.Context(), app.store, league); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{})
}

func (app *App) devBuildLeaderboard(c *gin.Context) {
	leagueId, err := uuid.Parse(c.Param("league_id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league ID"})
		return
	}

	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueId), nil) // nil skips the visibility predicate: internal dev endpoint
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	if err := buildLeagueLeaderboardReady(c.Request.Context(), app.store, app.gwClient, app.auth, league); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{})
}

// devInjectPlayerApplied invokes handlePlayerApplied as if a real on-chain
// PlayerApplied event had been observed, so the e2e suite can exercise the
// self-healing branch without going through the chain. Gated by cfg.DevAPI:
// runDevApi is the only thing that registers this route.
//
// Request body: {"wallet": "0x...", "contract_league_id": 99999, "tx_hash": "0xabc..."}
// Response: 200 on success, 400 on bad body, 500 on handler error.
func (app *App) devInjectPlayerApplied(c *gin.Context) {
	var body struct {
		Wallet           string `json:"wallet" binding:"required"`
		ContractLeagueID uint64 `json:"contract_league_id" binding:"required"`
		TxHash           string `json:"tx_hash"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	ev := &gateway.GatewayPlayerApplied{
		Player:   common.HexToAddress(body.Wallet),
		LeagueId: new(big.Int).SetUint64(body.ContractLeagueID),
		Raw:      types.Log{},
	}
	if body.TxHash != "" {
		ev.Raw.TxHash = common.HexToHash(body.TxHash)
	}
	if err := handlePlayerApplied(c.Request.Context(), app.store, ev); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "injected"})
}

// devInjectProBought invokes handleProBought as if a real on-chain ProBought
// event had been observed, so the suite can exercise the no-pending-row and
// idempotent-replay branches, which are awkward to produce on a real chain.
// Gated by cfg.DevAPI.
//
// Request body: {"wallet": "0x...", "amount": "100000000", "tx_hash": "0xabc...", "block_number": 0}
// Response: 200 on success, 400 on bad body, 500 on handler error.
func (app *App) devInjectProBought(c *gin.Context) {
	var body struct {
		Wallet      string `json:"wallet" binding:"required"`
		Amount      string `json:"amount"`
		TxHash      string `json:"tx_hash"`
		BlockNumber uint64 `json:"block_number"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	amount := new(big.Int)
	if body.Amount != "" {
		v, ok := new(big.Int).SetString(body.Amount, 10)
		if !ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid amount"})
			return
		}
		amount = v
	}

	ev := &gateway.GatewayProBought{
		Buyer:  common.HexToAddress(body.Wallet),
		Amount: amount,
		Raw:    types.Log{BlockNumber: body.BlockNumber},
	}
	if body.TxHash != "" {
		ev.Raw.TxHash = common.HexToHash(body.TxHash)
	}
	if err := handleProBought(c.Request.Context(), app.store, ev); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "injected"})
}

func runDevApi(s store.Store, cgClient *coingecko.Client, gwClient *gateway.Client, auth *bind.TransactOpts, vs *gateway.VoucherService) {
	app := App{s, cgClient, gwClient, auth, vs}

	router := gin.Default()
	router.Use(devErrorsMiddleware())

	// Plain liveness probe for the dev-api process; no DB round-trip.
	router.GET("/healthz", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	router.POST("/snapshots/mock", app.devMockSnapshots)
	router.POST("/snapshots/fixture-history", app.devSeedFixtureHistory)
	router.POST("/snapshots/run/:league_id", app.devSnapshot)
	router.POST("/matchmake/:league_id", app.devMatchmake)
	router.POST("/matchmake/pair/:league_id", app.devMatchmakePair)
	router.POST("/matchmake/resolve/:league_id", app.devMatchmakeResolve)
	router.POST("/leaderboard/:league_id", app.devBuildLeaderboard)
	router.POST("/sync/player-applied", app.devInjectPlayerApplied)
	router.POST("/sync/pro-bought", app.devInjectProBought)

	// The schedule engine, driven explicitly. dev-schedule.go says why the
	// suite cannot reach it by flipping engine_mints instead.
	router.POST("/schedule/jobs", app.devCreateJob)
	router.POST("/schedule/tick", app.devScheduleTick)
	router.POST("/schedule/tick/:job_id", app.devScheduleTick)

	// One invite sweep now, so the suite need not wait for the 5-minute
	// ticker. It runs the production sweep with no shared funders.
	router.POST("/rewards/invite-xp", func(c *gin.Context) {
		if err := runInviteXP(c.Request.Context(), app.store, nil, time.Now()); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "swept"})
	})

	// Canned CoinGecko, so the e2e suite is hermetic (dev-coingecko.go). Not a
	// method on app: it reads no store, no chain and no client. Registering it
	// changes nothing on its own, because nothing calls it unless a config sets
	// dev.coingecko_base_url to point here, and that key cannot exist on a
	// production boot.
	router.GET("/coingecko/coins/markets", devCoinGeckoMarkets)

	router.Run()
}
