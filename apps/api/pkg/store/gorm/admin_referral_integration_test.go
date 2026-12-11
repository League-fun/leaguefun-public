package gormstore_test

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// TestAdminReferralQueries_Integration exercises the admin store
// methods against a REAL Postgres. It covers what unit tests cannot: the
// aggregate SQL (fees_generated numeric reconstruction, the referees_count join,
// COALESCE zero-defaults, ordering), the all-users projection, the windowed
// branches, username lookup, and the influencer-flip + audit write paths.
//
// SELF-CONTAINED: it builds its own principals under a per-run suffix, through
// the real write paths rather than hand-poked columns, so it can join the
// signoff. A test that needs pre-seeded data is a test nobody runs.
//
// Two consequences of sharing a database with whatever else is in it:
//
//   - Per-user assertions are exact, because every figure in a ReferrerStats row
//     is scoped to that user (their credits, their referees, their columns).
//   - ReferralTotals is global, so it is asserted as a DELTA around the inserts
//     rather than an absolute. That holds on any database state, and needs no
//     assumption about clocks or test ordering.
//
// Skipped unless TEST_ADMIN_DSN points at a database migrated by
// `go run ./cmd/migrate` — the dev stack's Postgres qualifies, and
// dev/ci-local.sh points it at the schema-drift job's throwaway instance.
func TestAdminReferralQueries_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_ADMIN_DSN")
	if dsn == "" {
		t.Skip("set TEST_ADMIN_DSN (a cmd/migrate-migrated Postgres) to run the admin referral integration test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ctx := context.Background()

	// One suffix per run keeps usernames unique (findRow matches on them) and
	// lets concurrent or repeated runs coexist in one database.
	sfx := uuid.NewString()[:8]
	uname := func(base string) string { return base + "-" + sfx }
	did := func(base string) models.UserID { return models.UserID("did:privy:admref-" + base + "-" + sfx) }

	aliceDID, bobDID := did("alice"), did("bob")
	carolDID, daveDID := did("carol"), did("dave")
	aliceName, bobName := uname("alice"), uname("bob")
	carolName, daveName := uname("carol"), uname("dave")

	mkUser := func(id models.UserID, name string, referrer *models.UserID) {
		t.Helper()
		if _, err := st.User().Create(ctx, id, name, referrer); err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
	}
	mkUser(aliceDID, aliceName, nil)
	mkUser(bobDID, bobName, nil)
	mkUser(carolDID, carolName, nil)
	mkUser(daveDID, daveName, nil)

	// alice: pro badge AND a referral code, in one atomic claim — the real path
	// that mints a code, so referral_code is generated rather than hard-coded.
	// NOTE the return shape: the string is a DOMAIN ERROR CODE (e.g.
	// "downgrade_not_allowed"), not the referral code. The minted code comes back
	// on the user's ReferralCode field.
	aliceUser, errCode, err := st.User().ClaimBadgeAtomicWithReferralCode(ctx, aliceDID,
		func(models.User) (store.ClaimDecision, error) {
			return store.ClaimDecision{Write: true, Tier: models.BadgeTierPro}, nil
		}, time.Now())
	if err != nil {
		t.Fatalf("ClaimBadgeAtomicWithReferralCode(alice): %v", err)
	}
	if errCode != "" {
		t.Fatalf("ClaimBadgeAtomicWithReferralCode(alice) refused with %q", errCode)
	}
	if aliceUser.ReferralCode == nil || *aliceUser.ReferralCode == "" {
		t.Fatalf("claiming pro must mint a referral code, got %v", aliceUser.ReferralCode)
	}
	aliceCode := *aliceUser.ReferralCode

	// bob: influencer, no badge — the other half of the projection.
	if err := st.Referral().SetInfluencerFlag(ctx, bobDID, true); err != nil {
		t.Fatalf("SetInfluencerFlag(bob): %v", err)
	}

	// Referees exist to drive the referees_count join: 12 for alice, 3 for bob,
	// none for carol or dave.
	for i := range 12 {
		mkUser(did(fmt.Sprintf("ref-a%d", i)), uname(fmt.Sprintf("ref-a%d", i)), &aliceDID)
	}
	for i := range 3 {
		mkUser(did(fmt.Sprintf("ref-b%d", i)), uname(fmt.Sprintf("ref-b%d", i)), &bobDID)
	}

	// referral_credits.league_id is NOT NULL with an FK, so the credits need a
	// real league to hang off.
	now := time.Now()
	// leagues_entry_code_format CHECK is ^[A-Z]{4}[0-9]{2}$, and entry_code has no
	// unique constraint, so a fixed literal is fine across runs.
	entryCode := "ADMN01"
	league, err := st.League().Create(ctx, models.League{
		Name:            "admref-league-" + sfx,
		LeagueType:      "custom",
		EntryCode:       &entryCode,
		SupportedCoins:  []models.CoinID{"bitcoin"},
		EnrollmentStart: now,
		EnrollmentEnd:   now.Add(time.Hour),
		StartTime:       now.Add(time.Hour),
		EndTime:         now.Add(2 * time.Hour),
		DeploymentID:    reviewedLocalDeployment,
	})
	if err != nil {
		t.Fatalf("create league: %v", err)
	}

	// ReferralTotals sums every credit in the database, so bracket the inserts
	// and assert the delta. Absolute figures would only hold on a truncated DB.
	before, err := st.Referral().ReferralTotals(ctx, nil)
	if err != nil {
		t.Fatalf("ReferralTotals (before): %v", err)
	}

	// referral_credits has UNIQUE (league_id, referee_user_id), so every credit in
	// one league needs its own referee. This matters more than it looks:
	// MirrorReferralAccrued treats a unique violation as a replayed chain event
	// and returns nil, so reusing a referee does not fail — it silently drops the
	// credit and the assertions below fail somewhere far away.
	creditN := 0
	credit := func(referrer models.UserID, amount int64, splitBps int) {
		t.Helper()
		refereeDID := did(fmt.Sprintf("cred-ref%d", creditN))
		mkUser(refereeDID, uname(fmt.Sprintf("cred-ref%d", creditN)), nil)
		creditN++
		if err := st.Referral().MirrorReferralAccrued(ctx, models.ReferralCredit{
			LeagueID:       league.ID,
			RefereeUserID:  refereeDID,
			ReferrerUserID: referrer,
			AmountUSDT:     amount,
			SplitBps:       splitBps,
		}); err != nil {
			t.Fatalf("MirrorReferralAccrued(%s, %d, %d): %v", referrer, amount, splitBps, err)
		}
	}
	// alice: 2 × round(300 × 10000 / 3000) = 2 × 1000 = 2000 generated, 600 accrued.
	credit(aliceDID, 300, 3000)
	credit(aliceDID, 300, 3000)
	// bob: round(500 × 10000 / 5000) = 1000 generated, 500 accrued.
	credit(bobDID, 500, 5000)
	// dave: split_bps = 0 — real testnet rows look like this, and the mirror
	// writes SplitBps 0 by design. NULLIF must drop it from the reconstruction
	// instead of dividing by zero, so it contributes 0 to fees_generated while
	// still counting in the plain SUM(amount_usdt).
	credit(daveDID, 400, 0)

	// alice claims part of her pending balance, so pending and claimed are
	// distinct non-zero values and the projection cannot pass by reading one
	// column twice. 600 accrued − 250 claimed = 350 pending.
	if err := st.Referral().MirrorReferralClaimed(ctx, models.ReferralClaim{
		ReferrerUserID: aliceDID,
		AmountUSDT:     250,
		TxHash:         "0xadmref" + sfx,
		LogIndex:       0,
		BlockNumber:    1,
	}); err != nil {
		t.Fatalf("MirrorReferralClaimed(alice): %v", err)
	}

	// ── ReferralTotals (delta) ───────────────────────────────────────────
	after, err := st.Referral().ReferralTotals(ctx, nil)
	if err != nil {
		t.Fatalf("ReferralTotals (after): %v", err)
	}
	if got, want := after.TotalFeesGenerated-before.TotalFeesGenerated, int64(3000); got != want {
		t.Errorf("TotalFeesGenerated delta = %d, want %d (alice 2000 + bob 1000 + dave 0)", got, want)
	}
	if got, want := after.TotalPaidOutInSplits-before.TotalPaidOutInSplits, int64(1500); got != want {
		t.Errorf("TotalPaidOutInSplits delta = %d, want %d (300+300+500+400 — dave's zero-split credit counts in the plain SUM even though it is excluded from fees_generated)", got, want)
	}

	// ── ListReferrerStats, all-time ──────────────────────────────────────
	rows, err := st.Referral().ListReferrerStats(ctx, nil)
	if err != nil {
		t.Fatalf("ListReferrerStats: %v", err)
	}

	// carol has no referral_code but must still APPEAR (every user is listed so
	// admins can promote anyone). Her code projects as "" via COALESCE, never NULL,
	// with zeroed referral stats.
	c := findRow(t, rows, carolName)
	if c.ReferralCode != "" {
		t.Errorf("carol.ReferralCode = %q, want \"\" (no code yet)", c.ReferralCode)
	}
	if c.IsInfluencerReferrer {
		t.Errorf("carol.IsInfluencerReferrer = true, want false (not promoted)")
	}
	if c.FeesGenerated != 0 || c.FeesPending != 0 || c.FeesClaimed != 0 || c.RefereesCount != 0 {
		t.Errorf("carol stats = gen %d/pend %d/claim %d/referees %d, want all 0",
			c.FeesGenerated, c.FeesPending, c.FeesClaimed, c.RefereesCount)
	}

	a := findRow(t, rows, aliceName)
	if a.ReferralCode != aliceCode {
		t.Errorf("alice.ReferralCode = %q, want %q (the code the claim minted)", a.ReferralCode, aliceCode)
	}
	if a.IsInfluencerReferrer {
		t.Errorf("alice.IsInfluencerReferrer = true, want false")
	}
	if a.RefereesCount != 12 {
		t.Errorf("alice.RefereesCount = %d, want 12", a.RefereesCount)
	}
	if a.FeesGenerated != 2000 {
		t.Errorf("alice.FeesGenerated = %d, want 2000 (2×round(300×10000/3000))", a.FeesGenerated)
	}
	if a.FeesPending != 350 || a.FeesClaimed != 250 {
		t.Errorf("alice fees pending/claimed = %d/%d, want 350/250 (600 accrued − 250 claimed)", a.FeesPending, a.FeesClaimed)
	}
	if a.ClaimedBadge == nil || *a.ClaimedBadge != models.BadgeTierPro {
		t.Errorf("alice.ClaimedBadge = %v, want pro (needed for live split derivation)", a.ClaimedBadge)
	}

	b := findRow(t, rows, bobName)
	if !b.IsInfluencerReferrer {
		t.Errorf("bob.IsInfluencerReferrer = false, want true")
	}
	if b.RefereesCount != 3 {
		t.Errorf("bob.RefereesCount = %d, want 3", b.RefereesCount)
	}
	if b.FeesGenerated != 1000 {
		t.Errorf("bob.FeesGenerated = %d, want 1000 (round(500×10000/5000))", b.FeesGenerated)
	}
	if b.FeesPending != 500 || b.FeesClaimed != 0 {
		t.Errorf("bob fees pending/claimed = %d/%d, want 500/0", b.FeesPending, b.FeesClaimed)
	}

	// Ordering is fees_generated DESC, so alice (2000) precedes bob (1000).
	// Asserted as relative position: other users in the database may sort
	// between them, but never invert them.
	aliceIdx, bobIdx := indexOf(rows, aliceName), indexOf(rows, bobName)
	if aliceIdx == -1 || bobIdx == -1 || aliceIdx >= bobIdx {
		t.Errorf("ordering wrong: aliceIdx=%d bobIdx=%d (want alice before bob)", aliceIdx, bobIdx)
	}

	// dave's only credit has split_bps=0: NULLIF drops it, COALESCE resolves
	// fees_generated to 0, and the query returns cleanly instead of dividing by
	// zero.
	d := findRow(t, rows, daveName)
	if d.FeesGenerated != 0 {
		t.Errorf("dave.FeesGenerated = %d, want 0 (its only credit is split_bps=0)", d.FeesGenerated)
	}

	// ── ListReferrerStats, windowed ──────────────────────────────────────
	// A `since` in the future must empty every windowed aggregate while leaving
	// the non-windowed columns alone. This covers the CASE WHEN branches the
	// all-time call above never reaches.
	future := time.Now().Add(24 * time.Hour)
	wrows, err := st.Referral().ListReferrerStats(ctx, &future)
	if err != nil {
		t.Fatalf("ListReferrerStats(since=future): %v", err)
	}
	wa := findRow(t, wrows, aliceName)
	if wa.FeesGenerated != 0 || wa.RefereesCount != 0 || wa.FeesClaimed != 0 {
		t.Errorf("alice windowed = gen %d/referees %d/claimed %d, want all 0 (window excludes everything)",
			wa.FeesGenerated, wa.RefereesCount, wa.FeesClaimed)
	}
	// referees_count_total and fees_pending are NOT windowed — they must survive.
	if wa.RefereesCountTotal != 12 {
		t.Errorf("alice windowed RefereesCountTotal = %d, want 12 (this column is never windowed)", wa.RefereesCountTotal)
	}
	if wa.FeesPending != 350 {
		t.Errorf("alice windowed FeesPending = %d, want 350 (reads users.referral_earnings_pending, never windowed)", wa.FeesPending)
	}

	// ── GetByUsername ────────────────────────────────────────────────────
	u, err := st.User().GetByUsername(ctx, aliceName)
	if err != nil {
		t.Fatalf("GetByUsername(%s): %v", aliceName, err)
	}
	if u.PrivyUserID != aliceDID {
		t.Errorf("GetByUsername(%s).PrivyUserID = %q, want %q", aliceName, u.PrivyUserID, aliceDID)
	}
	if _, err := st.User().GetByUsername(ctx, "nobody-zzz-404-"+sfx); err == nil || !st.IsErrNotFound(err) {
		t.Errorf("GetByUsername(missing) err = %v, want IsErrNotFound", err)
	}

	// ── SetInfluencerFlag write path ─────────────────────────────────────
	if err := st.Referral().SetInfluencerFlag(ctx, aliceDID, true); err != nil {
		t.Fatalf("SetInfluencerFlag: %v", err)
	}
	flipped, err := st.User().GetByPrivyID(ctx, aliceDID)
	if err != nil {
		t.Fatalf("GetByPrivyID after flip: %v", err)
	}
	if !flipped.IsInfluencerReferrer {
		t.Errorf("after SetInfluencerFlag(true), alice.IsInfluencerReferrer = false, want true")
	}

	// ── AdminAudit insert ────────────────────────────────────────────────
	detail := "is_influencer=true"
	if err := st.AdminAudit().Insert(ctx, models.AdminAuditLog{
		AdminName:      "integration-test",
		Action:         "set_influencer",
		TargetUserID:   &aliceDID,
		TargetUsername: &aliceName,
		Detail:         &detail,
	}); err != nil {
		t.Fatalf("AdminAudit().Insert: %v", err)
	}
}

func findRow(t *testing.T, rows []store.ReferrerStats, username string) store.ReferrerStats {
	t.Helper()
	for _, r := range rows {
		if r.Username == username {
			return r
		}
	}
	t.Fatalf("referrer %q not found in ListReferrerStats result", username)
	return store.ReferrerStats{}
}

func indexOf(rows []store.ReferrerStats, username string) int {
	for i, r := range rows {
		if r.Username == username {
			return i
		}
	}
	return -1
}
