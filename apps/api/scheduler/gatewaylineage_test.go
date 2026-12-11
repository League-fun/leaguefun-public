package main

import (
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// TestApplyGatewayLineage covers the install and reset contract of the
// retired-proxy lineage, including the empty-is-the-default guarantee.
func TestApplyGatewayLineage(t *testing.T) {
	t.Run("empty means no lineage", func(t *testing.T) {
		withRetiredGateways(t)
		if haveRetiredGateways() {
			t.Fatalf("empty lineage must report haveRetiredGateways() == false")
		}
		if isRetiredGateway(testRetiredProxy) {
			t.Errorf("with no lineage no address may classify as retired")
		}
		if retiredGatewayLabel() != "none" {
			t.Errorf("label = %q, want \"none\"", retiredGatewayLabel())
		}
	})

	t.Run("installs and matches case-insensitively", func(t *testing.T) {
		withRetiredGateways(t, testRetiredProxy)
		if !haveRetiredGateways() {
			t.Fatalf("declared lineage must report haveRetiredGateways() == true")
		}
		if !isRetiredGateway(testRetiredProxy) {
			t.Errorf("declared address does not classify as retired")
		}
		if isRetiredGateway(testCurrentProxy) {
			t.Errorf("current proxy must never classify as retired")
		}
		// A stored gateway_address is lowercase, but a checksummed value must
		// match too, or a case-sensitive compare misclassifies every row.
		if !isRetiredGatewayHex(strings.ToLower(testRetiredProxy.Hex())) {
			t.Errorf("lowercase hex does not classify as retired")
		}
		if !isRetiredGatewayHex(testRetiredProxy.Hex()) {
			t.Errorf("checksummed hex does not classify as retired")
		}
		if !isRetiredGatewayHex("  " + testRetiredProxy.Hex() + "  ") {
			t.Errorf("padded hex does not classify as retired")
		}
	})

	t.Run("reset clears previous lineage", func(t *testing.T) {
		withRetiredGateways(t, testRetiredProxy)
		ApplyGatewayLineage(nil)
		if haveRetiredGateways() || isRetiredGateway(testRetiredProxy) {
			t.Fatalf("ApplyGatewayLineage(nil) must fully reset the lineage")
		}
	})

	t.Run("blank entries are ignored", func(t *testing.T) {
		prevAddrs, prevSet := retiredGatewayAddresses, retiredGatewayHexSet
		t.Cleanup(func() { retiredGatewayAddresses, retiredGatewayHexSet = prevAddrs, prevSet })
		ApplyGatewayLineage([]string{"", "   "})
		if haveRetiredGateways() {
			t.Fatalf("an all-blank list must resolve to no lineage, not a bogus zero address")
		}
	})
}

// classifyProbeLogs: the reconnect-storm guard.
//
// The probe scans the retired lineage, so it sees logs the WS Watch*
// subscriptions — bound to the current proxy — can never deliver. Treating one
// as a WS miss would force a reconnect on every probe pass. These tests pin the
// two invariants that prevent it while still letting the sweep ingest the log.

func claimedEventAt(emitter common.Address, block uint64, idx uint) *gateway.GatewayClaimed {
	return &gateway.GatewayClaimed{
		Player: common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810"),
		Amount: big.NewInt(65_196_600),
		Raw: types.Log{
			Address:     emitter,
			BlockNumber: block,
			Index:       idx,
			TxHash:      common.HexToHash("0x2393d69ffdd74eea8be2c77de98c38f20f3bb0246ee3126544e1487a79c84387"),
		},
	}
}

// TestClassifyProbeLogs_RetiredClaimNeverForcesReconnect: A retired-proxy
// Claimed the WS could not have delivered must not be reported as missed, and
// must cap the cursor-advance ceiling strictly below its block so the catch-up
// sweep still scans it.
func TestClassifyProbeLogs_RetiredClaimNeverForcesReconnect(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)

	parsed := gatewayLogs{claims: []*gateway.GatewayClaimed{
		claimedEventAt(testRetiredProxy, 44778183, 3),
	}}
	missed, verifiedThrough := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 44778500)

	if missed != "" {
		t.Fatalf("retired-proxy Claimed reported as a WS miss (%q) — this forces a reconnect on EVERY probe pass", missed)
	}
	if verifiedThrough != 44778182 {
		t.Errorf("verifiedThrough = %d, want 44778182 (one below the retired log, so the sweep still ingests it)", verifiedThrough)
	}
}

