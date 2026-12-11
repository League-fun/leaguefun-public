package handlers

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type withdrawHarness struct {
	engine     *gin.Engine
	app        *App
	deployment solanaprogram.Deployment
	chain      *fakeChainStore
	// balance is the sender's token balance; nil means it has no token account.
	balance *uint64
	// recipient is the recipient's token account as the chain holds it;
	// nil means it has none. newWithdrawHarness sets a valid one.
	recipient func(d solanaprogram.Deployment) any
}

// withdrawTokenAccount is a classic SPL token account of mint for owner.
func withdrawTokenAccount(mint, owner solanatx.PublicKey, amount uint64, state byte) map[string]any {
	data := make([]byte, 165)
	copy(data[0:], mint[:])
	copy(data[32:], owner[:])
	binary.LittleEndian.PutUint64(data[64:], amount)
	data[108] = state
	return map[string]any{"owner": solanatx.TokenProgram.String(), "lamports": 1, "data": []string{base64.StdEncoding.EncodeToString(data), "base64"}}
}

func newWithdrawHarness(t *testing.T) *withdrawHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)
	id, err := chainidentity.DeploymentIDFromDomain(settlement.Hash{8})
	if err != nil {
		t.Fatal(err)
	}
	d := solanaprogram.Deployment{
		ID: id, Program: solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"),
		Config: solanaprogram.PublicKey{2}, PaymentMint: solanaprogram.PublicKey{3}, TokenProgram: solanatx.TokenProgram,
	}
	sender, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	h := &withdrawHarness{deployment: d, chain: &fakeChainStore{deployment: string(id), wallet: sender.bytes}}
	h.recipient = func(d solanaprogram.Deployment) any {
		return withdrawTokenAccount(d.PaymentMint, withdrawRecipient(), 0, 1)
	}
	senderKey := solanatx.PublicKey(sender.bytes)
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Method string `json:"method"`
			Params []json.RawMessage
		}
		var keys []string
		var options struct {
			Commitment string `json:"commitment"`
		}
		if json.NewDecoder(r.Body).Decode(&request) != nil || request.Method != "getMultipleAccounts" || len(request.Params) != 2 ||
			json.Unmarshal(request.Params[0], &keys) != nil || json.Unmarshal(request.Params[1], &options) != nil ||
			options.Commitment != "confirmed" {
			t.Errorf("unexpected RPC request %+v", request)
		}
		values := make([]any, len(keys))
		for i, key := range keys {
			switch key {
			case d.TokenAccount(senderKey).String():
				if h.balance != nil {
					values[i] = withdrawTokenAccount(d.PaymentMint, senderKey, *h.balance, 1)
				}
			case d.TokenAccount(withdrawRecipient()).String():
				values[i] = h.recipient(d)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"context": map[string]any{"slot": 1}, "value": values}})
	}))
	t.Cleanup(rpc.Close)
	client, err := solanatx.NewRPC(rpc.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{}
	app.ConfigureChains(ChainConfig{Store: h.chain, SolanaRPC: client, SolanaDeployments: map[string]solanaprogram.Deployment{string(id): d}})
	h.app = app
	h.engine = gin.New()
	h.engine.POST("/users/self/solana/withdraw", func(c *gin.Context) {
		c.Set("user", models.User{PrivyUserID: "did:privy:withdraw"})
		c.Next()
	}, app.HandleSolanaWithdraw)
	return h
}

func (h *withdrawHarness) withdraw(t *testing.T, to, amount string) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"deployment_id": string(h.deployment.ID), "from": solanaJoinWallet, "to": to, "amount": amount})
	request := httptest.NewRequest(http.MethodPost, "/users/self/solana/withdraw", bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	h.engine.ServeHTTP(recorder, request)
	return recorder
}

// A wallet address, on the curve, as a player would paste it.
func withdrawRecipient() solanatx.PublicKey {
	return solanatx.PublicKey(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32)).Public().(ed25519.PublicKey))
}

