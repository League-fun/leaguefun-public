package gateway

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"testing"
)

// The selector a live node actually produced, copied from the scheduler log that
// found this: a wave lost three leagues to it while another process created one
// with the same signer. A literal, because the point is to pin the rendering the
// scheduler matches on, not to recompute keccak and compare it with itself.
const invalidNonceSelector = "756688fe"

func TestSelectorInvalidNonce_IsWhatTheChainRenders(t *testing.T) {
	if got := hex.EncodeToString(selectorInvalidNonce); got != invalidNonceSelector {
		t.Errorf("InvalidNonce() selector = %s, want %s", got, invalidNonceSelector)
	}
}

// The name has to exist in the ABI, or the selector above is pinning a revert
// the contract cannot emit.
func TestSelectorInvalidNonce_TheContractDeclaresIt(t *testing.T) {
	raw, err := os.ReadFile("gateway.abi")
	if err != nil {
		t.Fatalf("read gateway.abi: %v", err)
	}
	var entries []struct {
		Type string `json:"type"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &entries); err != nil {
		t.Fatalf("parse gateway.abi: %v", err)
	}
	var errNames []string
	for _, e := range entries {
		if e.Type == "error" {
			errNames = append(errNames, e.Name)
		}
	}
	if !slices.Contains(errNames, "InvalidNonce") {
		t.Errorf("gateway.abi declares no InvalidNonce error; it has %v", errNames)
	}
}

func TestIsInvalidNonce(t *testing.T) {
	// The exact string go-ethereum produced for the failed wave.
	reverted := errors.New(
		"failed to broadcast createLeague transaction: execution reverted: custom error 0x756688fe",
	)
	other := errors.New("execution reverted: custom error 0x1f2a2005")

	for _, tc := range []struct {
		name string
		err  error
		want bool
	}{
		{"the nonce revert", reverted, true},
		{"wrapped once more", fmt.Errorf("tier 2: %w", reverted), true},
		{"a different custom error", other, false},
		{"an rpc failure", errors.New("connection refused"), false},
		{"no error", nil, false},
	} {
		if got := IsInvalidNonce(tc.err); got != tc.want {
			t.Errorf("%s: IsInvalidNonce = %v, want %v", tc.name, got, tc.want)
		}
	}
}
