package main

// Tests for the referral mirror handlers (referralmirror.go): the int64
// mirror-capacity guards and the processOnce replay dedup.

import (
	"context"
	"fmt"
	"math"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/getsentry/sentry-go"
	"github.com/google/uuid"
)

// --- Referral int64 mirror-capacity guard tests ------------------------------
//
// The referral mirror columns are int64-sized (bounded-by-design). The
// scheduler's referral handlers skip LOUDLY — never clamp — any on-chain
// amount that exceeds int64, and do so BEFORE processOnce so the exactly-once
// inbox marker is not consumed and the event stays repairable. These tests pin
// that: the int64 boundary still mirrors, over-boundary amounts mirror nothing
// and leave no marker, and a legitimate replay is still deduped by the marker.

// newReferralAccruedEvent builds a GatewayReferralAccrued with a controllable
// amount, wallets, and log coordinates so the guard/idempotency tests can drive
// the handler deterministically.
func newReferralAccruedEvent(contractID uint64, referrer, referee common.Address, amount *big.Int, txHash common.Hash, logIndex uint) *gateway.GatewayReferralAccrued {
	return &gateway.GatewayReferralAccrued{
		LeagueId: new(big.Int).SetUint64(contractID),
		Referrer: referrer,
		Referee:  referee,
		Amount:   amount,
		Raw: types.Log{
			BlockNumber: 1,
			TxHash:      txHash,
			Index:       logIndex,
		},
	}
}

// newReferralClaimedEvent mirrors newReferralAccruedEvent for the claimed handler.
func newReferralClaimedEvent(referrer common.Address, amount *big.Int, txHash common.Hash, logIndex uint) *gateway.GatewayReferralClaimed {
	return &gateway.GatewayReferralClaimed{
		Referrer: referrer,
		Amount:   amount,
		Raw: types.Log{
			BlockNumber: 1,
			TxHash:      txHash,
			Index:       logIndex,
		},
	}
}

// seedReferralParticipants wires the league participation and immutable
// referral relationship the accrued handler resolves before mirroring.
func seedReferralParticipants(fs *fakeStore, contractID uint64, referrer, referee common.Address) (referrerID, refereeID models.UserID) {
	leagueID := models.LeagueID(uuid.New())
	cid := contractID
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "ref-league", ContractLeagueID: &cid}
	referrerID = models.UserID("did:privy:referrer")
	refereeID = models.UserID("did:privy:referee")
	referrerUser := models.User{PrivyUserID: referrerID}
	refereeUser := models.User{PrivyUserID: refereeID, ReferrerUserID: &referrerID}
	fs.usersByWallet[lower(referrer.Hex())] = referrerUser
	fs.usersByWallet[lower(referee.Hex())] = refereeUser
	fs.usersByID[referrerID] = referrerUser
	fs.usersByID[refereeID] = refereeUser
	fs.participants[leagueID] = append(fs.participants[leagueID], models.LeagueParticipant{
		LeagueID:      leagueID,
		UserID:        refereeID,
		WalletAddress: lower(referee.Hex()),
	})
	return referrerID, refereeID
}

// markerSet reports whether the inbox marker for (txHash, logIndex) was consumed,
// using the same "txHash|logIndex" key the fakeContractEventRepo writes.
func markerSet(fs *fakeStore, txHash common.Hash, logIndex uint) bool {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	_, ok := fs.processed[txHash.Hex()+"|"+fmt.Sprintf("%d", logIndex)]
	return ok
}

func seededLeagueID(fs *fakeStore) models.LeagueID {
	for leagueID := range fs.leagues {
		return leagueID
	}
	return models.LeagueID{}
}

func TestHandleReferralAccruedUsesConfirmedParticipantWithStaleProfile(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	_, refereeID := seedReferralParticipants(fs, 500, referrer, referee)
	delete(fs.usersByWallet, lower(referee.Hex()))
	delete(fs.usersByWallet, lower(referrer.Hex()))
	stale := "0x3333333333333333333333333333333333333333"
	user := fs.usersByID[refereeID]
	user.WalletAddress = &stale
	fs.usersByID[refereeID] = user
	ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(30), common.HexToHash("0x2711"), 0)

	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatal(err)
	}
	if len(fs.mirrorAccrued) != 1 || fs.mirrorAccrued[0].RefereeUserID != refereeID {
		t.Fatalf("credits = %+v, want participant user %s", fs.mirrorAccrued, refereeID)
	}
}

