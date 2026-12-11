package main

// Tests for handleClaimed (claimed.go): the block-height filter on the sum
// gate, and the retired-proxy settlement path.

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
)

// --- handleClaimed tests for the block-height filter ------------------------
//
// All four tests cover the same shape: seed fakeStore.rewards with rows
// (with explicit BlockNumber values), fire a Claimed event at a known block
// height, and assert the handler's outcome.
//
// The Claimed event is constructed via newClaimedEvent which sets Raw.BlockNumber
// so the handler's maxBlock filter actually runs.

func newClaimedEvent(wallet common.Address, amount uint64, block uint64) *gateway.GatewayClaimed {
	return &gateway.GatewayClaimed{
		Player: wallet,
		Amount: new(big.Int).SetUint64(amount),
		Raw: types.Log{
			BlockNumber: block,
			TxHash:      common.HexToHash("0xc1a1eeeec1a1eeeec1a1eeeec1a1eeeec1a1eeeec1a1eeeec1a1eeeec1a1eeee"),
		},
	}
}

func seedReward(fs *fakeStore, wallet common.Address, amount uint64, block uint64, claimed bool) {
	b := block
	fs.rewards = append(fs.rewards, models.LeagueReward{
		LeagueID:      models.LeagueID(uuid.New()),
		UserID:        "did:privy:test",
		WalletAddress: wallet.Hex(),
		AmountBps:     10000,
		AmountUSDT:    new(big.Int).SetUint64(amount).String(),
		Claimed:       claimed,
		BlockNumber:   &b,
	})
}

// TestHandleClaimed_DbSumLessThanEvent — orphaned PrizeDistributed, missing rows.
// DB has only some of what the wallet actually claimed on-chain → sum < event.
// Handler must return errClaimedAmountMismatch so the catch-up defers and a
// later replay (after manual reconciliation or an in-flight PrizeDistributed)
// can succeed.
func TestHandleClaimed_DbSumLessThanEvent(t *testing.T) {
	fs := newFakeStore()
	wallet := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")

	// DB has 50M for the wallet across two pre-claim rewards; the on-chain
	// Claimed event is for 100M. Missing 50M = orphaned PrizeDistributed.
	seedReward(fs, wallet, 30_000_000, 1000, false)
	seedReward(fs, wallet, 20_000_000, 1100, false)

	ev := newClaimedEvent(wallet, 100_000_000, 1500)
	err := handleClaimed(context.Background(), fs, ev)
	if !errors.Is(err, errClaimedAmountMismatch) {
		t.Fatalf("expected errClaimedAmountMismatch, got %v", err)
	}

	// Neither row should have been flipped — the gate aborted before MarkClaimed.
	for i, row := range fs.rewards {
		if row.Claimed {
			t.Errorf("row %d unexpectedly marked claimed", i)
		}
	}
}

// TestHandleClaimed_DbSumGreaterThanEvent_FilteredByBlock — the canonical
// case. The wallet has pre-claim rewards summing exactly to the
// event amount, plus post-claim rewards (from PrizeDistributed events after
// the Claimed event's block, written by the live WS subscription while
// catch-up was behind). Without the block filter the gate would see
// db_sum > event and wedge; WITH the filter the post-claim rows are excluded
// and the sum matches.
func TestHandleClaimed_DbSumGreaterThanEvent_FilteredByBlock(t *testing.T) {
	fs := newFakeStore()
	wallet := common.HexToAddress("0x5c2f2Cc00da19C69D6877df89954C1F554565147")

	// Pre-claim rewards (blocks 1000, 1100) — total 36,160,800
	seedReward(fs, wallet, 22_800_000, 1000, false)
	seedReward(fs, wallet, 950_000, 1050, false)
	seedReward(fs, wallet, 12_410_800, 1100, false)
	// Post-claim rewards (blocks 2000, 2100) — written by live subscription
	// AFTER the Claimed event. Filter MUST exclude these from db_sum.
	seedReward(fs, wallet, 9_500_000, 2000, false)
	seedReward(fs, wallet, 12_122_000, 2100, false)

	// Claimed event at block 1500 — between the two reward eras.
	ev := newClaimedEvent(wallet, 36_160_800, 1500)
	if err := handleClaimed(context.Background(), fs, ev); err != nil {
		t.Fatalf("expected nil (clean match after block filter), got %v", err)
	}

	// Pre-claim rows flipped, post-claim rows untouched.
	for i, row := range fs.rewards {
		preClaim := row.BlockNumber != nil && *row.BlockNumber <= 1500
		if preClaim && !row.Claimed {
			t.Errorf("row %d (block %d): pre-claim row should be claimed", i, *row.BlockNumber)
		}
		if !preClaim && row.Claimed {
			t.Errorf("row %d (block %d): post-claim row should NOT be claimed", i, *row.BlockNumber)
		}
	}
}

