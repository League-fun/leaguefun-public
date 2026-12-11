package gormstore_test

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The first wallet bound to a pending league stays its creator, and a row
// created with a creator never takes another.
func TestBindCreatorWalletKeepsTheFirstCreator(t *testing.T) {
	st, _ := openConfirmStore(t)
	ctx := context.Background()
	repo := st.PendingLeague()
	create := func(creator *string) models.LeagueID {
		t.Helper()
		now := time.Now()
		code := nextEntryCode()
		row, err := repo.Create(ctx, models.PendingLeague{
			Name: "creator-wallet-" + uuid.NewString()[:8], EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
			StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), EntryFee: 500,
			SupportedCoins: []string{"bitcoin"}, LeagueType: "custom", EntryCode: &code, CreatorWallet: creator,
		})
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		t.Cleanup(func() { _ = repo.Delete(context.Background(), row.ID) })
		return row.ID
	}
	bind := func(id models.LeagueID, wallet string) string {
		t.Helper()
		got, err := repo.BindCreatorWallet(ctx, id, wallet)
		if err != nil {
			t.Fatalf("BindCreatorWallet(%s): %v", wallet, err)
		}
		return got
	}

	unbound := create(nil)
	if got := bind(unbound, "first"); got != "first" {
		t.Fatalf("first bind = %q, want first", got)
	}
	if got := bind(unbound, "second"); got != "first" {
		t.Fatalf("second bind = %q, want first", got)
	}

	created := "creator"
	bound := create(&created)
	if got := bind(bound, "other"); got != "creator" {
		t.Fatalf("bind on a created row = %q, want creator", got)
	}
}