func TestHandleReferralAccruedUsesPendingParticipantBeforeConfirmation(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	_, refereeID := seedReferralParticipants(fs, 500, referrer, referee)
	leagueID := seededLeagueID(fs)
	fs.participants[leagueID] = nil
	fs.pendingParticipants[leagueID] = []models.PendingLeagueParticipant{{
		LeagueID:      leagueID,
		UserID:        refereeID,
		WalletAddress: lower(referee.Hex()),
	}}
	ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(30), common.HexToHash("0x2712"), 0)

	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatal(err)
	}
	if len(fs.mirrorAccrued) != 1 || fs.mirrorAccrued[0].RefereeUserID != refereeID {
		t.Fatalf("credits = %+v, want pending participant user %s", fs.mirrorAccrued, refereeID)
	}
}

func TestHandleReferralAccruedDoesNotFallBackToProfileWallet(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	seedReferralParticipants(fs, 500, referrer, referee)
	leagueID := seededLeagueID(fs)
	fs.participants[leagueID] = nil
	ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(30), common.HexToHash("0x2713"), 0)

	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatal(err)
	}
	if len(fs.mirrorAccrued) != 0 || markerSet(fs, ev.Raw.TxHash, 0) {
		t.Fatalf("unattributed event wrote credit or marker: %+v", fs.mirrorAccrued)
	}
}

func TestHandleReferralAccruedRejectsAmbiguousParticipantWallet(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	seedReferralParticipants(fs, 500, referrer, referee)
	leagueID := seededLeagueID(fs)
	fs.participants[leagueID] = append(fs.participants[leagueID], models.LeagueParticipant{
		LeagueID:      leagueID,
		UserID:        "did:privy:other",
		WalletAddress: lower(referee.Hex()),
	})
	ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(30), common.HexToHash("0x2714"), 0)

	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatal(err)
	}
	if len(fs.mirrorAccrued) != 0 || markerSet(fs, ev.Raw.TxHash, 0) {
		t.Fatalf("ambiguous event wrote credit or marker: %+v", fs.mirrorAccrued)
	}
}

// TestHandleReferralAccrued_Int64BoundaryMirrored — the maximum representable
// amount (2^63-1 == math.MaxInt64) is exactly at capacity: it MUST still mirror,
// carry the exact chain amount, and consume the inbox marker.
func TestHandleReferralAccrued_Int64BoundaryMirrored(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	contractID := uint64(500)
	referrerID, refereeID := seedReferralParticipants(fs, contractID, referrer, referee)

	amount, ok := new(big.Int).SetString("9223372036854775807", 10) // 2^63-1
	if !ok {
		t.Fatal("bad boundary literal")
	}
	tx := common.HexToHash("0xa11a")
	ev := newReferralAccruedEvent(contractID, referrer, referee, amount, tx, 0)

	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatalf("boundary amount: expected nil error, got %v", err)
	}
	if len(fs.mirrorAccrued) != 1 {
		t.Fatalf("boundary amount: expected exactly 1 mirror call, got %d", len(fs.mirrorAccrued))
	}
	got := fs.mirrorAccrued[0]
	if got.AmountUSDT != math.MaxInt64 {
		t.Errorf("boundary amount: mirrored AmountUSDT = %d, want %d", got.AmountUSDT, int64(math.MaxInt64))
	}
	if got.ReferrerUserID != referrerID || got.RefereeUserID != refereeID {
		t.Errorf("boundary amount: wrong ids — referrer=%s referee=%s", got.ReferrerUserID, got.RefereeUserID)
	}
	if !markerSet(fs, tx, 0) {
		t.Errorf("boundary amount: inbox marker MUST be consumed on a successful mirror")
	}
}

// TestHandleReferralAccrued_OverflowSkipsWithoutMarker — amounts just past the
// int64 ceiling (2^63) and far past it (10^24) must NOT mirror, must return nil
// (never propagate — that would livelock the subscription), and must leave the
// inbox marker UNCONSUMED so a future decimal-string migration can re-mirror.
func TestHandleReferralAccrued_OverflowSkipsWithoutMarker(t *testing.T) {
	cases := []struct{ name, amount string }{
		{"2^63", "9223372036854775808"},
		{"10^24", "1000000000000000000000000"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fs := newFakeStore()
			referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
			referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
			contractID := uint64(500)
			// Full resolution seeded on purpose: the ONLY reason this event skips
			// is the overflow guard, not an unresolved wallet/league.
			seedReferralParticipants(fs, contractID, referrer, referee)

			amount, ok := new(big.Int).SetString(tc.amount, 10)
			if !ok {
				t.Fatalf("bad amount literal %q", tc.amount)
			}
			tx := common.HexToHash("0xb0b0")
			ev := newReferralAccruedEvent(contractID, referrer, referee, amount, tx, 0)

			if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
				t.Fatalf("overflow amount %s: expected nil error, got %v", tc.amount, err)
			}
			if len(fs.mirrorAccrued) != 0 {
				t.Errorf("overflow amount %s: expected no mirror call, got %d", tc.amount, len(fs.mirrorAccrued))
			}
			if markerSet(fs, tx, 0) {
				t.Errorf("overflow amount %s: inbox marker must NOT be consumed (event stays repairable)", tc.amount)
			}
		})
	}
}

