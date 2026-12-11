package main

// Tests for handleLeagueCreated (leaguecreated.go): the Vector A/B idempotency
// contract, and the PATH 1 voucher-correlation-id recovery (with its PATH 2
// legacy-topic fallback).

import (
	"context"
	"encoding/hex"
	"math/big"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
)

// --- Helpers ----------------------------------------------------------------

// newLeagueCreatedEvent builds a minimal CURRENT-topic GatewayLeagueCreated
// event whose LeagueId is the given contract id and whose voucherLeagueId is the
// given pending UUID — the correlation id the contract echoes back from the
// signed voucher. Raw.TxHash is set to a stable test value so handler-log lines
// stay stable across runs (an aid to debugging if these tests ever fail).
func newLeagueCreatedEvent(contractID uint64, pendingID models.LeagueID) *gateway.GatewayLeagueCreated {
	ev := newLegacyLeagueCreatedEvent(contractID)
	ev.VoucherLeagueId = new(big.Int).SetBytes(pendingID[:])
	return ev
}

// newLegacyLeagueCreatedEvent builds the PRE-UPGRADE 2-param shape: no correlation
// id at all. A nil VoucherLeagueId is exactly what parseLegacyLeagueCreated
// produces for a legacy-topic log, and it is the signal that routes
// handleLeagueCreated onto its heuristic recovery path.
func newLegacyLeagueCreatedEvent(contractID uint64) *gateway.GatewayLeagueCreated {
	return &gateway.GatewayLeagueCreated{
		LeagueId: new(big.Int).SetUint64(contractID),
		Creator:  common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138"), // dedraft signer
		Raw: types.Log{
			TxHash: common.HexToHash("0xfeeddeadbeef0000000000000000000000000000000000000000000000000000"),
		},
	}
}

// --- TestHandleLeagueCreated_VectorA_ReplayIdempotent -----------------------
//
// Vector A: scheduler restart + WS catch-up replay.
//
// Pre-condition: 2 leagues rows ALREADY exist (the scheduler-side
// ConfirmFromPending already ran for both during their original scheduleLeague
// invocations). On restart, WS catch-up re-delivers the same LeagueCreated
// events in whatever order the chain returns them. With the happy-path
// short-circuit, the handler must produce ZERO new rows and ZERO errors
// regardless of arrival order.
//
// Asserts: total rows count unchanged at 2; per-row contract-id ownership
// intact (pendingA still maps to contractA, pendingB still maps to contractB);
// no errors propagated from either invocation.
func TestHandleLeagueCreated_VectorA_ReplayIdempotent(t *testing.T) {
	fs := newFakeStore()

	pendingA := models.LeagueID(uuid.New())
	pendingB := models.LeagueID(uuid.New())
	contractA := uint64(100)
	contractB := uint64(101)

	// Mapping is already committed for both leagues — the scheduler-side
	// ConfirmFromPending has already run.
	cA := contractA
	cB := contractB
	fs.leagues[pendingA] = models.League{ID: pendingA, Name: "A", ContractLeagueID: &cA}
	fs.leagues[pendingB] = models.League{ID: pendingB, Name: "B", ContractLeagueID: &cB}

	// Adversarial replay order: B then A (the WS catch-up may stream events
	// in any order; reverse-insertion is the case where a
	// GetLatestUnconsumedByWallet heuristic misattributes).
	evB := newLeagueCreatedEvent(contractB, pendingB)
	evA := newLeagueCreatedEvent(contractA, pendingA)

	if err := handleLeagueCreated(context.Background(), fs, nil, evB); err != nil {
		t.Fatalf("Vector A replay (B-first): expected nil error, got %v", err)
	}
	if err := handleLeagueCreated(context.Background(), fs, nil, evA); err != nil {
		t.Fatalf("Vector A replay (A-second): expected nil error, got %v", err)
	}

	if len(fs.leagues) != 2 {
		t.Errorf("Vector A: expected 2 leagues rows after replay, got %d", len(fs.leagues))
	}

	got := fs.leagues[pendingA]
	if got.ContractLeagueID == nil || *got.ContractLeagueID != contractA {
		t.Errorf("Vector A: pendingA maps to wrong contract id — got %v, want %d", got.ContractLeagueID, contractA)
	}
	got = fs.leagues[pendingB]
	if got.ContractLeagueID == nil || *got.ContractLeagueID != contractB {
		t.Errorf("Vector A: pendingB maps to wrong contract id — got %v, want %d", got.ContractLeagueID, contractB)
	}

	// Per-contract-id row-count audit — guards against a replay inserting a
	// SECOND leagues row sharing the same contract_league_id.
	countA, countB := 0, 0
	for _, l := range fs.leagues {
		if l.ContractLeagueID == nil {
			continue
		}
		switch *l.ContractLeagueID {
		case contractA:
			countA++
		case contractB:
			countB++
		}
	}
	if countA != 1 || countB != 1 {
		t.Errorf("Vector A: contract-id ownership broken — countA=%d countB=%d (want 1 each)", countA, countB)
	}
}

