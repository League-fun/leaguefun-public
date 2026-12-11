package gormstore_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

// TestListUnresolvedDue_Integration exercises the wallet-resolution store
// substrate against a REAL Postgres. It is skipped unless TEST_WALLET_DSN
// points at a database whose schema already carries the three
// wallet_resolution_* columns and idx_users_wallet_unresolved (i.e. `migrate`
// has run). Not part of normal `go test ./...`; it needs external DB state.
//
// It is self-contained: every row it touches is created and deleted by the
// test itself (unique run-scoped privy_user_id prefix), so it is safe to run
// repeatedly against a shared/persistent database without fixture seeding.
func TestListUnresolvedDue_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_WALLET_DSN")
	if dsn == "" {
		t.Skip("set TEST_WALLET_DSN to run the wallet-resolution store integration test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	// Separate raw handle for setup/cleanup that the store.UserRepo surface
	// does not expose (backdating timestamps, deleting the scratch rows).
	rawDB, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open (raw): %v", err)
	}

	ctx := context.Background()
	prefix := time.Now().UTC().Format("wr20060102150405.000000000")

	type scratchUser struct {
		id       models.UserID
		attempts int
		age      time.Duration // how long ago the (final) attempt landed; 0 == never attempted
		bucket   *string
	}

	httpErr := "privy_http_error"
	rateLimited := "privy_rate_limited"
	unconfigured := "privy_unconfigured"

	never := scratchUser{id: prefix + "_never"}                                                                 // never attempted → always due
	dueSoon := scratchUser{id: prefix + "_due_soon", attempts: 1, age: 10 * time.Minute, bucket: &httpErr}      // due at +15m → NOT due
	overdue := scratchUser{id: prefix + "_overdue", attempts: 1, age: 20 * time.Minute, bucket: &httpErr}       // due at +15m → due
	notDueMany := scratchUser{id: prefix + "_notdue5", attempts: 5, age: 1 * time.Hour, bucket: &rateLimited}   // due at +15m*2^4=+4h → NOT due
	cappedDue := scratchUser{id: prefix + "_capped20", attempts: 20, age: 25 * time.Hour, bucket: &rateLimited} // cap 24h → due
	stuck := scratchUser{id: prefix + "_stuck", attempts: walletresolve.StuckAttempts, age: 25 * time.Hour, bucket: &unconfigured}

	all := []scratchUser{never, dueSoon, overdue, notDueMany, cappedDue, stuck}

	t.Cleanup(func() {
		ids := make([]string, 0, len(all))
		for _, u := range all {
			ids = append(ids, string(u.id))
		}
		if err := rawDB.Exec("DELETE FROM users WHERE privy_user_id = ANY(?)", pgarray.StringArray(ids)).Error; err != nil {
			t.Logf("cleanup: delete scratch users: %v", err)
		}
	})

	now := time.Now().UTC()

	for _, u := range all {
		if _, err := st.User().Create(ctx, u.id, string(u.id)+"_name", nil); err != nil {
			t.Fatalf("Create(%s): %v", u.id, err)
		}
		if u.attempts == 0 {
			continue // leave never-attempted state (last_attempt_at NULL, attempts 0)
		}
		at := now.Add(-u.age)
		for i := 0; i < u.attempts; i++ {
			if err := st.User().RecordWalletResolutionAttempt(ctx, u.id, at, u.bucket); err != nil {
				t.Fatalf("RecordWalletResolutionAttempt(%s) call %d: %v", u.id, i, err)
			}
		}
	}

	// ── ListUnresolvedDue ────────────────────────────────────────────────
	backoffBase := 15 * time.Minute
	backoffCap := 24 * time.Hour

	dueRows, err := st.User().ListUnresolvedDue(ctx, now, backoffBase, backoffCap, 1000)
	if err != nil {
		t.Fatalf("ListUnresolvedDue: %v", err)
	}
	dueIDs := map[models.UserID]int{}
	order := make([]models.UserID, 0, len(dueRows))
	for i, r := range dueRows {
		// Only track rows belonging to this test run to avoid cross-run pollution
		// on a shared DB.
		if len(string(r.PrivyUserID)) >= len(prefix) && string(r.PrivyUserID)[:len(prefix)] == prefix {
			dueIDs[r.PrivyUserID] = i
			order = append(order, r.PrivyUserID)
		}
	}

	if _, ok := dueIDs[never.id]; !ok {
		t.Errorf("never-attempted user %s missing from ListUnresolvedDue (should always be due)", never.id)
	}
	if _, ok := dueIDs[dueSoon.id]; ok {
		t.Errorf("user attempted 10m ago (1 attempt, due at +15m) unexpectedly present in ListUnresolvedDue")
	}
	if _, ok := dueIDs[overdue.id]; !ok {
		t.Errorf("user attempted 20m ago (1 attempt, due at +15m) missing from ListUnresolvedDue")
	}
	if _, ok := dueIDs[notDueMany.id]; ok {
		t.Errorf("user attempted 5x 1h ago (due at +4h) unexpectedly present in ListUnresolvedDue")
	}
	// Ordering is part of the contract: `last_attempt_at ASC NULLS FIRST`, so the
	// never-attempted user is served before anyone who has already been tried, and
	// among the tried, the stalest goes first. Without this the query could return
	// due rows in an arbitrary order and the 50/run batch cap would starve whoever
	// happened to sort last.
	if len(order) > 0 && order[0] != never.id {
		t.Errorf("ListUnresolvedDue order[0] = %s, want never-attempted user %s (NULLS FIRST)", order[0], never.id)
	}
	capIdx, capOK := dueIDs[cappedDue.id]
	overIdx, overOK := dueIDs[overdue.id]
	if capOK && overOK && capIdx > overIdx {
		t.Errorf("ListUnresolvedDue put overdue (-20m) at %d before cappedDue (-25h) at %d; want stalest first (ASC)", overIdx, capIdx)
	}

	if _, ok := dueIDs[cappedDue.id]; !ok {
		t.Errorf("user attempted 20x 25h ago (cap 24h) missing from ListUnresolvedDue")
	}

	// Ordering: never-attempted (NULLS FIRST) must precede overdue, which must
	// precede cappedDue (older attempt timestamp sorts first: -25h before -20m).
	neverIdx, overdueIdx, cappedIdx := dueIDs[never.id], dueIDs[overdue.id], dueIDs[cappedDue.id]
	if !(neverIdx < cappedIdx && cappedIdx < overdueIdx) {
		t.Errorf("ListUnresolvedDue ordering wrong: never=%d capped(-25h)=%d overdue(-20m)=%d, want never < capped < overdue",
			neverIdx, cappedIdx, overdueIdx)
	}

	// limit caps the result count.
	limited, err := st.User().ListUnresolvedDue(ctx, now, backoffBase, backoffCap, 1)
	if err != nil {
		t.Fatalf("ListUnresolvedDue(limit=1): %v", err)
	}
	if len(limited) != 1 {
		t.Errorf("ListUnresolvedDue(limit=1) returned %d rows, want 1", len(limited))
	}

	// ── RecordWalletResolutionAttempt ───────────────────────────────────
	overdueRow, err := st.User().GetByPrivyID(ctx, overdue.id)
	if err != nil {
		t.Fatalf("GetByPrivyID(%s): %v", overdue.id, err)
	}
	if overdueRow.WalletResolutionAttempts != 1 {
		t.Errorf("overdue user attempts = %d, want 1", overdueRow.WalletResolutionAttempts)
	}
	if overdueRow.WalletResolutionLastError == nil || *overdueRow.WalletResolutionLastError != httpErr {
		t.Errorf("overdue user last_error = %v, want %q", overdueRow.WalletResolutionLastError, httpErr)
	}

	// Non-existent privyID: 0 rows affected, no error.
	if err := st.User().RecordWalletResolutionAttempt(ctx, prefix+"_does_not_exist", now, nil); err != nil {
		t.Errorf("RecordWalletResolutionAttempt(missing user) err = %v, want nil", err)
	}

	// ── CountUnresolvedWalletsByBucket ──────────────────────────────────
	buckets, err := st.User().CountUnresolvedWalletsByBucket(ctx, 0, time.Time{})
	if err != nil {
		t.Fatalf("CountUnresolvedWalletsByBucket: %v", err)
	}
	if buckets["never_attempted"] < 1 {
		t.Errorf("CountUnresolvedWalletsByBucket[\"never_attempted\"] = %d, want >= 1 (never user)", buckets["never_attempted"])
	}
	if buckets[httpErr] < 1 {
		t.Errorf("CountUnresolvedWalletsByBucket[%q] = %d, want >= 1 (dueSoon + overdue users)", httpErr, buckets[httpErr])
	}
	if buckets[rateLimited] < 1 {
		t.Errorf("CountUnresolvedWalletsByBucket[%q] = %d, want >= 1 (notDueMany + cappedDue users)", rateLimited, buckets[rateLimited])
	}

	// The threshold drops never (0 attempts) and cappedDue (20) and keeps stuck.
	stuckBuckets, err := st.User().CountUnresolvedWalletsByBucket(ctx, walletresolve.StuckAttempts, time.Time{})
	if err != nil {
		t.Fatalf("CountUnresolvedWalletsByBucket(StuckAttempts): %v", err)
	}
	if stuckBuckets[unconfigured] < 1 {
		t.Errorf("stuck[%q] = %d, want >= 1 (stuck user)", unconfigured, stuckBuckets[unconfigured])
	}
	if stuckBuckets["never_attempted"] != 0 {
		t.Errorf("stuck[\"never_attempted\"] = %d, want 0 (a never-attempted user has 0 attempts)", stuckBuckets["never_attempted"])
	}
	beyond, err := st.User().CountUnresolvedWalletsByBucket(ctx, walletresolve.StuckAttempts+1, time.Time{})
	if err != nil {
		t.Fatalf("CountUnresolvedWalletsByBucket(StuckAttempts+1): %v", err)
	}
	if got, want := stuckBuckets[unconfigured]-beyond[unconfigured], int64(1); got < want {
		t.Errorf("a user at exactly %d attempts is not counted: at=%d, above=%d", walletresolve.StuckAttempts, stuckBuckets[unconfigured], beyond[unconfigured])
	}

	// ── CountUnresolvedWallets ──────────────────────────────────────────
	total, err := st.User().CountUnresolvedWallets(ctx)
	if err != nil {
		t.Fatalf("CountUnresolvedWallets: %v", err)
	}
	if total < int64(len(all)) {
		t.Errorf("CountUnresolvedWallets = %d, want >= %d (this run's scratch users)", total, len(all))
	}

	// ── ListUnresolvedWallets pagination stability ──────────────────────
	page1a, err := st.User().ListUnresolvedWallets(ctx, 2, 0)
	if err != nil {
		t.Fatalf("ListUnresolvedWallets(0): %v", err)
	}
	page1b, err := st.User().ListUnresolvedWallets(ctx, 2, 0)
	if err != nil {
		t.Fatalf("ListUnresolvedWallets(0) second call: %v", err)
	}
	if len(page1a) != len(page1b) {
		t.Fatalf("ListUnresolvedWallets same-offset call returned different lengths: %d vs %d", len(page1a), len(page1b))
	}
	for i := range page1a {
		if page1a[i].PrivyUserID != page1b[i].PrivyUserID {
			t.Errorf("ListUnresolvedWallets same-offset row %d differs across calls: %s vs %s", i, page1a[i].PrivyUserID, page1b[i].PrivyUserID)
		}
	}
}