// TestHandleReferralClaimed_OverflowSkips — the claimed handler's guard mirrors
// the accrued one: over-int64 amounts make no mirror call, return nil, and leave
// no marker. The referrer is seeded so the ONLY thing preventing the mirror is
// the guard.
func TestHandleReferralClaimed_OverflowSkips(t *testing.T) {
	cases := []struct{ name, amount string }{
		{"2^63", "9223372036854775808"},
		{"10^24", "1000000000000000000000000"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fs := newFakeStore()
			referrer := common.HexToAddress("0x3333333333333333333333333333333333333333")
			fs.usersByWallet[lower(referrer.Hex())] = models.User{PrivyUserID: "did:privy:claimref"}

			amount, ok := new(big.Int).SetString(tc.amount, 10)
			if !ok {
				t.Fatalf("bad amount literal %q", tc.amount)
			}
			tx := common.HexToHash("0xc0c0")
			ev := newReferralClaimedEvent(referrer, amount, tx, 0)

			if err := handleReferralClaimed(context.Background(), fs, ev); err != nil {
				t.Fatalf("overflow amount %s: expected nil error, got %v", tc.amount, err)
			}
			if len(fs.mirrorClaimed) != 0 {
				t.Errorf("overflow amount %s: expected no mirror call, got %d", tc.amount, len(fs.mirrorClaimed))
			}
			if markerSet(fs, tx, 0) {
				t.Errorf("overflow amount %s: inbox marker must NOT be consumed", tc.amount)
			}
		})
	}
}

// TestHandleReferralAccrued_ReplayStillIdempotent — the guard sits BEFORE
// processOnce, so a legitimate (in-range) amount delivered twice must still mirror
// exactly once, deduped by the inbox marker. Guards against a regression that
// re-runs the money write on replay.
func TestHandleReferralAccrued_ReplayStillIdempotent(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	contractID := uint64(500)
	seedReferralParticipants(fs, contractID, referrer, referee)

	amount, ok := new(big.Int).SetString("9223372036854775807", 10) // 2^63-1, in range
	if !ok {
		t.Fatal("bad boundary literal")
	}
	tx := common.HexToHash("0xd00d")
	ev := newReferralAccruedEvent(contractID, referrer, referee, amount, tx, 0)

	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatalf("first delivery: expected nil error, got %v", err)
	}
	if err := handleReferralAccrued(context.Background(), fs, ev); err != nil {
		t.Fatalf("replay delivery: expected nil error, got %v", err)
	}
	if len(fs.mirrorAccrued) != 1 {
		t.Fatalf("replay: expected exactly 1 mirror call across two deliveries, got %d", len(fs.mirrorAccrued))
	}
	if !markerSet(fs, tx, 0) {
		t.Errorf("replay: marker should be consumed after the first delivery")
	}
}

func TestReferralGrossFeeSurvivesReplayWithoutDoubleCredit(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111")
	referee := common.HexToAddress("0x2222")
	seedReferralParticipants(fs, 500, referrer, referee)
	ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(30), common.HexToHash("0xa11a"), 0)
	for i := 0; i < 2; i++ {
		if err := handleReferralAccrued(context.Background(), fs, ev, big.NewInt(100)); err != nil {
			t.Fatal(err)
		}
	}
	if len(fs.mirrorAccrued) != 1 || fs.mirrorAccrued[0].GrossFee == nil || *fs.mirrorAccrued[0].GrossFee != 100 {
		t.Fatalf("credits: %+v", fs.mirrorAccrued)
	}
}