// --- TestHandleLeagueCreated_VectorB_LiveRace -------------------------------
//
// Vector B: live race during batched scheduleLeague.
//
// Models the ordering: scheduler issues two createLeague vouchers
// back-to-back; after each WaitMined the scheduler-side ConfirmFromPending
// writes the pending->contract mapping atomically. THEN the WS handler fires
// for both events (in arbitrary order — we pick reverse to be adversarial).
//
// With the idempotent handler shape, both WS deliveries should no-op
// — the scheduler-side writes already created the mappings. Asserts: exactly
// 2 leagues rows with non-overlapping contract_league_id values; both pending
// rows promoted (zero remaining); the WS handlers produce zero new rows.
func TestHandleLeagueCreated_VectorB_LiveRace(t *testing.T) {
	fs := newFakeStore()

	pendingA := models.LeagueID(uuid.New())
	pendingB := models.LeagueID(uuid.New())
	fs.pendingLeagues[pendingA] = models.PendingLeague{ID: pendingA, Name: "A"}
	fs.pendingLeagues[pendingB] = models.PendingLeague{ID: pendingB, Name: "B"}
	fs.vouchers["digA"] = models.Voucher{Digest: "digA", LeagueID: &pendingA, Signature: "sigA"}
	fs.vouchers["digB"] = models.Voucher{Digest: "digB", LeagueID: &pendingB, Signature: "sigB"}

	contractA := uint64(200)
	contractB := uint64(201)

	// Scheduler writes mapping A — the post-WaitMined block in scheduleLeague.
	if _, err := fs.League().ConfirmFromPending(context.Background(), pendingA, &contractA, nil, "digA"); err != nil {
		t.Fatalf("scheduler write A: %v", err)
	}
	// Scheduler writes mapping B — this happens BEFORE the WS handler for
	// event A has fired (the race window). Disambiguation is by pendingID
	// inside the same tx — completely independent of unconsumed-voucher
	// ordering for this wallet+selector.
	if _, err := fs.League().ConfirmFromPending(context.Background(), pendingB, &contractB, nil, "digB"); err != nil {
		t.Fatalf("scheduler write B: %v", err)
	}

	// Now the WS handler fires for both — reverse order to be adversarial.
	evB := newLeagueCreatedEvent(contractB, pendingB)
	evA := newLeagueCreatedEvent(contractA, pendingA)
	if err := handleLeagueCreated(context.Background(), fs, nil, evB); err != nil {
		t.Fatalf("WS handler B: %v", err)
	}
	if err := handleLeagueCreated(context.Background(), fs, nil, evA); err != nil {
		t.Fatalf("WS handler A: %v", err)
	}

	if len(fs.leagues) != 2 {
		t.Errorf("Vector B: expected 2 leagues rows, got %d", len(fs.leagues))
	}
	if got := fs.leagues[pendingA]; got.ContractLeagueID == nil || *got.ContractLeagueID != contractA {
		t.Errorf("Vector B: pendingA -> wrong contract id (got %v, want %d)", got.ContractLeagueID, contractA)
	}
	if got := fs.leagues[pendingB]; got.ContractLeagueID == nil || *got.ContractLeagueID != contractB {
		t.Errorf("Vector B: pendingB -> wrong contract id (got %v, want %d)", got.ContractLeagueID, contractB)
	}
	if len(fs.pendingLeagues) != 0 {
		t.Errorf("Vector B: expected zero pending rows after promotion, got %d", len(fs.pendingLeagues))
	}

	// Non-overlapping contract_league_id assertion — explicit count per id
	// to catch any future regression that would replay a write under the
	// wrong pendingID.
	countA, countB := 0, 0
	for _, l := range fs.leagues {
		if l.ContractLeagueID == nil {
			continue
		}
		switch *l.ContractLeagueID {
		case contractA:
			countA++
		case contractB:
			countB++
		}
	}
	if countA != 1 || countB != 1 {
		t.Errorf("Vector B: non-overlapping contract-id property broken — countA=%d countB=%d", countA, countB)
	}
}

