package main

import (
	"context"
	"math/big"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/ethereum/go-ethereum/common"
)

func referralRepairFixture() (*fakeStore, *gateway.GatewayReferralAccrued) {
	fs := newFakeStore()
	referrer := common.HexToAddress("0x1111111111111111111111111111111111111111")
	referee := common.HexToAddress("0x2222222222222222222222222222222222222222")
	seedReferralParticipants(fs, 500, referrer, referee)
	ev := newReferralAccruedEvent(
		500,
		referrer,
		referee,
		big.NewInt(30),
		common.HexToHash("0x2710"),
		0,
	)
	return fs, ev
}

func TestReferralRepairAppliesOnlyUnprocessedMissingCredit(t *testing.T) {
	fs, ev := referralRepairFixture()
	result, err := inspectReferralRepairWithFee(context.Background(), fs, ev, big.NewInt(100), false)
	if err != nil || result.Status != "unprocessed_repairable" {
		t.Fatalf("preview = %+v, err = %v", result, err)
	}
	if len(fs.mirrorAccrued) != 0 || markerSet(fs, ev.Raw.TxHash, ev.Raw.Index) {
		t.Fatal("preview changed referral state")
	}

	result, err = inspectReferralRepairWithFee(context.Background(), fs, ev, big.NewInt(100), true)
	if err != nil || result.Status != "repaired" {
		t.Fatalf("apply = %+v, err = %v", result, err)
	}
	if len(fs.mirrorAccrued) != 1 || !markerSet(fs, ev.Raw.TxHash, ev.Raw.Index) {
		t.Fatalf("credits = %+v, marker = %t", fs.mirrorAccrued, markerSet(fs, ev.Raw.TxHash, ev.Raw.Index))
	}
	credit := fs.mirrorAccrued[0]
	if credit.GrossFee == nil || *credit.GrossFee != 100 || credit.AmountUSDT != 30 {
		t.Fatalf("credit = %+v", credit)
	}
}

func TestReferralRepairRecognizesProcessedCorrectReplay(t *testing.T) {
	fs, ev := referralRepairFixture()
	if _, err := inspectReferralRepairWithFee(context.Background(), fs, ev, big.NewInt(100), true); err != nil {
		t.Fatal(err)
	}
	result, err := inspectReferralRepairWithFee(context.Background(), fs, ev, big.NewInt(100), true)
	if err != nil || result.Status != "processed_correct" {
		t.Fatalf("replay = %+v, err = %v", result, err)
	}
	if len(fs.mirrorAccrued) != 1 {
		t.Fatalf("replay wrote %d credits", len(fs.mirrorAccrued))
	}
}

func TestReferralRepairRefusesProcessedMissingCredit(t *testing.T) {
	fs, ev := referralRepairFixture()
	fs.processed[ev.Raw.TxHash.Hex()+"|0"] = struct{}{}

	result, err := inspectReferralRepairWithFee(context.Background(), fs, ev, big.NewInt(100), true)
	if err != nil || result.Status != "processed_wrong" {
		t.Fatalf("result = %+v, err = %v", result, err)
	}
	if len(fs.mirrorAccrued) != 0 {
		t.Fatalf("unsafe repair wrote credits: %+v", fs.mirrorAccrued)
	}
}

func TestReferralRepairRefusesExistingCreditWithoutMarker(t *testing.T) {
	fs, ev := referralRepairFixture()
	fee := int64(100)
	leagueID := seededLeagueID(fs)
	fs.mirrorAccrued = append(fs.mirrorAccrued, models.ReferralCredit{
		LeagueID:       leagueID,
		RefereeUserID:  "did:privy:referee",
		ReferrerUserID: "did:privy:referrer",
		AmountUSDT:     30,
		GrossFee:       &fee,
		SplitBps:       0,
	})

	result, err := inspectReferralRepairWithFee(context.Background(), fs, ev, big.NewInt(100), true)
	if err != nil || result.Status != "unprocessed_existing" {
		t.Fatalf("result = %+v, err = %v", result, err)
	}
	if markerSet(fs, ev.Raw.TxHash, ev.Raw.Index) {
		t.Fatal("unsafe repair consumed the marker")
	}
}
