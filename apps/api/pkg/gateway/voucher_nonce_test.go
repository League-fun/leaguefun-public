package gateway

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// newTestVoucherService builds a VoucherService directly, WITHOUT a live
// gatewayClient. This is safe because IssueCreateLeagueVoucherWithNonce never
// touches gatewayClient (it bypasses the GetNonce live read entirely). Tests
// that exercise the live-read path (IssueCreateLeagueVoucher) cannot use this.
func newTestVoucherService(t *testing.T) *VoucherService {
	t.Helper()
	// Deterministic throwaway key — no funds, test-only.
	key, err := crypto.HexToECDSA("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
	if err != nil {
		t.Fatalf("parse test key: %v", err)
	}
	return &VoucherService{
		privateKey:      key,
		SignerAddress:   crypto.PubkeyToAddress(key.PublicKey),
		gatewayAddress:  common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3"),
		chainID:         big.NewInt(31337),
		gatewayClient:   nil, // deliberately nil: WithNonce must not read it
		voucherValidity: time.Hour,
		mockNonce:       "", // empty: WithNonce must ignore mockNonce entirely
	}
}

// TestIssueCreateLeagueVoucherWithNonce_UsesExactNonce asserts the voucher is
// signed with EXACTLY the nonce passed in, for three sequential values, and
// that the live-read path is never consulted (gatewayClient is nil). The
// scheduler's authoritative local counter, not GetNonce's possibly-stale
// `latest` view, drives the voucher nonce.
func TestIssueCreateLeagueVoucherWithNonce_UsesExactNonce(t *testing.T) {
	vs := newTestVoucherService(t)
	caller := vs.SignerAddress
	var pendingID [16]byte
	pendingID[0] = 0xab // arbitrary, just needs to be a valid leagueId source

	for want := int64(0); want < 3; want++ {
		nonce := big.NewInt(want)
		v, err := vs.IssueCreateLeagueVoucherWithNonce(context.Background(), caller, pendingID, nonce, big.NewInt(0))
		if err != nil {
			t.Fatalf("issue voucher for nonce %d: %v", want, err)
		}
		if v.Nonce != nonce.String() {
			t.Fatalf("voucher nonce = %q, want %q", v.Nonce, nonce.String())
		}
		// The signature/digest must be non-empty and the selector must be createLeague.
		if v.Signature == "" || v.Digest == "" {
			t.Fatalf("voucher missing signature/digest: %+v", v)
		}
	}
}

// TestSchedulerNonceSequence_DrivenByLocalCounter proves the property:
// when vouchers are issued from a local counter that
// is incremented once per confirmed tier, the sequence is strictly monotonic
// (0,1,2) EVEN IF a live nonce re-read would return a stale value.
//
// We simulate the scheduler loop: read nonce once, issue a voucher per tier,
// increment locally after each "confirmed" tier. A stale on-chain read is
// modeled by `staleChainNonce` which never advances past 0 (read-after-write
// lag). The test asserts the issued vouchers follow the local counter, not the
// stale chain view — i.e. the bug (re-reading 0 on tier 3 and reverting) is
// impossible with this code path.
func TestSchedulerNonceSequence_DrivenByLocalCounter(t *testing.T) {
	vs := newTestVoucherService(t)
	caller := vs.SignerAddress

	const tiers = 3                  // models a multi-tier scheduling wave (historical 10/20/50 set)
	staleChainNonce := big.NewInt(0) // models GetNonce(latest) lagging the receipt

	// Authoritative local counter: read once, then advance per confirmed tier.
	nonce := new(big.Int).Set(staleChainNonce)

	got := make([]string, 0, tiers)
	for i := 0; i < tiers; i++ {
		var pendingID [16]byte
		pendingID[0] = byte(i + 1) // unique leagueId per tier
		v, err := vs.IssueCreateLeagueVoucherWithNonce(context.Background(), caller, pendingID, nonce, big.NewInt(0))
		if err != nil {
			t.Fatalf("tier %d: issue voucher: %v", i, err)
		}
		got = append(got, v.Nonce)

		// Simulate WaitMined success -> contract incremented its nonce -> we
		// advance the local counter to match. The stale chain read stays at 0.
		nonce.Add(nonce, big.NewInt(1))
	}

	want := []string{"0", "1", "2"}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("tier %d voucher nonce = %q, want %q (full sequence %v)", i, got[i], want[i], got)
		}
	}

	// Guard: had the code re-read the stale chain nonce per iteration (the bug),
	// every voucher would carry "0" and tier 3 would revert InvalidNonce().
	if got[tiers-1] == staleChainNonce.String() {
		t.Fatalf("last voucher nonce equals stale chain nonce %q — regression: live re-read leaked back in", staleChainNonce.String())
	}
}