// TestListUnresolvedDue_ManyAttempts_Integration pins Sentry BACKEND-15: on
// mainnet one user with a large attempt count overflowed the backoff interval,
// and the error failed the whole sweep for every user. 50 attempts overflows
// the interval (SQLSTATE 22008, the mainnet error); 10000 overflows POWER
// itself (22003).
func TestListUnresolvedDue_ManyAttempts_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_WALLET_DSN")
	if dsn == "" {
		t.Skip("set TEST_WALLET_DSN to run the wallet-resolution store integration test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	rawDB, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open (raw): %v", err)
	}

	ctx := context.Background()
	prefix := time.Now().UTC().Format("wrmany20060102150405.000000000")
	now := time.Now().UTC()

	type scratchUser struct {
		id       models.UserID
		attempts int
		age      time.Duration
		wantDue  bool
	}
	var users []scratchUser
	for _, attempts := range []int{50, 10000} {
		users = append(users,
			scratchUser{models.UserID(fmt.Sprintf("%s_%d_due", prefix, attempts)), attempts, 25 * time.Hour, true},
			scratchUser{models.UserID(fmt.Sprintf("%s_%d_notdue", prefix, attempts)), attempts, 23 * time.Hour, false},
		)
	}

	t.Cleanup(func() {
		ids := make(pgarray.StringArray, 0, len(users))
		for _, u := range users {
			ids = append(ids, string(u.id))
		}
		if err := rawDB.Exec("DELETE FROM users WHERE privy_user_id = ANY(?)", ids).Error; err != nil {
			t.Logf("cleanup: delete scratch users: %v", err)
		}
	})

	for _, u := range users {
		if _, err := st.User().Create(ctx, u.id, string(u.id)+"_name", nil); err != nil {
			t.Fatalf("Create(%s): %v", u.id, err)
		}
		if err := rawDB.Exec(
			"UPDATE users SET wallet_resolution_attempts = ?, wallet_resolution_last_attempt_at = ? WHERE privy_user_id = ?",
			u.attempts, now.Add(-u.age), string(u.id),
		).Error; err != nil {
			t.Fatalf("set attempts for %s: %v", u.id, err)
		}
	}

	rows, err := st.User().ListUnresolvedDue(ctx, now, 15*time.Minute, 24*time.Hour, 1000)
	if err != nil {
		t.Fatalf("ListUnresolvedDue with users at 50 and 10000 attempts: %v", err)
	}
	got := map[models.UserID]bool{}
	for _, r := range rows {
		got[r.PrivyUserID] = true
	}
	for _, u := range users {
		if got[u.id] != u.wantDue {
			t.Errorf("%d attempts, last %s ago: due = %v, want %v (24h cap)", u.attempts, u.age, got[u.id], u.wantDue)
		}
	}
}