// --- Correlation-id recovery (the upgrade-window behaviour) -----------------
//
// The contract echoes the signed voucher's leagueId — the pending league's
// UUID — back in LeagueCreated. These tests cover the crash-recovery path only:
// each one deliberately leaves the leagues row absent so handleLeagueCreated
// walks past its happy-path short-circuit and has to work out which pending
// league the event belongs to.

// testCreateSelector is the selector column value the voucher rows carry —
// derived from the production constant rather than pasted, so a selector change
// cannot leave the fixtures quietly matching nothing.
var testCreateSelector = "0x" + hex.EncodeToString(gateway.SelectorCreateLeague)

// defaultTestCreator is newLeagueCreatedEvent's creator address (the dedraft
// signer).
const defaultTestCreator = "0x57EE9d4a6ED17B2817C686917089948363F00138"

// seedPendingWithVoucher stages the state a crash between tx-send and
// ConfirmFromPending leaves behind: a pending_leagues row plus its unconsumed
// createLeague voucher, and NO leagues row.
func seedPendingWithVoucher(fs *fakeStore, pendingID models.LeagueID, name, digest, wallet string) {
	id := pendingID
	w := wallet
	fs.pendingLeagues[pendingID] = models.PendingLeague{ID: pendingID, Name: name}
	fs.vouchers[digest] = models.Voucher{
		Digest:        digest,
		Signature:     "sig-" + digest,
		LeagueID:      &id,
		WalletAddress: &w,
		Selector:      testCreateSelector,
	}
}

// TestHandleLeagueCreated_VoucherCorrelationID_ExactMatch — the point of the
// whole change. A current-topic event names its pending league outright, so
// recovery is a primary-key lookup with no calldata parse and no RPC client:
// gwClient is nil here, which would panic the moment the heuristic path ran.
//
// Two pending leagues exist for the SAME creator wallet, which is precisely the
// shape the "latest unconsumed voucher for this wallet" heuristic gets wrong —
// and the events arrive in reverse order to make a recency-based guess land on
// the wrong row.
func TestHandleLeagueCreated_VoucherCorrelationID_ExactMatch(t *testing.T) {
	fs := newFakeStore()

	pendingA := models.LeagueID(uuid.New())
	pendingB := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pendingA, "A", "digA", defaultTestCreator)
	seedPendingWithVoucher(fs, pendingB, "B", "digB", defaultTestCreator)

	contractA := uint64(300)
	contractB := uint64(301)

	// Reverse arrival: B's event first, then A's.
	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(contractB, pendingB)); err != nil {
		t.Fatalf("correlation-id recovery (B): %v", err)
	}
	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(contractA, pendingA)); err != nil {
		t.Fatalf("correlation-id recovery (A): %v", err)
	}

	if len(fs.leagues) != 2 {
		t.Fatalf("expected 2 promoted leagues, got %d", len(fs.leagues))
	}
	if got := fs.leagues[pendingA]; got.ContractLeagueID == nil || *got.ContractLeagueID != contractA {
		t.Errorf("pendingA -> wrong contract id (got %v, want %d)", got.ContractLeagueID, contractA)
	}
	if got := fs.leagues[pendingB]; got.ContractLeagueID == nil || *got.ContractLeagueID != contractB {
		t.Errorf("pendingB -> wrong contract id (got %v, want %d)", got.ContractLeagueID, contractB)
	}
	if len(fs.pendingLeagues) != 0 {
		t.Errorf("expected both pending rows consumed, got %d left", len(fs.pendingLeagues))
	}
	// The digest lookup is league-scoped, so each promotion must consume its OWN
	// voucher — a wallet-scoped lookup would consume whichever was newest.
	for digest, want := range map[string]models.LeagueID{"digA": pendingA, "digB": pendingB} {
		v := fs.vouchers[digest]
		if v.ConsumedAt == nil {
			t.Errorf("voucher %s (league %s) was not consumed", digest, want)
		}
	}
}

