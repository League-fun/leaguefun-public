package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// An event reader pointed at another cluster must not apply that cluster's
// history; it refuses before it reads the cursor.
func TestSolanaReaderRefusesAnotherClustersRPC(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":"5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"}`))
	}))
	defer server.Close()
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	chain := &solanaChain{rpc: rpc, genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"}
	if err := chain.readEvents(t.Context()); err == nil || !strings.Contains(err.Error(), "genesis") {
		t.Fatalf("another cluster's history was read: %v", err)
	}
}
