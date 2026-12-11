package main

import (
	"context"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// A player asks to join, leaves, and comes back after the cleanup window. The
// replay signs a fresh voucher for the stored team. A cleanup pass then runs
// before the payment is indexed. The team must survive it, or the payment
// seats no one. A team whose voucher was not re-signed is still deleted.
func TestPendingCleanupKeepsATeamWhoseVoucherWasReSigned_Integration(t *testing.T) {
	join := newPlayerAppliedJoin(t)
	ctx := context.Background()
	join.writeTeam(t, join.payer)
	join.writeTeam(t, join.other)
	firstIntent := time.Now().Add(-30 * time.Minute).UTC().Truncate(time.Microsecond)
	if err := join.db.Exec("UPDATE pending_league_participants SET created_at = ?, voucher_signed_at = ? WHERE league_id = ?",
		firstIntent, firstIntent, join.league.ID).Error; err != nil {
		t.Fatal(err)
	}

	resigned, err := join.store.PendingLeagueParticipant().MarkVoucherSigned(ctx, join.league.ID, join.payer, join.player.Hex())
	if err != nil || !resigned {
		t.Fatalf("MarkVoucherSigned = %t %v, want the payer's team stamped", resigned, err)
	}
	deleted, err := join.store.PendingLeagueParticipant().DeleteStaleBefore(ctx, pendingCleanupCutoff(time.Now(), 5*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if deleted < 1 {
		t.Fatalf("cleanup deleted %d rows, want the other account's stale team", deleted)
	}
	if stale, err := join.store.PendingLeagueParticipant().Exists(ctx, join.league.ID, join.other); err != nil || stale {
		t.Fatalf("the stale team survived the cleanup: %t %v", stale, err)
	}
	kept, err := join.store.PendingLeagueParticipant().GetByWalletAndLeague(ctx, wallet.Normalize(join.player.Hex()), join.league.ID)
	if err != nil {
		t.Fatalf("the re-signed team is gone: %v", err)
	}
	// The ambiguous PlayerApplied tie-break reads created_at as the first intent.
	if !kept.CreatedAt.Equal(firstIntent) {
		t.Fatalf("created_at = %s, want the first intent %s", kept.CreatedAt, firstIntent)
	}

	if err := handlePlayerApplied(ctx, join.store, join.event); err != nil {
		t.Fatal(err)
	}
	if seated, err := join.store.LeagueParticipant().Exists(ctx, join.league.ID, join.payer); err != nil || !seated {
		t.Fatalf("the payment seated no one: %t %v", seated, err)
	}
}

// MarkVoucherSigned stamps a team only while it names the wallet the voucher
// is for.
func TestMarkVoucherSignedNeedsTheTeamsWallet_Integration(t *testing.T) {
	join := newPlayerAppliedJoin(t)
	join.writeTeam(t, join.payer)
	found, err := join.store.PendingLeagueParticipant().MarkVoucherSigned(context.Background(), join.league.ID, join.payer,
		"0x0000000000000000000000000000000000000001")
	if err != nil || found {
		t.Fatalf("MarkVoucherSigned on another wallet = %t %v, want no team", found, err)
	}
	var row models.PendingLeagueParticipant
	if err := join.db.Take(&row, "league_id = ? AND user_id = ?", join.league.ID, join.payer).Error; err != nil {
		t.Fatal(err)
	}
	if row.VoucherSignedAt.IsZero() {
		t.Fatal("a new team has no voucher_signed_at")
	}
}