// A Merkle league's pending row holds a createLeagueV2 voucher, and the
// recovery path consumes it like a legacy one.
func TestHandleLeagueCreated_VoucherCorrelationID_ConsumesACreateLeagueV2Voucher(t *testing.T) {
	fs := newFakeStore()
	pending := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pending, "V2", "digV2", defaultTestCreator)
	v := fs.vouchers["digV2"]
	v.Selector = "0x" + hex.EncodeToString(gateway.SelectorCreateLeagueV2)
	fs.vouchers["digV2"] = v
	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(302, pending)); err != nil {
		t.Fatal(err)
	}
	if fs.vouchers["digV2"].ConsumedAt == nil {
		t.Fatal("the createLeagueV2 voucher was not consumed")
	}
}

// TestHandleLeagueCreated_LegacyTopic_FallsBackToHeuristic — a legacy-topic
// event carries no correlation id (VoucherLeagueId == nil), so the handler must
// still reach the creator-address fallback rather than treating the absent
// id as zero and skipping the event.
func TestHandleLeagueCreated_LegacyTopic_FallsBackToHeuristic(t *testing.T) {
	fs := newFakeStore()

	pendingA := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pendingA, "A", "digA", defaultTestCreator)

	// gwClient == nil makes the calldata parse fail up front, exactly as it does
	// for a smart-account / relayer-wrapped call whose outer tx is not a direct
	// Gateway.createLeague — which is what hands control to recoverPendingByCreator.
	ev := newLegacyLeagueCreatedEvent(400)
	if ev.VoucherLeagueId != nil {
		t.Fatalf("legacy fixture must not carry a correlation id")
	}
	if err := handleLeagueCreated(context.Background(), fs, nil, ev); err != nil {
		t.Fatalf("legacy-topic recovery: %v", err)
	}

	got, ok := fs.leagues[pendingA]
	if !ok {
		t.Fatalf("legacy-topic event did not promote pending %s", pendingA)
	}
	if got.ContractLeagueID == nil || *got.ContractLeagueID != 400 {
		t.Errorf("legacy-topic promotion -> wrong contract id (got %v, want 400)", got.ContractLeagueID)
	}
	if len(fs.pendingLeagues) != 0 {
		t.Errorf("expected pending row consumed, got %d left", len(fs.pendingLeagues))
	}
}

// TestHandleLeagueCreated_BothTopics_IdempotentOnReplay — invariant 4 of
// apps/api/CLAUDE.md: replays are no-ops. Each event is delivered three times
// (WS, catch-up sweep, post-reconnect replay); after the first promotion the
// GetByContractID short-circuit must swallow the rest, for BOTH topic shapes,
// without a second leagues row and without touching the RPC client.
func TestHandleLeagueCreated_BothTopics_IdempotentOnReplay(t *testing.T) {
	fs := newFakeStore()

	// Distinct creator wallets: the legacy event's only route to its pending row
	// is "latest unconsumed createLeague voucher for THIS wallet", so sharing a
	// wallet would make which row it lands on ambiguous — the very ambiguity
	// that motivated the correlation id.
	const legacyCreator = "0x1111111111111111111111111111111111111111"
	current := models.LeagueID(uuid.New())
	legacy := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, current, "current", "digCurrent", defaultTestCreator)
	seedPendingWithVoucher(fs, legacy, "legacy", "digLegacy", legacyCreator)

	currentEv := newLeagueCreatedEvent(500, current)
	legacyEv := newLegacyLeagueCreatedEvent(501)
	legacyEv.Creator = common.HexToAddress(legacyCreator)

	for i := 0; i < 3; i++ {
		if err := handleLeagueCreated(context.Background(), fs, nil, currentEv); err != nil {
			t.Fatalf("current-topic delivery %d: %v", i+1, err)
		}
	}
	for i := 0; i < 3; i++ {
		if err := handleLeagueCreated(context.Background(), fs, nil, legacyEv); err != nil {
			t.Fatalf("legacy-topic delivery %d: %v", i+1, err)
		}
	}

	if len(fs.leagues) != 2 {
		t.Fatalf("replay created extra rows: expected 2 leagues, got %d", len(fs.leagues))
	}
	perContract := map[uint64]int{}
	for _, l := range fs.leagues {
		if l.ContractLeagueID != nil {
			perContract[*l.ContractLeagueID]++
		}
	}
	if perContract[500] != 1 || perContract[501] != 1 {
		t.Errorf("contract-id ownership broken across replays: %v", perContract)
	}
}

