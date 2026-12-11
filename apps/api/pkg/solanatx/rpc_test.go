package solanatx

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

// The refusal is the shape a mainnet RPC returned on 2026-11-06.
func TestContextSlotBehindReadsTheRefusingNodesSlot(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"error":{"code":-32016,"message":"Minimum context slot has not been reached","data":{"contextSlot":465913928}}}`))
	}))
	defer server.Close()
	rpc, err := NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	callErr := rpc.Call(t.Context(), "getSignaturesForAddress", []any{}, nil)
	slot, ok := ContextSlotBehind(fmt.Errorf("read signatures: %w", callErr))
	if !ok || slot != 465913928 {
		t.Fatalf("ContextSlotBehind = %d, %v; want 465913928, true", slot, ok)
	}
}

func TestContextSlotBehindIgnoresOtherErrors(t *testing.T) {
	for name, err := range map[string]error{
		"another code":     &RPCError{Code: -32000, Data: []byte(`{"contextSlot":5}`)},
		"no data":          &RPCError{Code: -32016},
		"no context slot":  &RPCError{Code: -32016, Data: []byte(`{"other":5}`)},
		"not an RPC error": fmt.Errorf("Solana RPC getSlot returned HTTP 503"),
		"nil":              nil,
	} {
		if slot, ok := ContextSlotBehind(err); ok {
			t.Errorf("%s: ContextSlotBehind = %d, true", name, slot)
		}
	}
}
