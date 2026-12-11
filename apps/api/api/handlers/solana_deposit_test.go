package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// depositRoles answers the Privy wallet-role lookup.
type depositRoles struct {
	privy.WalletResolver
	wallets []privy.SolanaLinkedWallet
	err     error
}

func (p depositRoles) GetSolanaLinkedWallets(context.Context, models.UserID) ([]privy.SolanaLinkedWallet, error) {
	return p.wallets, p.err
}

func walletIndex(i int) *int { return &i }

// depositWallets links solanaJoinWallet as a brought wallet and
// withdrawRecipient as the managed wallet at index 0.
func depositWallets() []privy.SolanaLinkedWallet {
	return []privy.SolanaLinkedWallet{
		{Address: withdrawRecipient().String(), Embedded: true, WalletIndex: walletIndex(0)},
		{Address: solanaJoinWallet},
	}
}

// deposit posts a deposit from solanaJoinWallet to to on the withdraw
// harness, whose RPC holds both wallets' token accounts.
func (h *withdrawHarness) deposit(t *testing.T, to, amount string) *httptest.ResponseRecorder {
	t.Helper()
	engine := gin.New()
	engine.POST("/users/self/solana/deposit", func(c *gin.Context) {
		c.Set("user", models.User{PrivyUserID: "did:privy:deposit"})
		c.Next()
	}, h.app.HandleSolanaDeposit)
	body, _ := json.Marshal(map[string]string{"deployment_id": string(h.deployment.ID), "from": solanaJoinWallet, "to": to, "amount": amount})
	request := httptest.NewRequest(http.MethodPost, "/users/self/solana/deposit", bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	engine.ServeHTTP(recorder, request)
	return recorder
}

func newDepositHarness(t *testing.T) *withdrawHarness {
	t.Helper()
	h := newWithdrawHarness(t)
	h.balance = balanceOf(30_000_000)
	h.app.PrivyWallet = depositRoles{wallets: depositWallets()}
	return h
}

func depositInstructions(t *testing.T, rec *httptest.ResponseRecorder) (apimodels.SolanaTransactionRequest, string) {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var tx apimodels.SolanaTransactionRequest
	if err := json.Unmarshal(rec.Body.Bytes(), &tx); err != nil {
		t.Fatal(err)
	}
	got, _ := json.Marshal(tx.Instructions)
	return tx, string(got)
}

func wantInstructions(instructions ...solanatx.Instruction) string {
	bodies := make([]apimodels.SolanaAccountInstruction, len(instructions))
	for i, instruction := range instructions {
		bodies[i] = solanaInstructionBody(instruction)
	}
	raw, _ := json.Marshal(bodies)
	return string(raw)
}

func depositTransfer(d solanaprogram.Deployment, amount uint64) solanatx.Instruction {
	from, to := solanatx.MustPublicKey(solanaJoinWallet), withdrawRecipient()
	return solanatx.TransferChecked(d.TokenAccount(from), d.PaymentMint, d.TokenAccount(to), from, amount, solanaPaymentDecimals, d.TokenProgram)
}

func TestSolanaDepositTransfersIntoAnAccountThatReceives(t *testing.T) {
	h := newDepositHarness(t)
	tx, got := depositInstructions(t, h.deposit(t, withdrawRecipient().String(), "10000000"))
	if want := wantInstructions(depositTransfer(h.deployment, 10_000_000)); got != want {
		t.Fatalf("instructions %s\nwant %s", got, want)
	}
	if tx.From != solanaJoinWallet || tx.Chain != testDevnetChain || tx.DeploymentID != string(h.deployment.ID) {
		t.Fatalf("transaction = %+v", tx)
	}
}

// The brought wallet pays the rent of the League.fun wallet's token account,
// with the idempotent create, so a create that lands first does not fail it.
func TestSolanaDepositCreatesAMissingTokenAccount(t *testing.T) {
	cases := map[string]func(solanaprogram.Deployment) any{
		"no account": func(solanaprogram.Deployment) any { return nil },
		// Anyone can send SOL to the address; that must not block a deposit.
		"a plain account that holds SOL": func(solanaprogram.Deployment) any {
			return map[string]any{"owner": solanatx.SystemProgram.String(), "lamports": 5000, "data": []string{"", "base64"}}
		},
	}
	for name, recipient := range cases {
		t.Run(name, func(t *testing.T) {
			h := newDepositHarness(t)
			h.recipient = recipient
			_, got := depositInstructions(t, h.deposit(t, withdrawRecipient().String(), "10000000"))
			create, err := solanatx.CreateAssociatedTokenAccount(solanatx.MustPublicKey(solanaJoinWallet), withdrawRecipient(),
				h.deployment.PaymentMint, h.deployment.TokenProgram)
			if err != nil {
				t.Fatal(err)
			}
			if create.Data[0] != 1 {
				t.Fatalf("create data %v, want the idempotent create", create.Data)
			}
			if want := wantInstructions(create, depositTransfer(h.deployment, 10_000_000)); got != want {
				t.Fatalf("instructions %s\nwant %s", got, want)
			}
		})
	}
}

func TestSolanaDepositRefusesAnUnusableTokenAccount(t *testing.T) {
	cases := map[string]func(solanaprogram.Deployment) any{
		"a frozen account": func(d solanaprogram.Deployment) any {
			return withdrawTokenAccount(d.PaymentMint, withdrawRecipient(), 0, 2)
		},
		"an account another wallet now owns": func(d solanaprogram.Deployment) any {
			return withdrawTokenAccount(d.PaymentMint, solanatx.PublicKey{9}, 0, 1)
		},
		"an account of another mint": func(solanaprogram.Deployment) any {
			return withdrawTokenAccount(solanatx.PublicKey{4}, withdrawRecipient(), 0, 1)
		},
		"a data account of another program": func(solanaprogram.Deployment) any {
			return map[string]any{"owner": solanatx.PublicKey{5}.String(), "lamports": 5000, "data": []string{"AAAA", "base64"}}
		},
	}
	for name, recipient := range cases {
		t.Run(name, func(t *testing.T) {
			h := newDepositHarness(t)
			h.recipient = recipient
			rec := h.deposit(t, withdrawRecipient().String(), "10000000")
			if rec.Code != http.StatusBadRequest || errorCode(t, rec) != "solana_token_account_unusable" {
				t.Fatalf("status %d, body %s", rec.Code, rec.Body)
			}
		})
	}
}

func errorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Error
}