func TestSolanaWithdrawTransfersOnly(t *testing.T) {
	h := newWithdrawHarness(t)
	balance := uint64(30_000_000)
	h.balance = &balance
	to := withdrawRecipient()
	rec := h.withdraw(t, to.String(), "10000000")
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var tx apimodels.SolanaTransactionRequest
	if err := json.Unmarshal(rec.Body.Bytes(), &tx); err != nil {
		t.Fatal(err)
	}
	from := solanatx.MustPublicKey(solanaJoinWallet)
	transfer := solanatx.TransferChecked(h.deployment.TokenAccount(from), h.deployment.PaymentMint, h.deployment.TokenAccount(to), from,
		10_000_000, solanaPaymentDecimals, h.deployment.TokenProgram)
	got, _ := json.Marshal(tx.Instructions)
	want, _ := json.Marshal([]apimodels.SolanaAccountInstruction{solanaInstructionBody(transfer)})
	if tx.From != solanaJoinWallet || tx.Chain != testDevnetChain || string(got) != string(want) {
		t.Fatalf("transaction = %+v\ninstructions %s\nwant %s", tx, got, want)
	}
}

func TestSolanaWithdrawRefuses(t *testing.T) {
	to := withdrawRecipient().String()
	tokenAccount, err := solanatx.AssociatedTokenAddress(solanatx.MustPublicKey(solanaJoinWallet), solanatx.PublicKey{3}, solanatx.TokenProgram)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name    string
		balance *uint64
		to      string
		amount  string
		owned   bool
		status  int
	}{
		{"an amount above the balance", balanceOf(5), to, "6", true, http.StatusBadRequest},
		{"a wallet with no token account", nil, to, "1", true, http.StatusBadRequest},
		{"a zero amount", balanceOf(5), to, "0", true, http.StatusBadRequest},
		{"a malformed recipient", balanceOf(5), "not-a-key", "1", true, http.StatusBadRequest},
		{"a token account as the recipient", balanceOf(5), tokenAccount.String(), "1", true, http.StatusBadRequest},
		{"the sender as the recipient", balanceOf(5), solanaJoinWallet, "1", true, http.StatusBadRequest},
		{"a wallet the caller does not own", balanceOf(5), to, "1", false, http.StatusForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newWithdrawHarness(t)
			h.balance = tc.balance
			if !tc.owned {
				h.chain.wallet = []byte("another wallet")
			}
			if rec := h.withdraw(t, tc.to, tc.amount); rec.Code != tc.status {
				t.Fatalf("status %d, want %d: %s", rec.Code, tc.status, rec.Body)
			}
		})
	}
}

// The withdraw creates no account: under gas sponsorship the sponsor paid the
// rent, and a recipient that closed the account kept it. An account at the
// address that the recipient does not control would take the USDC
// (docs/DECISIONS.md, 2026-11-09).
func TestSolanaWithdrawRefusesARecipientWithNoUsableTokenAccount(t *testing.T) {
	stranger := solanatx.PublicKey{9}
	cases := map[string]func(d solanaprogram.Deployment) any{
		"no account": func(solanaprogram.Deployment) any { return nil },
		"a plain account that holds SOL": func(solanaprogram.Deployment) any {
			return map[string]any{"owner": solanatx.SystemProgram.String(), "lamports": 5000, "data": []string{"", "base64"}}
		},
		"an account another wallet now owns": func(d solanaprogram.Deployment) any {
			return withdrawTokenAccount(d.PaymentMint, stranger, 0, 1)
		},
		"a frozen account": func(d solanaprogram.Deployment) any {
			return withdrawTokenAccount(d.PaymentMint, withdrawRecipient(), 0, 2)
		},
	}
	for name, recipient := range cases {
		t.Run(name, func(t *testing.T) {
			h := newWithdrawHarness(t)
			h.balance = balanceOf(30_000_000)
			h.recipient = recipient
			rec := h.withdraw(t, withdrawRecipient().String(), "10000000")
			var body struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if rec.Code != http.StatusBadRequest || body.Error != "recipient_token_account_missing" {
				t.Fatalf("status %d, body %s", rec.Code, rec.Body)
			}
		})
	}
}

func balanceOf(value uint64) *uint64 { return &value }
