package gormstore_test

import (
	"bytes"
	"context"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Every test here inserts the row the order must reject first. Without a tie
// break the result depends on how the Sort node leaves tied rows, which no
// PostgreSQL release promises. On these small inputs it keeps a sequential
// scan's insertion order, so the query returns that row and the test fails.

// tieStore closes its pools, because every suite in ci-local shares one server
// and its connection limit.
func tieStore(t *testing.T) (store.Store, *gorm.DB) {
	t.Helper()
	st, db := openConfirmStore(t)
	t.Cleanup(func() {
		for _, pool := range []*gorm.DB{st.(interface{ Gorm() *gorm.DB }).Gorm(), db} {
			if sqlDB, err := pool.DB(); err == nil {
				_ = sqlDB.Close()
			}
		}
	})
	return st, db
}

// withSeqScan runs fn with index scans off. An index that leads with the tie
// columns returns them in order, and that hides a missing tie break.
func withSeqScan(t *testing.T, st store.Store, fn func(store.Store)) {
	t.Helper()
	err := st.WithTx(context.Background(), func(tx store.Store) error {
		err := tx.(interface{ Gorm() *gorm.DB }).Gorm().Exec(`SELECT set_config('enable_indexscan', 'off', true),
			set_config('enable_indexonlyscan', 'off', true), set_config('enable_bitmapscan', 'off', true)`).Error
		if err != nil {
			return err
		}
		fn(tx)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func tieLeague(t *testing.T, st store.Store, db *gorm.DB, wave *uuid.UUID, enrollmentStart time.Time) models.League {
	t.Helper()
	code := nextEntryCode()
	league, err := st.League().Create(context.Background(), models.League{
		Name: "tie-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: pgarray.StringArray{"bitcoin"}, DeploymentID: reviewedLocalDeployment, WaveID: wave,
		EnrollmentStart: enrollmentStart, EnrollmentEnd: enrollmentStart.Add(time.Hour),
		StartTime: enrollmentStart.Add(time.Hour), EndTime: enrollmentStart.Add(2 * time.Hour),
	})
	if err != nil {
		t.Fatalf("create league: %v", err)
	}
	t.Cleanup(func() {
		if err := db.Delete(&models.League{}, "id = ?", league.ID).Error; err != nil {
			t.Logf("cleanup league %s: %v", league.ID, err)
		}
	})
	return league
}

// tieUsers creates one user per label. The label ends the id, and the rest of
// the id is shared, so the labels set the sort order of the ids.
func tieUsers(t *testing.T, st store.Store, db *gorm.DB, labels ...string) []models.UserID {
	t.Helper()
	run := uuid.NewString()
	users := make([]models.UserID, 0, len(labels))
	for _, label := range labels {
		user := models.UserID("did:privy:tie-" + run + "-" + label)
		if _, err := st.User().Create(context.Background(), user, "tie-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatalf("create user: %v", err)
		}
		users = append(users, user)
	}
	t.Cleanup(func() {
		if err := db.Delete(&models.User{}, "privy_user_id IN ?", users).Error; err != nil {
			t.Logf("cleanup users: %v", err)
		}
	})
	return users
}

// tieID is a random id whose first byte sets its sort order.
func tieID(first byte) uuid.UUID {
	id := uuid.New()
	id[0] = first
	return id
}

func tieParticipant(leagueID models.LeagueID, user models.UserID, wallet string, joinedAt time.Time) models.LeagueParticipant {
	return models.LeagueParticipant{
		LeagueID: leagueID, UserID: user, Captain: "btc", Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"},
		WalletAddress: wallet, JoinedAt: joinedAt, SwapEvents: "[]", ShortCoins: pgarray.StringArray{},
	}
}

// One Privy sync stamps every wallet with one instant, and the first wallet
// is the signed referrer payee.
func TestVerifiedChainWalletsBreaksAnObservedTieByAddress_Integration(t *testing.T) {
	st, db := tieStore(t)
	user := tieUsers(t, st, db, "a")[0]
	at := time.Now().UTC().Truncate(time.Microsecond)
	high := bytes.Repeat([]byte{0xee}, 32)
	low := bytes.Repeat([]byte{0x11}, 32)
	for _, address := range [][]byte{high, low} {
		if err := db.Create(&models.UserChainWallet{
			UserID: user, Family: 2, AddressBytes: address, Provenance: "legacy", OwnershipVerifiedAt: &at, FirstObservedAt: at,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { db.Exec("DELETE FROM user_chain_wallets WHERE user_id = ?", user) })

	var wallets [][]byte
	withSeqScan(t, st, func(tx store.Store) {
		var err error
		wallets, err = tx.(interface {
			VerifiedChainWallets(context.Context, models.UserID, uint8) ([][]byte, error)
		}).VerifiedChainWallets(context.Background(), user, 2)
		if err != nil {
			t.Fatal(err)
		}
	})
	if len(wallets) != 2 || !bytes.Equal(wallets[0], low) || !bytes.Equal(wallets[1], high) {
		t.Fatalf("wallets = %x, want %x then %x", wallets, low, high)
	}
}

// match_time follows round_number only while the cadence holds, and
// MatchmakingInterval can change across a restart.
func TestGetLatestByLeagueReadsTheHighestRound_Integration(t *testing.T) {
	st, db := tieStore(t)
	league := tieLeague(t, st, db, nil, time.Now())
	at := time.Now().UTC().Truncate(time.Microsecond)
	for _, match := range []models.Match{
		{LeagueID: league.ID, RoundNumber: 1, MatchTime: at.Add(time.Hour)},
		{LeagueID: league.ID, RoundNumber: 2, MatchTime: at},
	} {
		if err := db.Create(&match).Error; err != nil {
			t.Fatal(err)
		}
	}

	latest, err := st.Match().GetLatestByLeague(context.Background(), league.ID)
	if err != nil {
		t.Fatal(err)
	}
	if latest.RoundNumber != 2 {
		t.Fatalf("latest round = %d, want 2", latest.RoundNumber)
	}
}

// The wallet key matches the bytewise sort that scheduler/distribution.go gives
// the chain, and bps follow row order within a tie. "0xa-c" and "0xab" swap
// under en_US.utf8, and "0xC" and "0xab" swap without LOWER. user_id completes
// the order because Solana allows a repeated wallet; "c-d" and "cc" swap under
// en_US.utf8 in the same way.
func TestLeaderboardBreaksARankTieByWalletThenUser_Integration(t *testing.T) {
	st, db := tieStore(t)
	league := tieLeague(t, st, db, nil, time.Now())
	users := tieUsers(t, st, db, "a", "b", "c-d", "cc")
	for _, row := range []struct {
		user   models.UserID
		wallet string
	}{
		{users[3], "0xC"}, {users[2], "0xC"}, {users[1], "0xab"}, {users[0], "0xA-c"},
	} {
		if err := db.Create(&models.LeagueLeaderboard{LeagueID: league.ID, UserID: row.user, WalletAddress: row.wallet, Rank: 1}).Error; err != nil {
			t.Fatal(err)
		}
	}

	rows, err := st.Leaderboard().GetByLeagueID(context.Background(), league.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(users) {
		t.Fatalf("rows = %+v", rows)
	}
	for i, user := range users {
		if rows[i].UserID != user {
			t.Fatalf("row %d = %s (%s), want %s", i, rows[i].UserID, rows[i].WalletAddress, user)
		}
	}
}

// Live preview bps follow this order within an LP tie, and the last members of
// a tie take the extra basis point. The order must match the leaderboard's, or
// a preview and its payout differ by 1 bps. The wallets run against the user
// ids so that an order by user_id fails.
func TestListByLeagueOrdersByWalletThenUser_Integration(t *testing.T) {
	st, db := tieStore(t)
	league := tieLeague(t, st, db, nil, time.Now())
	users := tieUsers(t, st, db, "a-c", "ab", "c", "d")
	at := time.Now().UTC()
	for _, row := range []struct {
		user   models.UserID
		wallet string
	}{
		{users[1], "0xC"}, {users[0], "0xC"}, {users[2], "0xab"}, {users[3], "0xA-c"},
	} {
		if err := st.LeagueParticipant().Create(context.Background(), tieParticipant(league.ID, row.user, row.wallet, at)); err != nil {
			t.Fatal(err)
		}
	}

	rows, err := st.LeagueParticipant().ListByLeague(context.Background(), league.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := []models.UserID{users[3], users[2], users[0], users[1]}
	if len(rows) != len(want) {
		t.Fatalf("rows = %+v", rows)
	}
	for i, user := range want {
		if rows[i].UserID != user {
			t.Fatalf("row %d = %s (%s), want %s", i, rows[i].UserID, rows[i].WalletAddress, user)
		}
	}
}

func TestLeagueApplicationOfBreaksACreatedTieByID_Integration(t *testing.T) {
	st, db := tieStore(t)
	league := tieLeague(t, st, db, nil, time.Now())
	user := tieUsers(t, st, db, "a")[0]
	at := time.Now().UTC().Truncate(time.Microsecond)
	newest := tieID(0xf0)
	for _, id := range []uuid.UUID{tieID(0x00), newest} {
		if err := db.Create(&models.LeagueApplication{
			ID: id, DeploymentID: reviewedLocalDeployment, LeagueID: league.ID, WalletAddress: id.String(), UserID: user,
			ApplicationID: bytes.Repeat([]byte{id[0]}, 32), VoucherExpiresAt: at, CreatedAt: at,
		}).Error; err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { db.Exec("DELETE FROM league_applications WHERE league_id = ?", league.ID) })

	application, err := st.(interface {
		LeagueApplicationOf(context.Context, models.LeagueID, models.UserID) (models.LeagueApplication, error)
	}).LeagueApplicationOf(context.Background(), league.ID, user)
	if err != nil {
		t.Fatal(err)
	}
	if application.ID != newest {
		t.Fatalf("application = %s, want %s", application.ID, newest)
	}
}

// The chosen wallet is a referrer fallback in a voucher.
func TestLatestParticipantWalletBreaksAJoinTieByLeague_Integration(t *testing.T) {
	st, db := tieStore(t)
	first, second := tieLeague(t, st, db, nil, time.Now()), tieLeague(t, st, db, nil, time.Now())
	if bytes.Compare(first.ID[:], second.ID[:]) > 0 {
		first, second = second, first
	}
	user := tieUsers(t, st, db, "a")[0]
	at := time.Now().UTC().Truncate(time.Microsecond)
	for _, row := range []models.LeagueParticipant{
		tieParticipant(second.ID, user, "0xsecond", at),
		tieParticipant(first.ID, user, "0xfirst", at),
	} {
		if err := st.LeagueParticipant().Create(context.Background(), row); err != nil {
			t.Fatal(err)
		}
	}

	wallet, err := st.User().LatestParticipantWallet(context.Background(), user)
	if err != nil {
		t.Fatal(err)
	}
	if wallet != "0xfirst" {
		t.Fatalf("wallet = %q, want the wallet of the lower league id", wallet)
	}
}

// WalkStreak stops at a position in this list, so waves with one start must
// not swap. Hash aggregation returns waves in hash order, so twelve waves make
// an ascending result by chance about 1 in 479 million.
func TestWavesBreakAStartTieByWave_Integration(t *testing.T) {
	st, db := tieStore(t)
	at := time.Now().Add(-time.Hour).UTC().Truncate(time.Microsecond)
	want := make([]uuid.UUID, 0, 12)
	seeded := make(map[uuid.UUID]bool, 12)
	for first := byte(0x10); first <= 0xc0; first += 0x10 {
		wave := tieID(first)
		want, seeded[wave] = append(want, wave), true
		tieLeague(t, st, db, &wave, at)
	}

	waves, err := st.League().ListWavesAfterEnrollmentStart(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var got []uuid.UUID
	for _, wave := range waves {
		if seeded[wave.WaveID] {
			got = append(got, wave.WaveID)
		}
	}
	if !slices.Equal(got, want) {
		t.Fatalf("waves = %v, want %v", got, want)
	}
}
