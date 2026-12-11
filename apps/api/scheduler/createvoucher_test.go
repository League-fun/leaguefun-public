package main

import (
	"context"
	"encoding/hex"
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
)

func TestScheduleTiers_SendsCreateLeagueV2(t *testing.T) {
	publishBaseMerkle(t)
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 4}
	st := newNonceFakeStore()
	mints := nonceTestMints(10)
	mints[0].job.WinnerShareBps, mints[0].job.PayoutAlphaBps = 4000, 7000

	if err := scheduleTiers(context.Background(), st, vs, auth, chain, mints); err != nil {
		t.Fatal(err)
	}
	if len(chain.broadcastV2) != 1 || len(chain.broadcastNonces) != 1 {
		t.Fatalf("V2 creates = %d, creates = %d; want one V2 create", len(chain.broadcastV2), len(chain.broadcastNonces))
	}
	sent := chain.broadcastV2[0]
	if sent.FunctionSelector != [4]byte(gateway.SelectorCreateLeagueV2) || sent.Nonce.Int64() != 4 ||
		sent.SettlementEligibleAt != uint64(mints[0].fire.EnrollmentEnd.Unix()) ||
		sent.Caller != auth.From || len(sent.Signature) != 65 {
		t.Fatalf("createLeagueV2 tuple = %+v", sent)
	}
	v2 := "0x" + hex.EncodeToString(gateway.SelectorCreateLeagueV2)
	if len(st.voucherRepo.created) != 1 || st.voucherRepo.created[0].Selector != v2 {
		t.Fatalf("voucher rows = %+v, want one createLeagueV2 row", st.voucherRepo.created)
	}
}

// The pending row carries the mode it was signed in, so the API routes a join
// by it before the Merkle ingester has seen the league.
func TestScheduleTiers_PendingRowRecordsTheMerkleMode(t *testing.T) {
	publishBaseMerkle(t)
	vs, auth := newNonceTestSigner(t)
	st := newNonceFakeStore()
	mints := nonceTestMints(10)
	mints[0].job.FixedPrizeSplitBps = []int{5000, 3000, 2000}
	if err := scheduleTiers(context.Background(), st, vs, auth, &fakeLeagueChain{startNonce: 4}, mints); err != nil {
		t.Fatal(err)
	}
	rows := st.pendingRepo.created
	if len(rows) != 1 || rows[0].SettlementMode == nil || *rows[0].SettlementMode != models.SettlementModeMerkle {
		t.Fatalf("pending rows = %+v, want the Merkle mode", rows)
	}
	if len(rows[0].FixedPrizeSplitBps) != 3 || rows[0].FixedPrizeSplitBps[0] != 5000 {
		t.Fatalf("pending split = %v, want 5000/3000/2000", rows[0].FixedPrizeSplitBps)
	}
}

func TestScheduleTiers_PendingRowCopiesDiscordGate(t *testing.T) {
	publishBaseMerkle(t)
	vs, auth := newNonceTestSigner(t)
	st := newNonceFakeStore()
	mints := nonceTestMints(10)
	guildID, guildName := "12345678901234567", "League server"
	channelID, inviteURL := "22345678901234567", "https://discord.gg/league"
	mints[0].job.DiscordGuildID, mints[0].job.DiscordGuildName = &guildID, &guildName
	mints[0].job.DiscordRoleIDs, mints[0].job.DiscordRoleNames = []string{"32345678901234567"}, []string{"Member"}
	mints[0].job.DiscordChannelID, mints[0].job.DiscordInviteURL, mints[0].job.Unlisted = &channelID, &inviteURL, true
	if err := scheduleTiers(context.Background(), st, vs, auth, &fakeLeagueChain{startNonce: 4}, mints); err != nil {
		t.Fatal(err)
	}
	row := st.pendingRepo.created[0]
	if row.DiscordGuildID == nil || *row.DiscordGuildID != guildID || row.DiscordGuildName == nil || *row.DiscordGuildName != guildName || !row.Unlisted {
		t.Fatalf("pending gate = %+v", row)
	}
	if len(row.DiscordRoleIDs) != 1 || row.DiscordRoleIDs[0] != "32345678901234567" || len(row.DiscordRoleNames) != 1 || row.DiscordRoleNames[0] != "Member" {
		t.Fatalf("pending roles = %v/%v", row.DiscordRoleIDs, row.DiscordRoleNames)
	}
}

func TestScheduleTiers_PendingRowCopiesMinXP(t *testing.T) {
	publishBaseMerkle(t)
	vs, auth := newNonceTestSigner(t)
	st := newNonceFakeStore()
	mints := nonceTestMints(10)
	mints[0].job.MinXP = 100
	if err := scheduleTiers(context.Background(), st, vs, auth, &fakeLeagueChain{startNonce: 4}, mints); err != nil {
		t.Fatal(err)
	}
	if got := st.pendingRepo.created[0].MinXP; got != 100 {
		t.Fatalf("pending min_xp = %d, want 100", got)
	}
}