// TestHandleClaimed_AllPreClaimAlreadyClaimed_IdempotentReplay — the catch-up
// re-delivers a Claimed event that the live subscription already settled.
// Every pre-claim row is claimed=true; the filter sees sum=0 but ExistsByWallet
// returns true, so the handler treats it as a replay and returns nil.
func TestHandleClaimed_AllPreClaimAlreadyClaimed_IdempotentReplay(t *testing.T) {
	fs := newFakeStore()
	wallet := common.HexToAddress("0x4317ce7F342Fb186B56A6fa0582748C732C3Dc54")

	// All pre-claim rows already flipped by an earlier live-subscription pass.
	seedReward(fs, wallet, 14_740_200, 1000, true)
	seedReward(fs, wallet, 13_759_800, 1100, true)
	// Post-claim row exists but the filter excludes it (block > Claimed block).
	seedReward(fs, wallet, 13_759_800, 2000, false)

	ev := newClaimedEvent(wallet, 28_500_000, 1500)
	if err := handleClaimed(context.Background(), fs, ev); err != nil {
		t.Fatalf("expected nil (idempotent replay), got %v", err)
	}

	// The post-claim row must remain unclaimed — replay must not touch it.
	postClaim := fs.rewards[2]
	if postClaim.Claimed {
		t.Errorf("post-claim row was incorrectly marked claimed during replay")
	}
}

// TestHandleClaimed_CleanMatch — basic happy path: no temporal gap, sum
// exactly equals event amount, no post-claim rows. Confirms the filter
// doesn't break the simple case.
func TestHandleClaimed_CleanMatch(t *testing.T) {
	fs := newFakeStore()
	wallet := common.HexToAddress("0x01EefD2C7937E8e5DD1298B7B6e055eC8a300c62")

	seedReward(fs, wallet, 28_500_000, 1000, false)

	ev := newClaimedEvent(wallet, 28_500_000, 1500)
	if err := handleClaimed(context.Background(), fs, ev); err != nil {
		t.Fatalf("expected nil (clean match), got %v", err)
	}
	if !fs.rewards[0].Claimed {
		t.Errorf("clean-match row should have been marked claimed")
	}
	if fs.rewards[0].ClaimedTxHash == nil || *fs.rewards[0].ClaimedTxHash != ev.Raw.TxHash.Hex() {
		t.Errorf("clean-match row claimed_tx_hash not set correctly")
	}
}

// TestHandleClaimed_LegacyNullBlock_AlwaysIncluded — older rows have
// block_number = NULL and must always be counted (the filter treats them as
// "always include"). Without this the catch-up would wedge the moment it
// processed a Claimed event whose wallet has any such row.
func TestHandleClaimed_LegacyNullBlock_AlwaysIncluded(t *testing.T) {
	fs := newFakeStore()
	wallet := common.HexToAddress("0xFEED1234567890ABCDEFfeed1234567890ABCDEF")

	// Row with NULL block_number — append directly to bypass seedReward
	// (which always sets BlockNumber).
	fs.rewards = append(fs.rewards, models.LeagueReward{
		LeagueID:      models.LeagueID(uuid.New()),
		UserID:        "did:privy:legacy",
		WalletAddress: wallet.Hex(),
		AmountBps:     10000,
		AmountUSDT:    "5000000",
		Claimed:       false,
		BlockNumber:   nil,
	})

	ev := newClaimedEvent(wallet, 5_000_000, 1500)
	if err := handleClaimed(context.Background(), fs, ev); err != nil {
		t.Fatalf("expected nil (legacy NULL row should be included), got %v", err)
	}
	if !fs.rewards[0].Claimed {
		t.Errorf("legacy NULL-block row should have been marked claimed")
	}
}

// --- retired proxy ----------------------------------------------------------

// TestHandleClaimed_RetiredProxyEmitter_StillSettles: a Claimed emitted by a
// RETIRED proxy (delivered only via the widened eth_getLogs filter — the WS
// subscription can never see it) must settle the pre-swap league_rewards rows
// exactly like a current-proxy claim. Otherwise these rows keep their DB debt
// forever and re-alarm on every reconcile tick.
func TestHandleClaimed_RetiredProxyEmitter_StillSettles(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	fs := newFakeStore()
	wallet := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	const amount = uint64(65_196_600)
	const claimBlock = uint64(44778183)
	realTx := common.HexToHash("0x2393d69ffdd74eea8be2c77de98c38f20f3bb0246ee3126544e1487a79c84387")

	// The pre-swap debt row, stamped with the RETIRED proxy.
	retired := strings.ToLower(testRetiredProxy.Hex())
	block := claimBlock - 100
	fs.rewards = append(fs.rewards, models.LeagueReward{
		LeagueID:       models.LeagueID(uuid.New()),
		UserID:         "did:privy:stranded",
		WalletAddress:  wallet.Hex(),
		AmountBps:      10000,
		AmountUSDT:     "65196600",
		Claimed:        false,
		BlockNumber:    &block,
		GatewayAddress: &retired,
	})

	ev := &gateway.GatewayClaimed{
		Player: wallet,
		Amount: new(big.Int).SetUint64(amount),
		Raw: types.Log{
			Address:     testRetiredProxy, // emitted by the OLD proxy
			BlockNumber: claimBlock,
			TxHash:      realTx,
		},
	}
	if err := handleClaimed(context.Background(), fs, ev); err != nil {
		t.Fatalf("retired-proxy Claimed should settle normally, got %v", err)
	}
	row := fs.rewards[0]
	if !row.Claimed {
		t.Fatalf("stranded row was NOT settled by the retired-proxy Claimed")
	}
	if row.ClaimedTxHash == nil || *row.ClaimedTxHash != realTx.Hex() {
		t.Errorf("claimed_tx_hash = %v, want %s", row.ClaimedTxHash, realTx.Hex())
	}
	if row.ClaimedAt == nil {
		t.Errorf("claimed_at was not set")
	}
}
