package main

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type gateFixture struct {
	st     store.Store
	league models.League
	users  []models.UserID
}

func newGateFixture(t *testing.T, st store.Store, db *gorm.DB) gateFixture {
	t.Helper()
	ctx := context.Background()
	deployment, _ := solanaTestDeployment(t, st, "gate")
	code := "GATE12"
	start := time.Now().Add(-time.Hour)
	league, err := st.League().Create(ctx, models.League{
		Name: "gate-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: start.Add(-time.Hour), EnrollmentEnd: start,
		StartTime: start, EndTime: start.Add(10 * MatchmakingInterval), DeploymentID: deployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	users := make([]models.UserID, 4)
	for i := range users {
		users[i] = models.UserID("did:privy:gate-" + uuid.NewString())
		if _, err := st.User().Create(ctx, users[i], "gt-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM leagues WHERE id = ?", league.ID)
		db.Exec("DELETE FROM users WHERE privy_user_id IN ?", users)
	})
	return gateFixture{st: st, league: league, users: users}
}

// addMatch writes a head-to-head match with a NULL is_automatic_win. A nil
// points leaves the match unresolved.
func (f gateFixture) addMatch(t *testing.T, round int, a, b models.UserID, points *float32) {
	t.Helper()
	rows := make([]models.MatchParticipant, 0, 2)
	for _, user := range []models.UserID{a, b} {
		rows = append(rows, models.MatchParticipant{
			UserID: user, LeagueID: f.league.ID, RoundNumber: round, Captain: "btc",
			Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"}, ShortCoins: pgarray.StringArray{}, Points: points,
		})
	}
	match := models.Match{LeagueID: f.league.ID, RoundNumber: round, MatchTime: roundMatchTime(f.league, round)}
	if _, err := f.st.Match().CreateWithParticipants(context.Background(), match, rows); err != nil {
		t.Fatal(err)
	}
}

func (f gateFixture) wantNext(t *testing.T, want int) {
	t.Helper()
	got, err := newRoundNumber(context.Background(), f.st, f.league)
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("newRoundNumber = %d, want %d", got, want)
	}
}

// resolveRound writes points and the flag in separate statements, so a failure
// between them leaves points set and a NULL flag, and no later pass repairs it.
func TestNextRoundGatesOnPointsNotTheFlag_Integration(t *testing.T) {
	st, db := tieBreakStore(t)
	scored := float32(1)

	t.Run("a scored match with a NULL flag does not stop the next round", func(t *testing.T) {
		f := newGateFixture(t, st, db)
		f.addMatch(t, 1, f.users[0], f.users[1], &scored)
		f.wantNext(t, 2)
	})
	t.Run("an unresolved match in the round stops the next round", func(t *testing.T) {
		f := newGateFixture(t, st, db)
		f.addMatch(t, 1, f.users[0], f.users[1], &scored)
		f.addMatch(t, 1, f.users[2], f.users[3], nil)
		f.wantNext(t, 0)
	})
	t.Run("an unresolved earlier round stops the next round", func(t *testing.T) {
		f := newGateFixture(t, st, db)
		f.addMatch(t, 1, f.users[0], f.users[1], nil)
		f.addMatch(t, 2, f.users[0], f.users[1], &scored)
		f.wantNext(t, 0)
	})
}
