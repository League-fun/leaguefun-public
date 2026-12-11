package main

import (
	"math/big"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/ethereum/go-ethereum/core/types"
)

// A settlement log reaches the DB only through the sweep, so the probe must
// hold the cursor below it. Mainnet lost the SettlementClaimed of contract
// league 85, leaf 0 (block 53166410) to a probe ceiling above it.
func TestClassifyProbeLogs_SettlementLogsCapTheCeiling(t *testing.T) {
	withRetiredGateways(t)
	at := func(block uint64) types.Log { return types.Log{Address: testCurrentProxy, BlockNumber: block} }

	cases := map[string]gatewayLogs{
		"SettlementClaimed": {settlementClaims: []*gateway.GatewaySettlementClaimed{
			{LeagueId: big.NewInt(85), Index: big.NewInt(0), Raw: at(53166410)},
		}},
		"SettlementPublished": {publications: []*gateway.GatewaySettlementPublished{
			{LeagueId: big.NewInt(85), Raw: at(53166410)},
		}},
		"LeagueCancelled": {cancels: []*gateway.GatewayLeagueCancelled{
			{LeagueId: big.NewInt(85), Raw: at(53166410)},
		}},
	}
	for name, parsed := range cases {
		t.Run(name, func(t *testing.T) {
			missed, vt := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 53166500)
			if missed != "" {
				t.Fatalf("a log with no WS subscription was reported as a WS miss: %q", missed)
			}
			if vt != 53166409 {
				t.Errorf("verifiedThrough = %d, want 53166409, one below the log", vt)
			}
		})
	}
}

// With a WS miss above a settlement log, the lower of the two caps the ceiling.
func TestClassifyProbeLogs_SettlementLogBelowAMiss(t *testing.T) {
	withRetiredGateways(t)
	parsed := gatewayLogs{
		claims: []*gateway.GatewayClaimed{claimedEventAt(testCurrentProxy, 300, 0)},
		settlementClaims: []*gateway.GatewaySettlementClaimed{
			{LeagueId: big.NewInt(85), Index: big.NewInt(0), Raw: types.Log{Address: testCurrentProxy, BlockNumber: 120}},
		},
	}
	missed, vt := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 500)
	if missed == "" {
		t.Fatalf("the Claimed the WS did not deliver must still force a reconnect")
	}
	if vt != 119 {
		t.Errorf("verifiedThrough = %d, want 119", vt)
	}
}

// A sponsorship the WS did not deliver is a miss like any other subscribed
// event. Otherwise the probe moves the cursor past it before the sweep reads it.
func TestClassifyProbeLogs_MissedSponsorshipCapsTheCeiling(t *testing.T) {
	withRetiredGateways(t)
	parsed := gatewayLogs{sponsorships: []*gateway.GatewayLeagueSponsored{
		{LeagueId: big.NewInt(85), Amount: big.NewInt(1), Raw: types.Log{Address: testCurrentProxy, BlockNumber: 200, Index: 1}},
	}}
	missed, vt := classifyProbeLogs(parsed, map[eventKey]struct{}{}, 500)
	if missed == "" {
		t.Fatalf("an undelivered LeagueSponsored must force a reconnect")
	}
	if vt != 199 {
		t.Errorf("verifiedThrough = %d, want 199", vt)
	}

	seen := map[eventKey]struct{}{{block: 200, idx: 1}: {}}
	if missed, vt := classifyProbeLogs(parsed, seen, 500); missed != "" || vt != 500 {
		t.Errorf("a delivered LeagueSponsored: missed=%q vt=%d, want clean pass to 500", missed, vt)
	}
}

// When the sweep fails long enough, the window starts above the cursor. The
// probe did not scan the blocks between, so it must not move the cursor.
func TestContiguousCeiling(t *testing.T) {
	cases := []struct {
		name                    string
		start, cursor, verified uint64
		want                    uint64
	}{
		{"window overlaps the cursor", 100, 300, 500, 500},
		{"window starts right after the cursor", 301, 300, 500, 500},
		{"gap between cursor and window", 302, 300, 500, 0},
	}
	for _, c := range cases {
		if got := contiguousCeiling(c.start, c.cursor, c.verified); got != c.want {
			t.Errorf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
}
