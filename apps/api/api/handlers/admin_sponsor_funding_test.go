package handlers

// Internal test: sponsorOnChain is unexported, and the operator reads its error
// on the sponsor button.

import (
	"context"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
)

// drainedSignerRPC answers every eth_call with the word 6, so the token has 6
// decimals and the allowance is 6 atomic units. Every send fails the way a
// node refuses a signer with no balance.
func drainedSignerRPC(t *testing.T) *gateway.Client {
	t.Helper()
	word := "0x" + strings.Repeat("0", 63) + "6"
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		reply := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		switch req.Method {
		case "eth_call":
			reply["result"] = word
		case "eth_getBalance":
			reply["result"] = "0x0"
		case "eth_gasPrice":
			reply["result"] = "0x3b9aca00"
		default:
			reply["error"] = map[string]any{"code": -32000, "message": "insufficient funds for gas * price + value: balance 0"}
		}
		_ = json.NewEncoder(w).Encode(reply)
	}))
	t.Cleanup(rpc.Close)
	eth, err := ethclient.Dial(rpc.URL)
	if err != nil {
		t.Fatal(err)
	}
	address := common.HexToAddress("0x00000000000000000000000000000000000000aa")
	gw, err := gateway.NewGateway(address, eth)
	if err != nil {
		t.Fatal(err)
	}
	return &gateway.Client{EthClient: eth, Gateway: gw, Address: address}
}

func fixedTransactor(t *testing.T) *bind.TransactOpts {
	t.Helper()
	key, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	auth, err := bind.NewKeyedTransactorWithChainID(key, big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	// Set, so the binding sends at once and the fake needs no estimate or header.
	auth.GasLimit, auth.GasPrice, auth.Nonce = 200_000, big.NewInt(1_000_000_000), big.NewInt(0)
	return auth
}

// Issue #244: a drained signer must name itself on both sends of a sponsorship.
func TestSponsorOnChain_ADrainedSignerSaysItNeedsFunding(t *testing.T) {
	cases := []struct {
		name   string
		amount int64
		send   string
	}{
		{"the allowance covers it, so sponsorLeague is the send", 1, "sponsorLeague needs about"},
		{"the allowance is short, so approve is the send", 7, "approve needs about"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			auth := fixedTransactor(t)
			broadcast, err := sponsorOnChain(context.Background(), drainedSignerRPC(t), auth, big.NewInt(1), big.NewInt(tc.amount))
			if broadcast || err == nil {
				t.Fatalf("broadcast %t, err %v; want a refused send", broadcast, err)
			}
			msg := err.Error()
			if !strings.Contains(msg, "signer "+auth.From.Hex()+" needs funding") || !strings.Contains(msg, tc.send) ||
				!strings.Contains(msg, "insufficient funds") {
				t.Fatalf("err = %q, want the funding reason for %s and the node's text", msg, tc.send)
			}
		})
	}
}