func TestSolanaDepositChecksWalletRoles(t *testing.T) {
	managed := withdrawRecipient().String()
	from, to := "from is not a wallet you brought", "to is not your League.fun Solana wallet"
	cases := []struct {
		name    string
		wallets []privy.SolanaLinkedWallet
		error   string
	}{
		{"from is not linked", []privy.SolanaLinkedWallet{depositWallets()[0]}, from},
		{"from is the managed wallet", []privy.SolanaLinkedWallet{
			depositWallets()[0], {Address: solanaJoinWallet, Embedded: true, WalletIndex: walletIndex(1)},
		}, from},
		{"from is an imported wallet", []privy.SolanaLinkedWallet{
			depositWallets()[0], {Address: solanaJoinWallet, Imported: true},
		}, from},
		{"to is not linked", []privy.SolanaLinkedWallet{depositWallets()[1]}, to},
		{"to is a brought wallet", []privy.SolanaLinkedWallet{{Address: managed}, depositWallets()[1]}, to},
		{"to is an imported wallet", []privy.SolanaLinkedWallet{{Address: managed, Imported: true, WalletIndex: walletIndex(0)}, depositWallets()[1]}, to},
		{"to is the managed wallet at index 1", []privy.SolanaLinkedWallet{{Address: managed, Embedded: true, WalletIndex: walletIndex(1)}, depositWallets()[1]}, to},
		{"to is a managed wallet with no index", []privy.SolanaLinkedWallet{{Address: managed, Embedded: true}, depositWallets()[1]}, to},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newDepositHarness(t)
			h.app.PrivyWallet = depositRoles{wallets: tc.wallets}
			rec := h.deposit(t, managed, "1")
			if rec.Code != http.StatusForbidden || errorCode(t, rec) != tc.error {
				t.Fatalf("status %d, body %s; want 403 %q", rec.Code, rec.Body, tc.error)
			}
		})
	}
}

// user_chain_wallets and WalletMembership cannot tell a managed wallet from a
// brought one, so the deposit refuses when Privy cannot answer, even though
// the store lists the sending wallet.
func TestSolanaDepositFailsClosedWithoutPrivy(t *testing.T) {
	cases := []struct {
		name   string
		privy  privy.WalletResolver
		status int
	}{
		{"no Privy client", nil, http.StatusServiceUnavailable},
		{"a Privy client with no role lookup", privySolanaLister{wallets: []string{solanaJoinWallet}}, http.StatusServiceUnavailable},
		{"a Privy error", depositRoles{err: errors.New("privy down")}, http.StatusBadGateway},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newDepositHarness(t)
			h.app.PrivyWallet = tc.privy
			rec := h.deposit(t, withdrawRecipient().String(), "1")
			if rec.Code != tc.status || errorCode(t, rec) != "privy_unavailable" {
				t.Fatalf("status %d, body %s; want %d privy_unavailable", rec.Code, rec.Body, tc.status)
			}
		})
	}
}

func TestSolanaDepositRefusesARequest(t *testing.T) {
	cases := []struct {
		name    string
		balance *uint64
		to      string
		amount  string
	}{
		{"an amount above the balance", balanceOf(5), withdrawRecipient().String(), "6"},
		{"a wallet with no token account", nil, withdrawRecipient().String(), "1"},
		{"a zero amount", balanceOf(5), withdrawRecipient().String(), "0"},
		{"a malformed amount", balanceOf(5), withdrawRecipient().String(), "1.5"},
		{"a malformed recipient", balanceOf(5), "not-a-key", "1"},
		{"the sender as the recipient", balanceOf(5), solanaJoinWallet, "1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newDepositHarness(t)
			h.balance = tc.balance
			if rec := h.deposit(t, tc.to, tc.amount); rec.Code != http.StatusBadRequest {
				t.Fatalf("status %d, want 400: %s", rec.Code, rec.Body)
			}
		})
	}
}

func TestSolanaDepositNeedsSolana(t *testing.T) {
	h := newDepositHarness(t)
	h.app.chains.config.SolanaRPC = nil
	if rec := h.deposit(t, withdrawRecipient().String(), "1"); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status %d, want 503: %s", rec.Code, rec.Body)
	}
}
