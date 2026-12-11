package handlers

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
)

// gatewayConfigResponse is the wire shape of GET /gateway/config.
//
// chain_id is a bare JSON number: the uint256-as-string habit exists because
// uint256 overflows JS Number, and a chain id does not.
type gatewayConfigResponse struct {
	GatewayAddress string                 `json:"gateway_address"`
	ChainID        int64                  `json:"chain_id"`
	VoucherVersion string                 `json:"voucher_version"`
	VoucherFields  []gateway.VoucherField `json:"voucher_fields"`
}

// HandleGetGatewayConfig returns the build-time facts a client needs to
// ABI-encode a Gateway voucher call: the Gateway proxy address, the chain id,
// and the ordered tuple layout of the EIP-712 Voucher struct THIS build signs.
//
// Without it every frontend would embed one Gateway ABI per deployed contract
// version and release in lockstep with contract upgrades.
//
// Public, unauthenticated and not per-IP limited: every value is a public
// on-chain fact, and the handler is an in-memory marshal with no upstream to
// farm.
//
// Returns 503 gateway_not_configured when there is no Gateway client or no
// usable chain id, rather than advertising a zero chain a client could act on.
func (app *App) HandleGetGatewayConfig(c *gin.Context) {
	if app.GatewayClient == nil || app.ChainID <= 0 {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "gateway_not_configured"})
		return
	}

	c.JSON(http.StatusOK, gatewayConfigResponse{
		GatewayAddress: app.GatewayClient.Address.Hex(),
		ChainID:        app.ChainID,
		// Referenced from pkg/gateway, never copied, so the descriptor cannot drift
		// from what sign() signs.
		VoucherVersion: gateway.VoucherVersion,
		VoucherFields:  gateway.VoucherFields,
	})
}