func TestScheduleTiers_PendingRowWaveFollowsExclusion(t *testing.T) {
	for _, tc := range []struct {
		name     string
		excluded bool
		wantNil  bool
	}{
		{name: "excluded", excluded: true, wantNil: true},
		{name: "normal", excluded: false, wantNil: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			publishBaseMerkle(t)
			vs, auth := newNonceTestSigner(t)
			st := newNonceFakeStore()
			mints := nonceTestMints(10)
			mints[0].job.ExcludeFromWaves = tc.excluded
			if err := scheduleTiers(context.Background(), st, vs, auth, &fakeLeagueChain{startNonce: 4}, mints); err != nil {
				t.Fatal(err)
			}
			if gotNil := st.pendingRepo.created[0].WaveID == nil; gotNil != tc.wantNil {
				t.Fatalf("pending wave nil = %t, want %t", gotNil, tc.wantNil)
			}
		})
	}
}

// A pending row from before settlement_mode existed was signed as legacy, so a
// retry of it keeps createLeague.
func TestSignCreate_APendingRowWithNoModeKeepsTheLegacyCreate(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	signed, err := signCreate(context.Background(), vs, auth.From, models.PendingLeague{ID: uuid.New()}, big.NewInt(1), big.NewInt(0))
	if err != nil {
		t.Fatal(err)
	}
	if signed.function != "createLeague" || signed.row.Selector != "0x"+hex.EncodeToString(gateway.SelectorCreateLeague) {
		t.Fatalf("signed = %s %s, want createLeague", signed.function, signed.row.Selector)
	}
}

// publishBaseMerkle makes this scheduler one that publishes Base Merkle lists.
func publishBaseMerkle(t *testing.T) {
	t.Helper()
	previous := baseMerkle
	baseMerkle = &baseMerkleConfig{chain: "eip155:31337", publishing: true}
	t.Cleanup(func() { baseMerkle = previous })
}

// A scheduler that cannot publish a Base list creates legacy leagues.
func TestScheduleTiers_CreatesLegacyWithoutMerklePublishing(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 4}
	st := newNonceFakeStore()
	if err := scheduleTiers(context.Background(), st, vs, auth, chain, nonceTestMints(10)); err != nil {
		t.Fatal(err)
	}
	rows := st.pendingRepo.created
	if len(chain.broadcastV2) != 0 || len(rows) != 1 || rows[0].SettlementMode == nil || *rows[0].SettlementMode != models.SettlementModeLegacy {
		t.Fatalf("V2 creates = %d, pending rows = %+v; want one legacy create", len(chain.broadcastV2), rows)
	}
}

func TestScheduleTiers_RefusesFixedSplitWithoutMerklePublishing(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 4}
	st := newNonceFakeStore()
	mints := nonceTestMints(10)
	mints[0].job.FixedPrizeSplitBps = []int{5000, 3000, 2000}

	err := scheduleTiers(context.Background(), st, vs, auth, chain, mints)
	if err == nil {
		t.Fatal("fixed split used legacy settlement")
	}
	if len(chain.broadcastV2) != 0 || len(chain.broadcastNonces) != 0 || len(st.pendingRepo.created) != 0 {
		t.Fatalf("broadcasts = %d/%d, pending = %d; want no create", len(chain.broadcastV2), len(chain.broadcastNonces), len(st.pendingRepo.created))
	}
}

func TestScheduleTiers_RefusesDiscordGateWithoutMerklePublishing(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 4}
	st := newNonceFakeStore()
	mints := nonceTestMints(10)
	guildID := "12345678901234567"
	mints[0].job.DiscordGuildID = &guildID

	err := scheduleTiers(context.Background(), st, vs, auth, chain, mints)
	if err == nil || !strings.Contains(err.Error(), "Discord gates require Merkle settlement") {
		t.Fatalf("error = %v, want the Discord Merkle refusal", err)
	}
	if len(chain.broadcastV2) != 0 || len(chain.broadcastNonces) != 0 || len(st.pendingRepo.created) != 0 {
		t.Fatalf("broadcasts = %d/%d, pending = %d; want no create", len(chain.broadcastV2), len(chain.broadcastNonces), len(st.pendingRepo.created))
	}
}

// A Merkle-capable Gateway cannot create leagues when no publisher can settle them.
func TestScheduleTiers_RefusesCreateWithoutMerklePublishing(t *testing.T) {
	previous := baseMerkle
	baseMerkle = &baseMerkleConfig{chain: "eip155:31337", publishing: false}
	t.Cleanup(func() { baseMerkle = previous })

	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 4}
	st := newNonceFakeStore()
	err := scheduleTiers(context.Background(), st, vs, auth, chain, nonceTestMints(10))
	if err == nil {
		t.Fatal("scheduleTiers succeeded without a Merkle publisher")
	}
	if len(chain.broadcastV2) != 0 || len(chain.broadcastNonces) != 0 || len(st.pendingRepo.created) != 0 {
		t.Fatalf("broadcasts = %d/%d, pending = %d; want no create", len(chain.broadcastV2), len(chain.broadcastNonces), len(st.pendingRepo.created))
	}
}