// TestHandleLeagueCreated_VoucherCorrelationID_NoPendingRow — the correlation id
// names a pending league that does not exist (TTL-reaped before the tx mined, or
// already promoted under a different contract id).
//
// This must NOT fall back to guessing: guessing is how contract ids get
// corrupted. A decoy pending league sits in the store under the SAME creator
// wallet, so a fallback to the creator heuristic would promote it under contract
// id 600 — asserting the store is untouched is what proves no fallback ran.
//
// And it must NOT return an error — the WS loop reconnects on error and would
// re-deliver this same event forever. Log loudly, return nil.
func TestHandleLeagueCreated_VoucherCorrelationID_NoPendingRow(t *testing.T) {
	fs := newFakeStore()

	decoy := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, decoy, "decoy", "digDecoy", defaultTestCreator)

	orphan := models.LeagueID(uuid.New())
	ev := newLeagueCreatedEvent(600, orphan)

	if err := handleLeagueCreated(context.Background(), fs, nil, ev); err != nil {
		t.Fatalf("unresolvable correlation id must degrade to nil (livelock guard), got %v", err)
	}
	if len(fs.leagues) != 0 {
		t.Errorf("orphaned event must not write a leagues row, got %d", len(fs.leagues))
	}
	if _, still := fs.pendingLeagues[decoy]; !still {
		t.Errorf("orphaned event promoted the decoy pending league — it fell back to the heuristic")
	}
	if len(fs.notifies) != 0 {
		t.Errorf("orphaned event must not fire league_confirmed, got %v", fs.notifies)
	}
}

// TestPendingIDFromVoucherLeagueID round-trips the UUID→uint256 encoding the
// voucher signer applies, including the leading-zero UUID that would break a
// naive big.Int.Bytes() inverse (Bytes() drops leading zeros; FillBytes does
// not), and rejects values too wide to be a UUID.
func TestPendingIDFromVoucherLeagueID(t *testing.T) {
	t.Run("round-trips a random UUID", func(t *testing.T) {
		want := models.LeagueID(uuid.New())
		got, ok := pendingIDFromVoucherLeagueID(new(big.Int).SetBytes(want[:]))
		if !ok || got != want {
			t.Fatalf("round-trip failed: got %s ok=%v, want %s", got, ok, want)
		}
	})

	t.Run("round-trips a UUID with leading zero bytes", func(t *testing.T) {
		want := models.LeagueID{0x00, 0x00, 0x00, 0x01, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13}
		got, ok := pendingIDFromVoucherLeagueID(new(big.Int).SetBytes(want[:]))
		if !ok || got != want {
			t.Fatalf("leading-zero round-trip failed: got %s ok=%v, want %s", got, ok, want)
		}
	})

	t.Run("rejects values wider than a UUID", func(t *testing.T) {
		// 2^128 — one bit too wide. FillBytes would panic rather than truncate.
		tooWide := new(big.Int).Lsh(big.NewInt(1), 128)
		if _, ok := pendingIDFromVoucherLeagueID(tooWide); ok {
			t.Fatalf("expected rejection for a 129-bit voucherLeagueId")
		}
	})

	t.Run("rejects nil", func(t *testing.T) {
		if _, ok := pendingIDFromVoucherLeagueID(nil); ok {
			t.Fatalf("expected rejection for a nil voucherLeagueId")
		}
	})
}

// A league confirmed from a LeagueCreated event records the Base deployment this
// scheduler registered at boot, with the contract ID as its native reference.
func TestConfirmedLeagueRecordsTheRegisteredDeployment(t *testing.T) {
	deployment := "lfd1_" + hex.EncodeToString(make([]byte, 31)) + "07"
	baseDeploymentID = &deployment
	t.Cleanup(func() { baseDeploymentID = nil })
	fs := newFakeStore()
	pending := models.LeagueID(uuid.New())
	fs.pendingLeagues[pending] = models.PendingLeague{ID: pending, Name: "deployment"}
	fs.vouchers["dig"] = models.Voucher{Digest: "dig", LeagueID: &pending, Signature: "sig"}
	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(300, pending)); err != nil {
		t.Fatal(err)
	}
	league := fs.leagues[pending]
	if league.DeploymentID != deployment ||
		common.BytesToHash(league.NativeLeagueReference) != common.BigToHash(big.NewInt(300)) {
		t.Fatalf("confirmed league identity = %v %x", league.DeploymentID, league.NativeLeagueReference)
	}
}