func TestReferralGrossFeeConflictDoesNotStopEventProcessing(t *testing.T) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111")
	referee := common.HexToAddress("0x2222")
	seedReferralParticipants(fs, 500, referrer, referee)
	ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(30), common.HexToHash("0xa11a"), 0)
	if err := handleReferralAccrued(context.Background(), fs, ev, big.NewInt(100)); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := handleReferralAccrued(context.Background(), fs, ev, big.NewInt(101)); err != nil {
			t.Fatalf("conflict stopped event processing: %v", err)
		}
	}
	if len(fs.mirrorAccrued) != 1 || *fs.mirrorAccrued[0].GrossFee != 100 {
		t.Fatalf("stored credit changed: %+v", fs.mirrorAccrued)
	}
	if !markerSet(fs, ev.Raw.TxHash, 0) {
		t.Fatal("processed marker lost")
	}
	seedReferralParticipants(fs, 501, referrer, referee)
	next := newReferralAccruedEvent(501, referrer, referee, big.NewInt(30), common.HexToHash("0xb11b"), 0)
	if err := handleReferralAccrued(context.Background(), fs, next, big.NewInt(100)); err != nil {
		t.Fatal(err)
	}
	if len(fs.mirrorAccrued) != 2 {
		t.Fatal("next event was not mirrored")
	}
}

// A Base Merkle credit records the voucher's split, recovered from the chain
// amounts, so it reads like a Solana credit. A legacy credit keeps 0.
func TestHandleReferralAccruedRecordsTheSplitOfAMerkleLeague(t *testing.T) {
	merkle, legacy := models.SettlementModeMerkle, models.SettlementModeLegacy
	for _, tc := range []struct {
		mode *uint8
		want int
	}{{&merkle, 1500}, {&legacy, 0}, {nil, 0}} {
		fs := newFakeStore()
		referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
		referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
		seedReferralParticipants(fs, 500, referrer, referee)
		leagueID := seededLeagueID(fs)
		league := fs.leagues[leagueID]
		league.SettlementMode = tc.mode
		fs.leagues[leagueID] = league
		// A 5 USDC entry: 250000 fee, of which a 15% share is 37500.
		ev := newReferralAccruedEvent(500, referrer, referee, big.NewInt(37_500), common.HexToHash("0x2799"), 0)

		if err := handleReferralAccrued(context.Background(), fs, ev, big.NewInt(250_000)); err != nil {
			t.Fatal(err)
		}
		if len(fs.mirrorAccrued) != 1 || fs.mirrorAccrued[0].SplitBps != tc.want ||
			fs.mirrorAccrued[0].GrossFee == nil || *fs.mirrorAccrued[0].GrossFee != 250_000 {
			t.Fatalf("mode %v: credits = %+v, want split %d and gross fee 250000", tc.mode, fs.mirrorAccrued, tc.want)
		}
	}
}

// Each share the Gateway can credit maps back to the share that produced it.
func TestReferralSplitOfRecoversEveryShare(t *testing.T) {
	for _, fee := range []int64{10_000, 250_000, 12_345_678} {
		for bps := int64(1); bps <= 5_000; bps++ {
			amount := fee * bps / 10_000
			if amount == 0 {
				continue
			}
			if got := referralSplitOf(amount, fee); got != int(bps) {
				t.Fatalf("fee %d share %d: recovered %d", fee, bps, got)
			}
		}
	}
	if referralSplitOf(0, 250_000) != 0 || referralSplitOf(1, 0) != 0 || referralSplitOf(3, 2) != 0 {
		t.Fatal("an impossible credit must record no split")
	}
}

// TestHandleReferralClaimed_ResolvesBothWallets: a claim from the League.fun
// wallet and a claim from an older wallet both reach the right user.
func TestHandleReferralClaimed_ResolvesBothWallets(t *testing.T) {
	fs := newFakeStore()
	league := common.HexToAddress("0x4444444444444444444444444444444444444444")
	old := common.HexToAddress("0x5555555555555555555555555555555555555555")
	leagueLower := lower(league.Hex())
	fs.usersByID["did:privy:new"] = models.User{PrivyUserID: "did:privy:new", LeagueWalletAddress: &leagueLower}
	fs.usersByWallet[lower(old.Hex())] = models.User{PrivyUserID: "did:privy:old"}

	for i, tc := range []struct {
		sender common.Address
		want   models.UserID
	}{{league, "did:privy:new"}, {old, "did:privy:old"}} {
		ev := newReferralClaimedEvent(tc.sender, big.NewInt(1500), common.BigToHash(big.NewInt(int64(0xe0+i))), 0)
		if err := handleReferralClaimed(context.Background(), fs, ev); err != nil {
			t.Fatalf("claim from %s: %v", tc.sender.Hex(), err)
		}
		if len(fs.mirrorClaimed) != i+1 {
			t.Fatalf("claim from %s: mirror calls = %d, want %d", tc.sender.Hex(), len(fs.mirrorClaimed), i+1)
		}
		if got := fs.mirrorClaimed[i].ReferrerUserID; got != tc.want {
			t.Errorf("claim from %s credited %s, want %s", tc.sender.Hex(), got, tc.want)
		}
	}
}

