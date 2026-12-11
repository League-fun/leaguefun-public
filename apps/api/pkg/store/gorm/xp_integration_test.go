package gormstore_test

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

type xpFixture struct {
	t  *testing.T
	st store.Store
	db *gorm.DB
}

func newXPFixture(t *testing.T) xpFixture {
	t.Helper()
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN to run the XP ledger tests")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	// One pool per test, closed after it: the package's tests share one server
	// and its connection limit.
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(5)
	t.Cleanup(func() { _ = sqlDB.Close() })
	st := gormstore.NewStoreFromDB(db)
	return xpFixture{t: t, st: st, db: db}
}

func (f xpFixture) user(xp float64) models.UserID {
	f.t.Helper()
	id := models.UserID("did:privy:xp-" + uuid.NewString()[:12])
	if err := f.db.Create(&models.User{PrivyUserID: id, Username: "xp-" + uuid.NewString()[:8], XP: xp}).Error; err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() {
		f.db.Exec("DELETE FROM xp_ledger WHERE user_id = ?", id)
		f.db.Delete(&models.User{}, "privy_user_id = ?", id)
	})
	return id
}

func (f xpFixture) league(mutate func(*models.League)) models.League {
	f.t.Helper()
	mode := models.SettlementModeMerkle
	now := time.Now().UTC()
	league := models.League{
		ID: uuid.New(), Name: "xp-" + uuid.NewString()[:8], LeagueType: "scheduled", EntryFee: 100,
		EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
		SupportedCoins: pgarray.StringArray{"bitcoin"}, DeploymentID: reviewedLocalDeployment,
		SettlementMode: &mode,
	}
	if mutate != nil {
		mutate(&league)
	}
	if err := f.db.Create(&league).Error; err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() {
		f.db.Exec("DELETE FROM league_leaderboards WHERE league_id = ?", league.ID)
		f.db.Delete(&models.League{}, "id = ?", league.ID)
	})
	return league
}

func (f xpFixture) finalize(league models.League, rows ...models.LeagueLeaderboard) error {
	for i := range rows {
		rows[i].LeagueID = league.ID
		rows[i].WalletAddress = fmt.Sprintf("0x%040d", i+1)
		if rows[i].Rank == 0 {
			rows[i].Rank = i + 1
		}
	}
	return f.st.Leaderboard().FinalizeLeague(context.Background(), league, rows)
}

func (f xpFixture) balance(id models.UserID) (xp, ledger float64) {
	f.t.Helper()
	if err := f.db.Model(&models.User{}).Where("privy_user_id = ?", id).Select("xp").Scan(&xp).Error; err != nil {
		f.t.Fatal(err)
	}
	if err := f.db.Model(&models.XPLedgerEntry{}).Where("user_id = ?", id).Select("coalesce(sum(delta), 0)").Scan(&ledger).Error; err != nil {
		f.t.Fatal(err)
	}
	return xp, ledger
}

// award runs the bar sweep and keeps only the notifications for id: the sweep
// covers every user in the shared test database.
func (f xpFixture) award(id models.UserID) ([]models.Notification, error) {
	sent, err := f.st.XP().AwardBarMilestones(context.Background(), time.Now().Add(-time.Hour))
	var mine []models.Notification
	for _, n := range sent {
		if n.UserID == id {
			mine = append(mine, n)
		}
	}
	return mine, err
}

func (f xpFixture) rows(id models.UserID, source models.XPSource) int64 {
	f.t.Helper()
	var n int64
	if err := f.db.Model(&models.XPLedgerEntry{}).Where("user_id = ? AND source = ?", id, source).Count(&n).Error; err != nil {
		f.t.Fatal(err)
	}
	return n
}

