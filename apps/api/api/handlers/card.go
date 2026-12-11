package handlers

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/card"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"
)

type cardService interface {
	Open(ctx context.Context, did, address, customerIP, sourceCurrency, idempotencyKey string) (card.Purchase, error)
	Read(ctx context.Context, did, sessionID string) (card.Session, error)
	ClientIPHeader() string
	SolanaEnabled() bool
}

var idempotencyKey = regexp.MustCompile(`^[A-Za-z0-9_-]{1,255}$`)

func (app *App) HandleCardConfig(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	enabled := app.CardEnabled && app.Card != nil
	c.JSON(http.StatusOK, gin.H{"enabled": enabled, "isTestnet": app.CardIsTestnet, "solana": enabled && app.Card.SolanaEnabled()})
}

// HandleOpenCardPurchase opens a purchase, or replays it for the same idempotency key.
func (app *App) HandleOpenCardPurchase(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	did, ok := authUserID(c)
	if !ok {
		return
	}
	if app.Card == nil || !app.CardEnabled {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": card.CodeUnavailable})
		return
	}
	var request struct {
		Address        string `json:"address"`
		IdempotencyKey string `json:"idempotencyKey"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1024)
	if err := c.ShouldBindJSON(&request); err != nil || !idempotencyKey.MatchString(request.IdempotencyKey) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_request"})
		return
	}
	family := chainidentity.FamilyEVM
	if !common.IsHexAddress(request.Address) {
		family = chainidentity.FamilySolana
	}
	destination, valid := parseJoinWallet(family, request.Address)
	if !valid || (family == chainidentity.FamilyEVM && common.HexToAddress(request.Address) == (common.Address{})) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_request"})
		return
	}
	header := app.Card.ClientIPHeader()
	customerIP, ok := cardCustomerIP(c, header)
	if !ok {
		source := "peer"
		if header != "" {
			source = "header"
		}
		slog.Warn("card purchase refused", "code", card.CodeCustomerIP, "reason", source)
		reportCardFault(c.Request.Context(), card.CodeCustomerIP, source)
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": card.CodeCustomerIP})
		return
	}
	// The signed call is League.fun's statement that this wallet serves the player.
	if !app.requireChainWalletOwnership(c, models.User{PrivyUserID: did}, family, destination) {
		return
	}
	// Checksummed so a retry in another casing stays the same request for Aurea's idempotency check.
	currency := card.SourceCurrency(c.GetHeader(card.CountryHeader))
	purchase, err := app.Card.Open(c.Request.Context(), string(did), wallet.Checksum(destination.text), customerIP, currency, request.IdempotencyKey)
	if err != nil {
		writeCardError(c, err)
		return
	}
	c.JSON(http.StatusOK, purchase)
}

func (app *App) HandleGetCardPurchase(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	did, ok := authUserID(c)
	if !ok {
		return
	}
	// Not gated on CardEnabled: a player finishes a purchase opened before the switch-off (docs/CARD-ONRAMP.md).
	if app.Card == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": card.CodeUnavailable})
		return
	}
	session, err := app.Card.Read(c.Request.Context(), string(did), c.Param("id"))
	if err != nil {
		writeCardError(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"session": session})
}

// cardCustomerIP never falls back to the socket peer when a header is
// configured: a request without it did not come through the proxy.
func cardCustomerIP(c *gin.Context, header string) (string, bool) {
	raw := c.ClientIP()
	if header != "" {
		raw = strings.TrimSpace(c.GetHeader(header))
	}
	addr, err := netip.ParseAddr(raw)
	if err != nil {
		return "", false
	}
	addr = addr.Unmap()
	if !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return "", false
	}
	return addr.String(), true
}

// Configuration faults refuse every player until an operator acts. They answer
// 503 and are reported, because the handler answers without c.Error and
// ErrorsMiddleware never sees them.
func isCardConfigFault(code string) bool {
	return code == card.CodeSignature || code == card.CodeReturnURL || code == card.CodeCustomerIP
}

// One report per code per minute: every player and every poll hits the same fault.
var cardFaultReported sync.Map

func reportCardFault(ctx context.Context, code, reason string) {
	if !errtrack.Enabled() {
		return
	}
	now := time.Now()
	if last, ok := cardFaultReported.Load(code); ok && now.Sub(last.(time.Time)) < time.Minute {
		return
	}
	cardFaultReported.Store(code, now)
	errtrack.CaptureMessageWithFingerprint(ctx, "card purchases refused: "+code, []string{"card", code}, map[string]string{"code": code, "reason": reason})
}

func writeCardError(c *gin.Context, err error) {
	failure := &card.Error{Code: card.CodeProvider, Reason: "unknown"}
	errors.As(err, &failure)
	slog.Warn("card purchase failed", "code", failure.Code, "reason", failure.Reason)
	status := http.StatusBadGateway
	if isCardConfigFault(failure.Code) {
		reportCardFault(c.Request.Context(), failure.Code, failure.Reason)
		status = http.StatusServiceUnavailable
	}
	switch failure.Code {
	case card.CodeUnavailable, card.CodeOff:
		status = http.StatusServiceUnavailable
	case card.CodePairUnavailable, card.CodeCustomerUnsupported:
		status = http.StatusForbidden
	case card.CodeNotFound:
		status = http.StatusNotFound
	case card.CodeConflict:
		status = http.StatusConflict
	case card.CodeBusy:
		status = http.StatusTooManyRequests
	}
	c.JSON(status, gin.H{"error": failure.Code})
}
