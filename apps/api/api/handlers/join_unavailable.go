package handlers

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Causes of a 503 join. Each is a fixed word, so one Sentry issue groups every
// league that fails for the same cause.
const (
	causeVoucherSignerMissing = "voucher_signer_missing"
	causeSolanaSignerMissing  = "solana_signer_missing"
	causeSolanaUnreadable     = "solana_rpc_unreadable"
	causeDiscordUnavailable   = "discord_unavailable"
)

// joinUnavailableReported holds the last report time per cause and chain. A
// provider outage fails every join, so one report a minute gives the same
// information as one report per join.
var joinUnavailableReported sync.Map

// respondJoinUnavailable answers a join with 503 and logs its cause once.
//
// ErrorsMiddleware acts only on c.Errors. c.Error here would make it log the
// answer as a 500, so this function logs and reports the cause itself. The
// level follows the middleware: when the request context is canceled or past
// its deadline, the client caused the failure, so the line is Warn with no
// report. The check reads the request context, not err: an RPC client timeout
// also wraps context.DeadlineExceeded, and that timeout is a server fault.
func (app *App) respondJoinUnavailable(c *gin.Context, league models.League, cause string, err error, body gin.H) {
	ctx := c.Request.Context()
	chain := app.joinChainKey(ctx, league)
	attrs := []any{"league", league.ID, "chain", chain, "deployment", league.DeploymentID, "cause", cause}
	if err != nil {
		attrs = append(attrs, "err", err.Error())
	}
	if ctx.Err() != nil {
		slog.WarnContext(ctx, "join unavailable", attrs...)
	} else {
		slog.ErrorContext(ctx, "join unavailable", attrs...)
		reportJoinUnavailable(ctx, c.FullPath(), cause, chain, err)
	}
	c.JSON(http.StatusServiceUnavailable, body)
}

// joinChainKey is the CAIP-2 key of the league's chain. A legacy Base league
// that names no registered deployment has none.
func (app *App) joinChainKey(ctx context.Context, league models.League) string {
	if app.chainStore() == nil || league.DeploymentID == "" {
		return ""
	}
	if chain, ok := app.deploymentOf(ctx, league.DeploymentID); ok {
		return chain.key
	}
	return ""
}

func reportJoinUnavailable(ctx context.Context, path, cause, chain string, err error) {
	if !errtrack.Enabled() {
		return
	}
	key := cause + "|" + chain
	now := time.Now()
	if last, ok := joinUnavailableReported.Load(key); ok && now.Sub(last.(time.Time)) < time.Minute {
		return
	}
	joinUnavailableReported.Store(key, now)
	message := "join unavailable: " + cause
	if err != nil {
		message += ": " + err.Error()
	}
	errtrack.CaptureMessageWithFingerprint(ctx, message, []string{"join-unavailable", cause, chain}, map[string]string{
		"path": path, "status": "503", "cause": cause, "chain": chain,
	})
}
