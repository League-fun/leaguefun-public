package gormstore_test

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// TestGetByWallet_DuplicateBinding_Integration pins the tie-break when two users
// share one wallet_address.
//
// Why this exists: users.wallet_address carries no unique index, so two rows can
// legitimately hold the same address (Privy can report one external wallet for
// two DIDs). Without an ORDER BY, `LIMIT 1` lets Postgres choose the row, and
// the scheduler's ProBought and ReferralClaimed handlers credit whichever user
// comes back, so an ambiguous wallet silently pays an arbitrary account.
//
// The contract is FIRST BINDER WINS (created_at ASC, privy_user_id ASC). See the
// GetByWallet doc comment for why oldest rather than newest: it matches
// SetWalletAddressIfNull's first-write-wins model, and it is the direction a new
// account cannot use to displace an existing user's binding.
//
// Needs a real Postgres — the ordering under test is the database's, so an
// in-memory fake would prove nothing. Skipped unless TEST_WALLET_DSN points at a
// database migrated by `go run ./cmd/migrate` (the dev stack's Postgres
// qualifies), matching the convention in user_wallet_resolution_test.go. Rows are
// created under random UUIDs, so it does not disturb seeded data and reruns
// cleanly.
func TestGetByWallet_DuplicateBinding_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_WALLET_DSN")
	if dsn == "" {
		t.Skip("set TEST_WALLET_DSN (a cmd/migrate-migrated Postgres) to run the wallet-ambiguity test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ctx := context.Background()

	// One address, unique per run so concurrent runs cannot collide, and
	// deliberately mixed-case so the LOWER(...) comparison is exercised alongside
	// the ordering. 40 hex chars after the 0x, as a real address has.
	hex := strings.ReplaceAll(uuid.NewString(), "-", "") + strings.ReplaceAll(uuid.NewString(), "-", "")
	shared := "0x" + strings.ToUpper(hex[:8]) + hex[8:40]

	// Two users. `older` is created first and is the expected winner; the sleep
	// is what makes created_at genuinely differ rather than relying on clock
	// resolution, since the tie-break's whole point is being decidable.
	olderDID := models.UserID("did:privy:dup-older-" + uuid.NewString())
	newerDID := models.UserID("did:privy:dup-newer-" + uuid.NewString())

	if _, err := st.User().Create(ctx, olderDID, "dup-older-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatalf("create older user: %v", err)
	}
	time.Sleep(10 * time.Millisecond)
	if _, err := st.User().Create(ctx, newerDID, "dup-newer-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatalf("create newer user: %v", err)
	}

	// Bind BOTH users to the same wallet. SetWalletAddress (the unconditional
	// setter) is used deliberately: SetWalletAddressIfNull is the production path
	// and would refuse the second write on a row that already has one, which is
	// not the state under test. The duplicate this test recreates arises from two
	// DIFFERENT users each binding the same address for the first time.
	//
	// THE BIND ORDER IS REVERSED ON PURPOSE — newer first, then older — and the
	// test is worthless without it. wallet_address has no index, so the lookup is
	// a sequential scan and an unordered LIMIT 1 returns whatever sits earliest in
	// the heap. A Postgres UPDATE writes a new tuple version at the end of the
	// heap, so binding the older user LAST puts its row physically after the newer
	// one. Insertion order and physical order now disagree, which is exactly the
	// condition an unordered query gets wrong. Bind in the obvious order instead
	// and the heap happens to agree with created_at, an unordered query returns
	// the right row by luck, and the test passes without the ORDER BY.
	lower := strings.ToLower(shared)
	if err := st.User().SetWalletAddress(ctx, newerDID, lower); err != nil {
		t.Fatalf("bind newer: %v", err)
	}
	if err := st.User().SetWalletAddress(ctx, olderDID, lower); err != nil {
		t.Fatalf("bind older: %v", err)
	}

	// The assertion that matters: repeated lookups must agree, and must agree on
	// the older user. A single call could pass by luck on an unordered query —
	// the repetition is what makes an arbitrary answer fail.
	for i := range 5 {
		got, err := st.User().GetByWallet(ctx, lower)
		if err != nil {
			t.Fatalf("GetByWallet (call %d): %v", i+1, err)
		}
		if got.PrivyUserID != olderDID {
			t.Fatalf("GetByWallet (call %d) = %s, want the older binder %s — the tie-break is not holding",
				i+1, got.PrivyUserID, olderDID)
		}
	}

	// The same address in checksummed/mixed case must resolve identically: the
	// caller passes a pkg/wallet.Normalize'd value, but the stored column is
	// compared through LOWER(...) and that must not disturb the ordering.
	got, err := st.User().GetByWallet(ctx, shared)
	if err != nil {
		t.Fatalf("GetByWallet (mixed case): %v", err)
	}
	if got.PrivyUserID != olderDID {
		t.Fatalf("GetByWallet (mixed case) = %s, want %s", got.PrivyUserID, olderDID)
	}
}
