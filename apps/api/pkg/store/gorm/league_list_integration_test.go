package gormstore_test

import (
	"context"
	"fmt"
	"math/big"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func TestListOmitsUnlisted(t *testing.T) {
	st, db, ctx := leagueListTestStore(t)
	listed := createListTestLeague(t, db, "listed", false, nil, nil)
	unlisted := createListTestLeague(t, db, "unlisted", true, nil, nil)

	got, err := st.League().List(ctx, store.LeagueFilter{Name: "list-exclusion-"}, &models.User{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != listed.ID {
		t.Fatalf("List returned %v, want only %s and not %s", leagueIDs(got), listed.ID, unlisted.ID)
	}
	operator, err := st.League().List(ctx, store.LeagueFilter{Name: "list-exclusion-"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(operator) != 2 {
		t.Fatalf("operator List returned %v, want %s and %s", leagueIDs(operator), listed.ID, unlisted.ID)
	}
}

func TestListShowsUnlistedToParticipantAndCreator(t *testing.T) {
	st, db, ctx := leagueListTestStore(t)
	participantID := models.UserID("did:privy:unlisted-member-" + uuid.NewString())
	creatorID := models.UserID("did:privy:unlisted-creator-" + uuid.NewString())
	outsiderID := models.UserID("did:privy:unlisted-outsider-" + uuid.NewString())
	for _, id := range []models.UserID{participantID, creatorID, outsiderID} {
		if err := db.Create(&models.User{PrivyUserID: id, Username: string(id)}).Error; err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Delete(&models.User{}, "privy_user_id = ?", id) })
	}
	active := createListTestLeague(t, db, "unlisted-active", true, nil, nil)
	ended := createListTestLeague(t, db, "unlisted-ended", true, nil, nil)
	if err := db.Model(&models.League{}).Where("id = ?", active.ID).Update("creator_user_id", creatorID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Model(&models.League{}).Where("id = ?", ended.ID).Updates(map[string]any{
		"end_time": time.Now().Add(-time.Hour), "creator_user_id": creatorID,
	}).Error; err != nil {
		t.Fatal(err)
	}
	for _, leagueID := range []models.LeagueID{active.ID, ended.ID} {
		if err := db.Create(&models.LeagueParticipant{
			LeagueID: leagueID, UserID: participantID, Captain: "bitcoin", Players: []string{},
			ShortCoins: []string{}, WalletAddress: "0x0",
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	list := func(filter store.LeagueFilter, viewer models.UserID) map[models.LeagueID]bool {
		t.Helper()
		rows, err := st.League().List(ctx, filter, &models.User{PrivyUserID: viewer})
		if err != nil {
			t.Fatal(err)
		}
		out := make(map[models.LeagueID]bool, len(rows))
		for _, row := range rows {
			out[row.ID] = true
		}
		return out
	}
	prefix := "list-exclusion-unlisted-"
	activeFilter := store.LeagueFilter{Name: prefix, Active: func() *bool { value := true; return &value }()}
	if got := list(activeFilter, participantID); !got[active.ID] {
		t.Fatalf("participant active list = %v, want %s", got, active.ID)
	}
	if got := list(store.LeagueFilter{Name: prefix, EndedJoinedOnly: true}, participantID); !got[active.ID] || !got[ended.ID] {
		t.Fatalf("participant joined list = %v, want active and ended", got)
	}
	if got := list(activeFilter, creatorID); !got[active.ID] {
		t.Fatalf("creator active list = %v, want %s", got, active.ID)
	}
	if got := list(store.LeagueFilter{Name: prefix}, outsiderID); len(got) != 0 {
		t.Fatalf("outsider list = %v, want no unlisted leagues", got)
	}
}

func TestDetailOpensUnlisted(t *testing.T) {
	st, db, ctx := leagueListTestStore(t)
	unlisted := createListTestLeague(t, db, "detail", true, nil, nil)

	got, err := st.League().GetByID(ctx, unlisted.ID, &models.User{})
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != unlisted.ID {
		t.Fatalf("GetByID returned %s, want %s", got.ID, unlisted.ID)
	}
}

func TestXPCountsGatedLeague(t *testing.T) {
	st, db, ctx := leagueListTestStore(t)
	guildID := "123456789012345678"
	league := createListTestLeague(t, db, "xp-gated", false, &guildID, nil)
	userID := models.UserID("did:privy:xp-gated-" + uuid.NewString())
	if err := db.Create(&models.User{PrivyUserID: userID, Username: "xp-gated"}).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Delete(&models.User{}, "privy_user_id = ?", userID) })
	row := models.LeagueLeaderboard{LeagueID: league.ID, UserID: userID, Rank: 1, WalletAddress: "0x1", LpEarned: 12}
	if err := st.Leaderboard().FinalizeLeague(ctx, league, []models.LeagueLeaderboard{row}); err != nil {
		t.Fatal(err)
	}
	var user models.User
	if err := db.First(&user, "privy_user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	if user.XP != 12 {
		t.Fatalf("XP = %v, want 12", user.XP)
	}
}

func leagueListTestStore(t *testing.T) (store.Store, *gorm.DB, context.Context) {
	t.Helper()
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN to run league exclusion tests")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	closeStoreTestDB(t, db)
	return st, db, context.Background()
}

func createListTestLeague(t *testing.T, db *gorm.DB, suffix string, unlisted bool, guildID *string, waveID *uuid.UUID) models.League {
	t.Helper()
	now := time.Now().UTC()
	league := models.League{
		Name: "list-exclusion-" + suffix + "-" + uuid.NewString()[:8], LeagueType: "scheduled",
		EnrollmentStart: now.Add(-2 * time.Hour), EnrollmentEnd: now.Add(-time.Hour),
		StartTime: now.Add(-time.Hour), EndTime: now.Add(time.Hour), SupportedCoins: []models.CoinID{"bitcoin"},
		DeploymentID: reviewedLocalDeployment, DiscordGuildID: guildID, Unlisted: unlisted, WaveID: waveID,
	}
	if guildID != nil {
		mode := models.SettlementModeMerkle
		league.SettlementMode = &mode
	}
	if err := db.Create(&league).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM league_leaderboards WHERE league_id = ?", league.ID)
		db.Delete(&models.League{}, "id = ?", league.ID)
	})
	return league
}

func leagueIDs(leagues []models.League) []string {
	ids := make([]string, len(leagues))
	for i := range leagues {
		ids[i] = fmt.Sprint(leagues[i].ID)
	}
	return ids
}

// EndedJoinedOnly keeps a live league for everyone and an ended league only for
// a viewer who joined it. The web dashboard drops the others, so the API must
// not send them.
func TestListEndedJoinedOnly_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN (a cmd/migrate-migrated Postgres) to run the league list store test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	closeStoreTestDB(t, st.(interface{ Gorm() *gorm.DB }).Gorm())
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	closeStoreTestDB(t, db)
	ctx := context.Background()
	proxy := uuid.New()
	registration, err := chainidentity.EVMRegistration(big.NewInt(84532), append(proxy[:], 9, 9, 9, 9))
	if err != nil {
		t.Fatal(err)
	}
	registrar := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	})
	if err := registrar.RegisterChainDeployment(ctx, registration); err != nil {
		t.Fatal(err)
	}
	prefix := "endedjoined-" + uuid.NewString()[:8]

	mk := func(name string, end time.Time) models.League {
		t.Helper()
		start := end.Add(-time.Hour)
		l, err := st.League().Create(ctx, models.League{
			Name:            prefix + "-" + name,
			LeagueType:      "scheduled",
			SupportedCoins:  []models.CoinID{"bitcoin"},
			EnrollmentStart: start.Add(-time.Hour),
			EnrollmentEnd:   start,
			StartTime:       start,
			EndTime:         end,
			DeploymentID:    string(registration.Identity.ID),
			NativeLeagueReference: func() []byte {
				reference := uuid.New()
				return append(reference[:], reference[:]...)
			}(),
		})
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		t.Cleanup(func() {
			db.Exec("DELETE FROM league_participants WHERE league_id = ?", l.ID)
			db.Delete(&models.League{}, "id = ?", l.ID)
		})
		return l
	}
	now := time.Now()
	live := mk("live", now.Add(time.Hour))
	endedJoined := mk("ended-joined", now.Add(-time.Hour))
	mk("ended-other", now.Add(-time.Hour))

	did := models.UserID("did:privy:" + prefix)
	if err := db.Create(&models.User{PrivyUserID: did, Username: prefix}).Error; err != nil {
		t.Fatalf("create user: %v", err)
	}
	t.Cleanup(func() { db.Exec("DELETE FROM users WHERE privy_user_id = ?", did) })
	if err := db.Exec(
		"INSERT INTO league_participants (league_id, user_id, captain, players, wallet_address) VALUES (?, ?, 'bitcoin', '{}', '0x0')",
		endedJoined.ID, did,
	).Error; err != nil {
		t.Fatalf("join: %v", err)
	}

	ids := func(viewer *models.User) map[models.LeagueID]bool {
		t.Helper()
		got, err := st.League().List(ctx, store.LeagueFilter{Name: prefix, EndedJoinedOnly: true}, viewer)
		if err != nil {
			t.Fatalf("List: %v", err)
		}
		out := make(map[models.LeagueID]bool, len(got))
		for _, l := range got {
			out[l.ID] = true
		}
		return out
	}

	member := ids(&models.User{PrivyUserID: did})
	if len(member) != 2 || !member[live.ID] || !member[endedJoined.ID] {
		t.Errorf("member sees %v, want the live league and the ended one they joined", member)
	}
	anon := ids(&models.User{PrivyUserID: ""})
	if len(anon) != 1 || !anon[live.ID] {
		t.Errorf("anonymous viewer sees %v, want only the live league", anon)
	}
}