// League XP goes through the ledger: users.xp grows by exactly the ledger
// rows, every finisher gets a row, and a banned player gets a zero row.
func TestFinalizeLeagueWritesTheXPLedger(t *testing.T) {
	f := newXPFixture(t)
	winner, loser, banned := f.user(40), f.user(0), f.user(0)
	if err := f.db.Model(&models.User{}).Where("privy_user_id = ?", banned).Update("xp_banned_at", time.Now()).Error; err != nil {
		t.Fatal(err)
	}
	league := f.league(nil)
	if err := f.finalize(league,
		models.LeagueLeaderboard{UserID: winner, LpEarned: 10, Multiplier: 1.5},
		models.LeagueLeaderboard{UserID: loser, LpEarned: -3, Multiplier: 2},
		models.LeagueLeaderboard{UserID: banned, LpEarned: 8},
	); err != nil {
		t.Fatal(err)
	}

	if xp, ledger := f.balance(winner); xp != 55 || ledger != 15 {
		t.Errorf("winner xp = %v, ledger = %v; want 55 (40 before the ledger + 15) and 15", xp, ledger)
	}
	for name, id := range map[string]models.UserID{"loser": loser, "banned": banned} {
		if xp, _ := f.balance(id); xp != 0 {
			t.Errorf("%s xp = %v, want 0", name, xp)
		}
		if n := f.rows(id, models.XPSourceLeague); n != 1 {
			t.Errorf("%s league rows = %d, want 1: the bar counts every finisher", name, n)
		}
	}
	var stored float64
	if err := f.db.Model(&models.LeagueLeaderboard{}).Where("league_id = ? AND user_id = ?", league.ID, winner).Select("multiplier").Scan(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if stored != 1.5 {
		t.Errorf("stored multiplier = %v, want 1.5", stored)
	}

	// A retry hits the leaderboard's unique key and rolls back, ledger included.
	if err := f.finalize(league, models.LeagueLeaderboard{UserID: winner, LpEarned: 10, Multiplier: 1.5}); err == nil {
		t.Fatal("second FinalizeLeague succeeded, want the unique violation")
	}
	if xp, _ := f.balance(winner); xp != 55 {
		t.Errorf("winner xp after retry = %v, want 55", xp)
	}
}

func TestFinalizeLeagueCustomWritesNoLedger(t *testing.T) {
	f := newXPFixture(t)
	player := f.user(0)
	code := "ABCD12"
	league := f.league(func(l *models.League) { l.LeagueType = "custom"; l.EntryCode = &code })
	if err := f.finalize(league, models.LeagueLeaderboard{UserID: player, LpEarned: 10}); err != nil {
		t.Fatal(err)
	}
	if n := f.rows(player, models.XPSourceLeague); n != 0 {
		t.Errorf("custom league wrote %d ledger rows, want 0", n)
	}
}

// The bar pays 50 XP for each 5 completed scheduled public paid leagues, and
// pays every unpaid milestone at once, so a missed run catches up.
func TestAwardBarMilestonesPaysEachMilestoneOnce(t *testing.T) {
	f := newXPFixture(t)
	player := f.user(0)
	code := "ABCD12"
	guild := "123456789012345678"
	notCounted := []func(*models.League){
		func(l *models.League) { l.EntryFee = 0 },
		func(l *models.League) { l.EntryCode = &code },
		func(l *models.League) { l.Unlisted = true },
		func(l *models.League) { l.DiscordGuildID = &guild },
		func(l *models.League) { now := time.Now(); l.CancelledAt = &now },
	}
	for _, mutate := range notCounted {
		if err := f.finalize(f.league(mutate), models.LeagueLeaderboard{UserID: player}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 11; i++ {
		if err := f.finalize(f.league(nil), models.LeagueLeaderboard{UserID: player}); err != nil {
			t.Fatal(err)
		}
	}

	awarded, err := f.award(player)
	if err != nil {
		t.Fatal(err)
	}
	if len(awarded) != 2 || awarded[0].Type != models.NotifXPAwarded ||
		awarded[0].Payload != `{"source":"bar","xp":50,"leagues":5}` ||
		awarded[1].Payload != `{"source":"bar","xp":50,"leagues":10}` {
		t.Fatalf("notifications = %+v, want milestones at 5 and 10 leagues", awarded)
	}
	var stored int64
	if err := f.db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", player, models.NotifXPAwarded).Count(&stored).Error; err != nil {
		t.Fatal(err)
	}
	if stored != 2 {
		t.Errorf("stored notifications = %d, want 2, committed with the XP", stored)
	}
	if xp, ledger := f.balance(player); xp != 100 || ledger != 100 {
		t.Errorf("xp = %v, ledger = %v; want 100 and 100", xp, ledger)
	}

	again, err := f.award(player)
	if err != nil {
		t.Fatal(err)
	}
	if len(again) != 0 {
		t.Errorf("second award paid %+v, want nothing", again)
	}
}

// Two awards that race for one milestone pay it once: the second insert hits
// the unique key and adds nothing to users.xp.
func TestAwardBarMilestonesConcurrentPaysOnce(t *testing.T) {
	f := newXPFixture(t)
	player := f.user(0)
	for i := 0; i < models.BarLeaguesPerMilestone; i++ {
		if err := f.finalize(f.league(nil), models.LeagueLeaderboard{UserID: player}); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = f.award(player)
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if xp, ledger := f.balance(player); xp != models.BarMilestoneXP || ledger != models.BarMilestoneXP {
		t.Errorf("xp = %v, ledger = %v; want one milestone of %v", xp, ledger, models.BarMilestoneXP)
	}
}

// The sweep looks only at players who finished a league inside its window.
func TestAwardBarMilestonesLooksBackOnlyToItsWindow(t *testing.T) {
	f := newXPFixture(t)
	player := f.user(0)
	for i := 0; i < models.BarLeaguesPerMilestone; i++ {
		if err := f.finalize(f.league(nil), models.LeagueLeaderboard{UserID: player}); err != nil {
			t.Fatal(err)
		}
	}
	sent, err := f.st.XP().AwardBarMilestones(context.Background(), time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range sent {
		if n.UserID == player {
			t.Fatalf("a sweep that starts after the player's leagues paid them: %+v", n)
		}
	}
	if awarded, err := f.award(player); err != nil || len(awarded) != 1 {
		t.Fatalf("award inside the window = %+v, %v; want one milestone", awarded, err)
	}
}

// A banned player's milestone is written at 0, so the unban does not pay it.
func TestAwardBarMilestonesSkipsABannedPlayerForGood(t *testing.T) {
	f := newXPFixture(t)
	player := f.user(0)
	for i := 0; i < models.BarLeaguesPerMilestone; i++ {
		if err := f.finalize(f.league(nil), models.LeagueLeaderboard{UserID: player}); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.db.Model(&models.User{}).Where("privy_user_id = ?", player).Update("xp_banned_at", time.Now()).Error; err != nil {
		t.Fatal(err)
	}
	if awarded, err := f.award(player); err != nil || len(awarded) != 0 {
		t.Fatalf("banned award = %+v, %v; want nothing", awarded, err)
	}
	if err := f.db.Model(&models.User{}).Where("privy_user_id = ?", player).Update("xp_banned_at", nil).Error; err != nil {
		t.Fatal(err)
	}
	if awarded, err := f.award(player); err != nil || len(awarded) != 0 {
		t.Fatalf("award after unban = %+v, %v; want nothing", awarded, err)
	}
	if xp, _ := f.balance(player); xp != 0 {
		t.Errorf("xp = %v, want 0", xp)
	}
	if n := f.rows(player, models.XPSourceBar); n != 1 {
		t.Errorf("bar rows = %d, want 1 zero row", n)
	}
}

// XP never goes down: the database refuses a negative ledger row.
func TestXPLedgerRefusesANegativeDelta(t *testing.T) {
	f := newXPFixture(t)
	player := f.user(10)
	err := f.db.Create(&models.XPLedgerEntry{UserID: player, Source: models.XPSourceLeague, RefID: uuid.NewString(), Delta: -1}).Error
	if err == nil {
		t.Fatal("a negative ledger row was written")
	}
}
