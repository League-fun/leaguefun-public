package gormstore_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func proCodeTestStore(t *testing.T) (store.ProCodeRepo, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the pro code store test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	if sqlDB, err := db.DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	return st.(store.ProCodeStore).ProCode(), db
}

func proCodeTestUser(t *testing.T, db *gorm.DB) models.UserID {
	t.Helper()
	id := models.UserID("did:privy:procode-" + uuid.NewString())
	if err := db.Create(&models.User{PrivyUserID: id, Username: "procode-" + uuid.NewString()[:8]}).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Exec("DELETE FROM users WHERE privy_user_id = ?", id) })
	return id
}

func TestProCodeBatchRedeemAndRevoke(t *testing.T) {
	repo, db := proCodeTestStore(t)
	ctx := context.Background()
	batch := uuid.New()
	t.Cleanup(func() { db.Exec("DELETE FROM pro_codes WHERE batch_id = ?", batch) })

	codes, err := repo.CreateBatch(ctx, batch, "integration", "ops", 3)
	if err != nil || len(codes) != 3 {
		t.Fatalf("CreateBatch = %d codes, %v", len(codes), err)
	}
	alice, bob := proCodeTestUser(t, db), proCodeTestUser(t, db)
	now := time.Now()

	if _, err := repo.Redeem(ctx, codes[0].Code, alice, now); err != nil {
		t.Fatalf("first redeem: %v", err)
	}
	if _, err := repo.Redeem(ctx, codes[0].Code, bob, now); !errors.Is(err, store.ErrProCodeRedeemed) {
		t.Fatalf("second redeem of one code = %v, want ErrProCodeRedeemed", err)
	}
	if _, err := repo.Redeem(ctx, codes[1].Code, alice, now); !errors.Is(err, store.ErrProCodeUserRedeemed) {
		t.Fatalf("second code for one user = %v, want ErrProCodeUserRedeemed", err)
	}
	if _, err := repo.Revoke(ctx, codes[0].Code, "ops", now); !errors.Is(err, store.ErrProCodeRedeemed) {
		t.Fatalf("revoke of a redeemed code = %v, want ErrProCodeRedeemed", err)
	}
	if _, err := repo.Revoke(ctx, codes[2].Code, "ops", now); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if _, err := repo.Revoke(ctx, codes[2].Code, "ops", now); err != nil {
		t.Fatalf("repeat revoke must be a no-op, got %v", err)
	}
	if _, err := repo.Redeem(ctx, codes[2].Code, bob, now); !errors.Is(err, store.ErrProCodeRevoked) {
		t.Fatalf("redeem of a revoked code = %v, want ErrProCodeRevoked", err)
	}
	if _, err := repo.Redeem(ctx, "PRO-00000-00000", bob, now); !errors.Is(err, store.ErrProCodeNotFound) {
		t.Fatalf("redeem of an unknown code = %v, want ErrProCodeNotFound", err)
	}

	rows, total, err := repo.List(ctx, store.ProCodeFilter{BatchID: &batch, Status: models.ProCodeRedeemed})
	if err != nil || total != 1 || len(rows) != 1 || rows[0].RedeemedUsername == nil {
		t.Fatalf("List redeemed = %+v, total %d, %v; want one row with a username", rows, total, err)
	}
	// A page past the first still reports the whole filter's total.
	rows, total, err = repo.List(ctx, store.ProCodeFilter{BatchID: &batch, Limit: 1, Offset: 1})
	if err != nil || total != len(codes) || len(rows) != 1 {
		t.Fatalf("List page 2 = %d rows, total %d, %v; want 1 row of %d", len(rows), total, err, len(codes))
	}
	needle := strings.ToLower(codes[1].Code[4:9])
	rows, _, err = repo.List(ctx, store.ProCodeFilter{BatchID: &batch, Query: needle})
	if err != nil || len(rows) == 0 || rows[0].Code != codes[1].Code {
		t.Fatalf("List search %q = %+v, %v; want %s", needle, rows, err, codes[1].Code)
	}
	if rows, _, err = repo.List(ctx, store.ProCodeFilter{BatchID: &batch, Query: "%"}); err != nil || len(rows) != 0 {
		t.Fatalf("List search %% = %d rows, %v; want none: the wildcard is literal", len(rows), err)
	}
	batches, err := repo.Batches(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var mine *store.ProCodeBatchSummary
	for i := range batches {
		if batches[i].BatchID == batch {
			mine = &batches[i]
		}
	}
	if mine == nil || mine.Total != len(codes) || mine.Redeemed != 1 || mine.Revoked != 1 || mine.Free != len(codes)-2 {
		t.Fatalf("batch summary = %+v, want %d codes, 1 redeemed, 1 revoked", mine, len(codes))
	}
}

// The conditional UPDATE is the single-use guarantee: of many concurrent
// redeems of one code, exactly one wins.
func TestProCodeConcurrentRedeemsHaveOneWinner(t *testing.T) {
	repo, db := proCodeTestStore(t)
	ctx := context.Background()
	batch := uuid.New()
	t.Cleanup(func() { db.Exec("DELETE FROM pro_codes WHERE batch_id = ?", batch) })
	codes, err := repo.CreateBatch(ctx, batch, "race", "ops", 1)
	if err != nil {
		t.Fatal(err)
	}

	const players = 8
	users := make([]models.UserID, players)
	for i := range users {
		users[i] = proCodeTestUser(t, db)
	}
	var wg sync.WaitGroup
	wins := make(chan struct{}, players)
	for _, u := range users {
		wg.Add(1)
		go func(u models.UserID) {
			defer wg.Done()
			if _, err := repo.Redeem(ctx, codes[0].Code, u, time.Now()); err == nil {
				wins <- struct{}{}
			}
		}(u)
	}
	wg.Wait()
	close(wins)
	if n := len(wins); n != 1 {
		t.Fatalf("%d redeems won, want exactly 1", n)
	}
}

// A PRO grant over a held lower badge stamps claimed_at and keeps the earlier
// time in badge_since. A new time drops the multiplier the earlier badge
// earned on a league that ended before the grant and is not finalized yet. A
// kept claimed_at makes the reveal of an older league show PRO where it paid
// the earlier tier (docs/DECISIONS.md, 2026-11-27).
func TestProGrantKeepsBadgeSinceOfAHeldBadge(t *testing.T) {
	_, db := proCodeTestStore(t)
	st, err := gormstore.NewStore(os.Getenv("TEST_MIRROR_DSN"))
	if err != nil {
		t.Fatal(err)
	}
	users := st.User()
	ctx := context.Background()
	earned := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	ended := earned.Add(29 * 24 * time.Hour)
	grant := earned.Add(30 * 24 * time.Hour)
	paid := models.League{EntryFee: 500, EndTime: ended}
	pro := func(keep bool) store.ClaimDecider {
		return func(models.User) (store.ClaimDecision, error) {
			return store.ClaimDecision{Write: true, Tier: models.BadgeTierPro, KeepBadgeSince: keep}, nil
		}
	}
	rookie := func(models.User) (store.ClaimDecision, error) {
		return store.ClaimDecision{Write: true, Tier: models.BadgeTierRookie}, nil
	}
	// The scheduler's read: the bulk projection into LeagueMultiplier.
	multiplier := func(id models.UserID) float64 {
		t.Helper()
		rows, err := users.GetClaimedBadgesBulk(ctx, []models.UserID{id})
		if err != nil {
			t.Fatal(err)
		}
		r := rows[id]
		return badges.LeagueMultiplier(paid, r.ClaimedBadge, badges.MultiplierSince(r.BadgeSince, r.ClaimedAt))
	}

	held := proCodeTestUser(t, db)
	if _, _, err := users.ClaimBadgeAtomicWithReferralCode(ctx, held, rookie, earned); err != nil {
		t.Fatal(err)
	}
	got, _, err := users.ClaimBadgeAtomicWithReferralCode(ctx, held, pro(true), grant)
	if err != nil {
		t.Fatal(err)
	}
	if got.ClaimedBadge == nil || *got.ClaimedBadge != models.BadgeTierPro {
		t.Fatalf("tier = %v, want pro", got.ClaimedBadge)
	}
	if got.BadgeSince == nil || !got.BadgeSince.Equal(earned) {
		t.Fatalf("badge_since = %v, want the earned badge's %v", got.BadgeSince, earned)
	}
	if got.ClaimedAt == nil || !got.ClaimedAt.Equal(grant) {
		t.Fatalf("claimed_at = %v, want the grant's %v", got.ClaimedAt, grant)
	}
	if m := multiplier(held); m != badges.MultiplierPro {
		t.Fatalf("multiplier on a league that ended before the grant = %v, want %v", m, badges.MultiplierPro)
	}

	// A replayed grant over the same tier writes neither time.
	got, _, err = users.ClaimBadgeAtomicWithReferralCode(ctx, held, pro(true), grant.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if got.BadgeSince == nil || !got.BadgeSince.Equal(earned) || got.ClaimedAt == nil || !got.ClaimedAt.Equal(grant) {
		t.Fatalf("after a replay badge_since=%v claimed_at=%v, want %v and %v", got.BadgeSince, got.ClaimedAt, earned, grant)
	}
	if m := multiplier(held); m != badges.MultiplierPro {
		t.Fatalf("multiplier after a replay = %v, want %v", m, badges.MultiplierPro)
	}

	// A grant over an earned PRO keeps its claimed_at, so the reveal of a
	// league it paid still shows PRO.
	earnedPro := proCodeTestUser(t, db)
	if _, _, err := users.ClaimBadgeAtomic(ctx, earnedPro, pro(false), earned); err != nil {
		t.Fatal(err)
	}
	got, _, err = users.ClaimBadgeAtomicWithReferralCode(ctx, earnedPro, pro(true), grant)
	if err != nil {
		t.Fatal(err)
	}
	if got.ClaimedAt == nil || !got.ClaimedAt.Equal(earned) || got.BadgeSince != nil {
		t.Fatalf("grant over an earned PRO: claimed_at=%v badge_since=%v, want %v and NULL", got.ClaimedAt, got.BadgeSince, earned)
	}

	// A row with no badge_since keeps its claimed_at.
	legacy := proCodeTestUser(t, db)
	if err := db.Exec("UPDATE users SET claimed_badge = 'rookie', claimed_at = ?, badge_since = NULL WHERE privy_user_id = ?", earned, legacy).Error; err != nil {
		t.Fatal(err)
	}
	if m := multiplier(legacy); m != badges.MultiplierRookie {
		t.Fatalf("legacy row multiplier = %v, want %v", m, badges.MultiplierRookie)
	}
	got, _, err = users.ClaimBadgeAtomicWithReferralCode(ctx, legacy, pro(true), grant)
	if err != nil {
		t.Fatal(err)
	}
	if got.BadgeSince == nil || !got.BadgeSince.Equal(earned) {
		t.Fatalf("legacy badge_since = %v, want its claimed_at %v", got.BadgeSince, earned)
	}

	// With no badge before the grant there is nothing to keep.
	fresh := proCodeTestUser(t, db)
	got, _, err = users.ClaimBadgeAtomicWithReferralCode(ctx, fresh, pro(true), grant)
	if err != nil {
		t.Fatal(err)
	}
	if got.BadgeSince != nil || got.ClaimedAt == nil || !got.ClaimedAt.Equal(grant) {
		t.Fatalf("first badge badge_since=%v claimed_at=%v, want NULL and %v", got.BadgeSince, got.ClaimedAt, grant)
	}
	if m := multiplier(fresh); m != 1.0 {
		t.Fatalf("multiplier of a first badge granted after the end = %v, want 1", m)
	}

	// A claim without the flag stamps claimed_at and sets badge_since to NULL.
	later := grant.Add(2 * time.Hour)
	if _, _, err := users.ClaimBadgeAtomic(ctx, held, pro(false), later); err != nil {
		t.Fatal(err)
	}
	var stamped models.User
	if err := db.Where("privy_user_id = ?", held).First(&stamped).Error; err != nil {
		t.Fatal(err)
	}
	if stamped.BadgeSince != nil || stamped.ClaimedAt == nil || !stamped.ClaimedAt.Equal(later) {
		t.Fatalf("claim without the flag left badge_since=%v claimed_at=%v, want NULL and %v", stamped.BadgeSince, stamped.ClaimedAt, later)
	}

	// Clearing the badge clears badge_since, so a later claim cannot inherit it.
	if err := db.Exec("UPDATE users SET claimed_badge = 'rookie', badge_since = ? WHERE privy_user_id = ?", earned, held).Error; err != nil {
		t.Fatal(err)
	}
	cleared, err := users.ClearClaimedBadge(ctx, held)
	if err != nil {
		t.Fatal(err)
	}
	if cleared.BadgeSince != nil {
		t.Fatalf("badge_since after a clear = %v, want NULL", cleared.BadgeSince)
	}
}
