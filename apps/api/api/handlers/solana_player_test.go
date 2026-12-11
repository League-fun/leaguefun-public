package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

func referralBalanceAccount(d solanaprogram.Deployment, referrer solanaprogram.PublicKey, claimable uint64) []byte {
	discriminator := sha256.Sum256([]byte("account:ReferralBalance"))
	data := append(discriminator[:8:8], 1)
	data = append(data, d.Config[:]...)
	data = append(data, referrer[:]...)
	data = binary.LittleEndian.AppendUint64(data, claimable)
	return append(data, 255)
}

// The balance is the program's ReferralBalance account, and the claim is
// offered only when it is positive.
func TestSolanaReferralChainsCarryTheClaimOnlyWhenOwed(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	id := string(h.deployment.ID)
	wallet := solanatx.MustPublicKey(solanaJoinWallet)
	claimable := uint64(0)
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		data := base64.StdEncoding.EncodeToString(referralBalanceAccount(h.deployment, wallet, claimable))
		value := map[string]any{"owner": h.deployment.Program.String(), "lamports": 1, "data": []string{data, "base64"}}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"context": map[string]any{"slot": 1}, "value": []any{value}}})
	}))
	t.Cleanup(rpc.Close)
	client, err := solanatx.NewRPC(rpc.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{}
	app.ConfigureChains(ChainConfig{
		Store: h.chain, SolanaOrder: []string{id}, SolanaRPC: client,
		SolanaDeployments: map[string]solanaprogram.Deployment{id: h.deployment},
	})
	for _, claimable = range []uint64{0, 2_500_000} {
		balances := app.solanaReferralChains(context.Background(), "did:privy:referrer")
		if len(balances) != 1 || balances[0].Chain != testDevnetChain || balances[0].Wallet != solanaJoinWallet || balances[0].Encoding != encodingSolana {
			t.Fatalf("balances = %+v", balances)
		}
		balance := balances[0]
		if claimable == 0 {
			if balance.Claimable != "0" || balance.Instruction != nil {
				t.Fatalf("an empty balance = %+v", balance)
			}
			continue
		}
		if balance.Claimable != "2500000" || balance.Instruction == nil ||
			string(mustJSON(t, *balance.Instruction)) != string(mustJSON(t, solanaInstructionBody(h.deployment.ClaimReferral(wallet)))) {
			t.Fatalf("balance = %+v", balance)
		}
	}
	if balances := (&App{}).solanaReferralChains(context.Background(), "did:privy:referrer"); balances == nil || len(balances) != 0 {
		t.Fatalf("no chains = %v, want an empty list", balances)
	}
}

func proConfigAccount(price uint64) []byte {
	discriminator := sha256.Sum256([]byte("account:Config"))
	data := make([]byte, 310)
	copy(data, discriminator[:8])
	data[8] = 1
	binary.LittleEndian.PutUint64(data[302:], price)
	return data
}

func TestSolanaProPriceReadsTheConfigAccount(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	id := string(h.deployment.ID)
	price := uint64(0)
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		value := map[string]any{"owner": solanatx.PublicKey(h.deployment.Program).String(), "lamports": 1, "data": []string{base64.StdEncoding.EncodeToString(proConfigAccount(price)), "base64"}}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"context": map[string]any{"slot": 1}, "value": []any{value}}})
	}))
	t.Cleanup(rpc.Close)
	client, err := solanatx.NewRPC(rpc.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{}
	app.ConfigureChains(ChainConfig{SolanaRPC: client, SolanaDeployments: map[string]solanaprogram.Deployment{id: h.deployment}})
	engine := gin.New()
	engine.GET("/pro/price", app.HandleGetProPrice)
	get := func(query string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/pro/price?deployment_id="+query, nil))
		return rec
	}
	if rec := get(id); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("an unset price = %d", rec.Code)
	}
	price = 9_990_000
	rec := get(id)
	var body proPriceResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &body) != nil || body.Price != "9990000" ||
		body.PriceDecimal != "9.990000" || body.TokenDecimals != 6 {
		t.Fatalf("price = %d %s", rec.Code, rec.Body.String())
	}
	if rec := get("lfd1_unknown"); rec.Code != http.StatusBadRequest {
		t.Fatalf("an unknown deployment = %d", rec.Code)
	}
}