// A skipped referral event is permanent, so it must reach error tracking and
// not only the log: the mainnet referral drift (docs/DECISIONS.md, 2026-11-17)
// began as skip lines nobody read. A replay of a recorded event is not a skip and reports nothing.
func TestSkippedReferralEventReportsAnError(t *testing.T) {
	tr := &recordingTransport{}
	teardown, err := errtrack.EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)

	fs := newFakeStore()
	referrer := common.HexToAddress("0x6666666666666666666666666666666666666666")
	referee := common.HexToAddress("0x7777777777777777777777777777777777777777")
	stranger := common.HexToAddress("0x8888888888888888888888888888888888888888")
	seedReferralParticipants(fs, 7, referrer, referee)
	ctx := context.Background()

	recorded := newReferralAccruedEvent(7, referrer, referee, big.NewInt(125_000), common.BigToHash(big.NewInt(0xf1)), 0)
	for range 2 {
		if err := handleReferralAccrued(ctx, fs, recorded); err != nil {
			t.Fatal(err)
		}
	}
	errtrack.Flush(2 * time.Second)
	if got := tr.captured(); len(got) != 0 {
		t.Fatalf("a recorded event and its replay reported %d event(s), want none", len(got))
	}

	if err := handleReferralAccrued(ctx, fs, newReferralAccruedEvent(7, referrer, stranger, big.NewInt(125_000), common.BigToHash(big.NewInt(0xf2)), 0)); err != nil {
		t.Fatal(err)
	}
	if err := handleReferralClaimed(ctx, fs, newReferralClaimedEvent(stranger, big.NewInt(125_000), common.BigToHash(big.NewInt(0xf3)), 0)); err != nil {
		t.Fatal(err)
	}
	errtrack.Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 2 {
		t.Fatalf("two skipped events reported %d event(s), want 2", len(events))
	}
	for i, want := range []string{"ReferralAccrued: referee wallet", "ReferralClaimed: referrer wallet"} {
		event := events[i]
		if event.Level != sentry.LevelError {
			t.Errorf("event %d level = %q, want error", i, event.Level)
		}
		if len(event.Exception) == 0 || !strings.Contains(event.Exception[0].Value, want) {
			t.Errorf("event %d = %+v, want an error that starts %q", i, event.Exception, want)
		}
	}
	if len(fs.mirrorAccrued) != 1 || len(fs.mirrorClaimed) != 0 {
		t.Errorf("mirror calls = %d accrued, %d claimed; the skipped events must write nothing", len(fs.mirrorAccrued), len(fs.mirrorClaimed))
	}
}

// A Solana join that paid a referral share for a referee with no referrer on
// record is a skipped money event too.
func TestSolanaReferralShareWithNoReferrerReportsAnError(t *testing.T) {
	tr := &recordingTransport{}
	teardown, err := errtrack.EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)

	fs := newFakeStore()
	referee := models.UserID("did:privy:no-referrer")
	fs.usersByID[referee] = models.User{PrivyUserID: referee}
	chain := &solanaChain{store: fs}
	league := models.League{ID: models.LeagueID(uuid.New())}

	credit, err := chain.referralCredit(context.Background(), league, referee, solanaprogram.Event{ReferralAmount: 100, ProtocolFee: 200})
	if err != nil || credit != nil {
		t.Fatalf("credit = %+v, err = %v; want no credit and no error", credit, err)
	}
	if credit, err := chain.referralCredit(context.Background(), league, referee, solanaprogram.Event{ProtocolFee: 200}); err != nil || credit != nil {
		t.Fatalf("a join with no referral share gave credit = %+v, err = %v", credit, err)
	}
	errtrack.Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 1 {
		t.Fatalf("reported %d event(s), want one for the join that paid a share", len(events))
	}
	if events[0].Level != sentry.LevelError || len(events[0].Exception) == 0 || !strings.Contains(events[0].Exception[0].Value, "has no referrer") {
		t.Errorf("event = level %q %+v, want an error that names the missing referrer", events[0].Level, events[0].Exception)
	}
}
