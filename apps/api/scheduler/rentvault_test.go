package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

func rentVaultChain(t *testing.T, lamports string) *solanaChain {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"context":{"slot":1},"value":` + lamports + `}}`))
	}))
	t.Cleanup(server.Close)
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	return &solanaChain{key: "solana-test", rpc: rpc, rentVaultAlert: 1_000, deployment: solanaprogram.Deployment{Config: solanatx.PublicKey{3}}}
}

func TestRentVaultCheckAlertsBelowItsThreshold(t *testing.T) {
	out := captureSchedulerOutput(t, func() {
		if err := rentVaultChain(t, "999").checkRentVault(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
	if !strings.Contains(out, "ALERT: the rent vault") || !strings.Contains(out, "holds 999 lamports") {
		t.Fatalf("no alert for a low vault: %s", out)
	}
	out = captureSchedulerOutput(t, func() {
		if err := rentVaultChain(t, "1000").checkRentVault(t.Context()); err != nil {
			t.Fatal(err)
		}
	})
	if strings.Contains(out, "ALERT") {
		t.Fatalf("an alert for a funded vault: %s", out)
	}
}
