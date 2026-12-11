package handlers_test

// gateway_config_test.go is in the EXTERNAL handlers_test package to match
// admin_wallets_test.go (see its header note on the api/middleware import
// cycle). GET /gateway/config takes no middleware at all, so it is registered
// on a bare gin.New() engine here — which is itself part of the assertion: the
// 200 must come back with no Authorization header present.

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
)

// testGatewayAddrLower is deliberately all-lowercase input; the response must
// come back EIP-55 checksummed, which is what the expected body below pins.
const testGatewayAddrLower = "0x5fbdb2315678afecb367f032d93f642f64180aa3"

// wantGatewayConfigBody is the EXACT wire format, compared as a raw string.
//
// Do NOT relax this into an unmarshal-into-map comparison: a map has no
// ordering, and voucher_fields' ORDER is the whole point of the endpoint — a
// client iterates it to build the ABI tuple, so a silent reordering would
// produce differently-encoded calldata while a map-based test stayed green.
// Go marshals struct fields and slice elements in declaration order, so this
// literal pins both the envelope key order and the descriptor order.
//
// Note `"chain_id":8453` is UNQUOTED — a chain id is always inside JS
// safe-integer range and goes straight into wagmi/viem as a number.
const wantGatewayConfigBody = `{"gateway_address":"0x5FbDB2315678afecb367f032d93F642f64180aa3","chain_id":8453,"voucher_version":"v3","voucher_fields":[{"name":"caller","type":"address"},{"name":"leagueId","type":"uint256"},{"name":"functionSelector","type":"bytes4"},{"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint256"},{"name":"expectedValue","type":"uint256"},{"name":"initialPrizepool","type":"uint256"},{"name":"referrer","type":"address"},{"name":"referralBps","type":"uint256"},{"name":"signature","type":"bytes"}]}`

// newGatewayConfigEngine registers the route exactly as api/main.go does — no
// middleware argument at all. gwClient may be nil to exercise the 503 guard;
// when non-nil it is built as a bare &gateway.Client{Address: ...}, whose
// Address is a plain field, so no RPC is ever dialed.
func newGatewayConfigEngine(gwClient *gateway.Client, chainID int64) *gin.Engine {
	gin.SetMode(gin.TestMode)

	app := handlers.New(nil, nil, nil, gwClient, nil, nil, nil, nil, 6, nil, "", "", chainID)

	engine := gin.New()
	engine.GET("/gateway/config", app.HandleGetGatewayConfig)
	return engine
}

func getGatewayConfig(engine *gin.Engine, authHeader string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/gateway/config", nil)
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	}
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

// TestHandleGetGatewayConfig_PublicExactBody proves the endpoint is reachable
// with NO Authorization header and returns the exact ordered JSON body.
func TestHandleGetGatewayConfig_PublicExactBody(t *testing.T) {
	gw := &gateway.Client{Address: common.HexToAddress(testGatewayAddrLower)}
	engine := newGatewayConfigEngine(gw, 8453)

	rec := getGatewayConfig(engine, "") // no auth header at all

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if got := rec.Body.String(); got != wantGatewayConfigBody {
		t.Fatalf("response body mismatch\n got: %s\nwant: %s", got, wantGatewayConfigBody)
	}
}

// TestHandleGetGatewayConfig_ChainIDIsNumber pins the number-not-string
// decision independently of the full-body compare, so a future body change
// can't quietly take the wire type with it.
func TestHandleGetGatewayConfig_ChainIDIsNumber(t *testing.T) {
	gw := &gateway.Client{Address: common.HexToAddress(testGatewayAddrLower)}
	rec := getGatewayConfig(newGatewayConfigEngine(gw, 8453), "")

	body := rec.Body.String()
	if !strings.Contains(body, `"chain_id":8453`) {
		t.Fatalf("body does not contain unquoted `\"chain_id\":8453`: %s", body)
	}
	if strings.Contains(body, `"chain_id":"`) {
		t.Fatalf("chain_id serialized as a STRING — it must be a bare JSON number: %s", body)
	}
}

// TestHandleGetGatewayConfig_Unconfigured covers both 503 guards. The chainID=0
// case matters most: emitting `"chain_id":0` would be a silently-wrong value a
// frontend could act on, so the endpoint must refuse instead.
func TestHandleGetGatewayConfig_Unconfigured(t *testing.T) {
	gw := &gateway.Client{Address: common.HexToAddress(testGatewayAddrLower)}

	cases := []struct {
		name      string
		gwClient  *gateway.Client
		chainID   int64
		forbidden string
	}{
		{"nil gateway client", nil, 8453, ""},
		{"chain id 0", gw, 0, `"chain_id":0`},
		{"negative chain id", gw, -1, `"chain_id":-1`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := getGatewayConfig(newGatewayConfigEngine(tc.gwClient, tc.chainID), "")

			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503 (body %s)", rec.Code, rec.Body.String())
			}
			body := rec.Body.String()
			if !strings.Contains(body, `"error":"gateway_not_configured"`) {
				t.Fatalf("body = %s, want gateway_not_configured", body)
			}
			if tc.forbidden != "" && strings.Contains(body, tc.forbidden) {
				t.Fatalf("body leaked an unusable chain id %s: %s", tc.forbidden, body)
			}
		})
	}
}

// TestHandleGetGatewayConfig_MatchesPkgDescriptor proves the handler serves the
// pkg/gateway descriptor itself rather than a copy that could drift from it.
func TestHandleGetGatewayConfig_MatchesPkgDescriptor(t *testing.T) {
	gw := &gateway.Client{Address: common.HexToAddress(testGatewayAddrLower)}
	body := getGatewayConfig(newGatewayConfigEngine(gw, 8453), "").Body.String()

	for _, f := range gateway.VoucherFields {
		frag := `{"name":"` + f.Name + `","type":"` + f.Type + `"}`
		if !strings.Contains(body, frag) {
			t.Fatalf("response is missing descriptor entry %s\nbody: %s", frag, body)
		}
	}
	if !strings.Contains(body, `"voucher_version":"`+gateway.VoucherVersion+`"`) {
		t.Fatalf("response does not carry gateway.VoucherVersion (%q): %s", gateway.VoucherVersion, body)
	}
}
