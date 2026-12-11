package main

// Receipt-path tests for the createLeague fast path (leagues.go step 6), which
// CODE-01 Approach A relies on to own the pending->leagues write.
//
// Issue #156: the loop decoded the receipt with the abigen parser only, so it
// could never match the 2-param LeagueCreated that every deployed Gateway still
// emits. Every creation logged an ERROR and fell back to the WS heuristic —
// the race Approach A exists to close. The suite missed it because the chain
// fixture returned an empty types.Log, which any decode accepts.

import (
	"context"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// erc20TransferTopic is topic[0] of ERC20 Transfer(address,address,uint256). A
// Transfer log carries 3 topics and no LeagueCreated field, so it is the shape
// that must never reach parseLegacyLeagueCreated, which validates the topic
// COUNT and not topic[0].
var erc20TransferTopic = common.HexToHash("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")

// noLeagueCreatedLog is the ERROR the receipt path logs when it finds no
// LeagueCreated event in a mined createLeague receipt.
const noLeagueCreatedLog = "receipt has no LeagueCreated log"

// loggedMessage reports whether any captured record contains substr.
func loggedMessage(logs []capturedLog, substr string) bool {
	for _, l := range logs {
		if strings.Contains(l.msg, substr) {
			return true
		}
	}
	return false
}

// runOneTier schedules a single fee tier against the given chain. It reports the
// promotions the scheduler wrote and everything it logged.
func runOneTier(t *testing.T, chain *fakeLeagueChain) ([]nonceFakeConfirmCall, []capturedLog) {
	t.Helper()
	logs := captureSchedulerLogs(t)
	vs, auth := newNonceTestSigner(t)
	st := newNonceFakeStore()
	if err := scheduleTiers(context.Background(), st, vs, auth, chain, nonceTestMints(10)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}
	return st.leagueRepo.confirmed, logs()
}

// TestScheduleTiers_PromotesFromLegacyTopicReceipt is the regression test for
// issue #156. The Gateway on Base mainnet and on Base Sepolia both emit the
// 2-param LeagueCreated, so this is the shape production returns today.
func TestScheduleTiers_PromotesFromLegacyTopicReceipt(t *testing.T) {
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("resolve gateway event ids: %v", err)
	}
	confirmed, logs := runOneTier(t, &fakeLeagueChain{receiptTopic: evtLeagueCreatedOld})

	if len(confirmed) != 1 {
		t.Fatalf("promotions = %d; want 1 — the receipt path must decode the legacy topic itself", len(confirmed))
	}
	if confirmed[0].contractID != 1 {
		t.Errorf("promoted contract id = %d; want 1 (topic[1] of the legacy log)", confirmed[0].contractID)
	}
	if loggedMessage(logs, noLeagueCreatedLog) {
		t.Error("the receipt path logged its ERROR branch for a valid legacy log")
	}
}

// TestScheduleTiers_PromotesFromCurrentTopicReceipt keeps the 3-param branch
// wired to the abigen decoder once the loop dispatches on topic[0].
func TestScheduleTiers_PromotesFromCurrentTopicReceipt(t *testing.T) {
	confirmed, logs := runOneTier(t, &fakeLeagueChain{})

	if len(confirmed) != 1 {
		t.Fatalf("promotions = %d; want 1", len(confirmed))
	}
	if confirmed[0].contractID != 1 {
		t.Errorf("promoted contract id = %d; want 1", confirmed[0].contractID)
	}
	if loggedMessage(logs, noLeagueCreatedLog) {
		t.Error("the receipt path logged its ERROR branch for a valid current log")
	}
}

// TestScheduleTiers_PromotesFromAReceiptThatAlsoCarriesAForeignLog is the case
// the hazard is really about: a receipt holding BOTH a foreign log and the
// event. A seeded create emits LeagueSeeded before LeagueCreated, so a loop that
// gave up on the first unrecognized log would promote nothing.
//
// The pairing here is the strongest one available: the foreign log comes first
// and the event carries the legacy topic.
func TestScheduleTiers_PromotesFromAReceiptThatAlsoCarriesAForeignLog(t *testing.T) {
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("resolve gateway event ids: %v", err)
	}
	confirmed, logs := runOneTier(t, &fakeLeagueChain{
		leadingTopic: erc20TransferTopic,
		receiptTopic: evtLeagueCreatedOld,
	})

	if len(confirmed) != 1 {
		t.Fatalf("promotions = %d; want 1 — the loop must skip the foreign log and keep scanning", len(confirmed))
	}
	if confirmed[0].contractID != 1 {
		t.Errorf("promoted contract id = %d; want 1 — the id must come from the LeagueCreated log, not the foreign one", confirmed[0].contractID)
	}
	if loggedMessage(logs, noLeagueCreatedLog) {
		t.Error("the receipt path logged its ERROR branch for a receipt that does carry the event")
	}
}

// TestScheduleTiers_IgnoresForeignReceiptLog proves the loop selects on
// topic[0]. A receipt holds every log of the transaction, and an ERC20 Transfer
// has the same 3-topic shape as the legacy event.
func TestScheduleTiers_IgnoresForeignReceiptLog(t *testing.T) {
	confirmed, logs := runOneTier(t, &fakeLeagueChain{receiptTopic: erc20TransferTopic})

	if len(confirmed) != 0 {
		t.Fatalf("promotions = %d; want 0 — an ERC20 Transfer is not a LeagueCreated", len(confirmed))
	}
	if !loggedMessage(logs, noLeagueCreatedLog) {
		t.Error("want the ERROR branch for a receipt whose only log is an ERC20 Transfer")
	}
}