// TestClassifyProbeLogs_CurrentProxyClaimStillFlagged: The guard is scoped to
// retired emitters only: a missed Claimed from the current proxy must still
// force a reconnect, which is what the probe is for.
func TestClassifyProbeLogs_CurrentProxyClaimStillFlagged(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)

	parsed := gatewayLogs{claims: []*gateway.GatewayClaimed{
		claimedEventAt(testCurrentProxy, 44778183, 3),
	}}
	missed, verifiedThrough := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 44778500)

	if !strings.Contains(missed, "WS missed Claimed") {
		t.Fatalf("current-proxy Claimed not delivered via WS must be flagged as missed, got %q", missed)
	}
	if verifiedThrough != 44778182 {
		t.Errorf("verifiedThrough = %d, want 44778182", verifiedThrough)
	}
}

// TestClassifyProbeLogs_LowestOfMissedAndRetiredWins: With both a WS miss and
// a retired-proxy log in the window, the ceiling must be the lower of the two,
// so a cursor advance skips neither.
func TestClassifyProbeLogs_LowestOfMissedAndRetiredWins(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)

	t.Run("retired log is lower", func(t *testing.T) {
		parsed := gatewayLogs{claims: []*gateway.GatewayClaimed{
			claimedEventAt(testRetiredProxy, 100, 0),
			claimedEventAt(testCurrentProxy, 200, 0),
		}}
		missed, vt := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 500)
		if missed == "" {
			t.Fatalf("the current-proxy miss must still force a reconnect")
		}
		if vt != 99 {
			t.Errorf("verifiedThrough = %d, want 99 (the LOWER of retired@100 and missed@200)", vt)
		}
	})

	t.Run("missed log is lower", func(t *testing.T) {
		parsed := gatewayLogs{claims: []*gateway.GatewayClaimed{
			claimedEventAt(testRetiredProxy, 300, 0),
			claimedEventAt(testCurrentProxy, 150, 0),
		}}
		missed, vt := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 500)
		if missed == "" {
			t.Fatalf("the current-proxy miss must still force a reconnect")
		}
		if vt != 149 {
			t.Errorf("verifiedThrough = %d, want 149 (the LOWER of missed@150 and retired@300)", vt)
		}
	})
}

// TestClassifyProbeLogs_CleanPassAdvancesToEnd: Nothing missed and nothing
// retired in the window advances the cursor to the scanned head. Also covers
// the already-seen-via-WS short-circuit.
func TestClassifyProbeLogs_CleanPassAdvancesToEnd(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)

	ev := claimedEventAt(testCurrentProxy, 400, 2)
	seen := map[eventKey]struct{}{{block: 400, idx: 2}: {}}
	missed, vt := classifyProbeLogs(gatewayLogs{claims: []*gateway.GatewayClaimed{ev}}, seen, 500)
	if missed != "" {
		t.Fatalf("an event delivered via WS must not be flagged, got %q", missed)
	}
	if vt != 500 {
		t.Errorf("verifiedThrough = %d, want 500 (clean pass advances to the scanned head)", vt)
	}
}

// TestClassifyProbeLogs_NoLineageUnchanged: With no lineage declared, a log
// from any address that the WS did not deliver is a plain miss.
func TestClassifyProbeLogs_NoLineageUnchanged(t *testing.T) {
	withRetiredGateways(t) // explicitly empty

	parsed := gatewayLogs{claims: []*gateway.GatewayClaimed{
		claimedEventAt(testRetiredProxy, 44778183, 3),
	}}
	missed, vt := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 44778500)
	if !strings.Contains(missed, "WS missed Claimed") {
		t.Fatalf("with no lineage every undelivered log is a miss, got %q", missed)
	}
	if vt != 44778182 {
		t.Errorf("verifiedThrough = %d, want 44778182", vt)
	}
}
