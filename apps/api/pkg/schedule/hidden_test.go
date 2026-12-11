package schedule

import (
	"fmt"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// seedHidden writes one scheduled league in the given visibility state.
func seedHidden(t *testing.T, db *gorm.DB, name string, hidden bool, start time.Time) models.League {
	t.Helper()
	l := models.League{
		Name:            name,
		EnrollmentStart: start,
		EnrollmentEnd:   start.Add(6 * time.Hour),
		StartTime:       start.Add(6 * time.Hour),
		EndTime:         start.Add(30 * time.Hour),
		EntryFee:        500,
		SupportedCoins:  []string{"bitcoin", "ethereum", "solana"},
		LeagueType:      "scheduled",
		PrizePool:       "0",
		Hidden:          hidden,
	}
	// The scratch database registers no deployment; see censusScratch.
	if err := db.Omit("DeploymentID").Create(&l).Error; err != nil {
		t.Fatalf("seed %q: %v", name, err)
	}
	return l
}

func contains(leagues []models.League, id uuid.UUID) bool {
	for _, l := range leagues {
		if l.ID == id {
			return true
		}
	}
	return false
}

// A hidden league is absent from a player's list and present on the operator's
// read. visibility() already treats a nil user as the trusted-internal path.
func TestHidden_IsGoneForAPlayerAndVisibleToTheOperator(t *testing.T) {
	db, s := scheduleEnv(t)

	shown := seedHidden(t, db, "probe-shown-"+uuid.NewString()[:8], false, time.Now().Add(-time.Hour).UTC())
	gone := seedHidden(t, db, "probe-hidden-"+uuid.NewString()[:8], true, time.Now().Add(-time.Hour).UTC())

	player := &models.User{PrivyUserID: "did:privy:probe"}
	asPlayer, err := s.League().List(t.Context(), store.LeagueFilter{LeagueType: "scheduled"}, player)
	if err != nil {
		t.Fatalf("list as player: %v", err)
	}
	if contains(asPlayer, gone.ID) {
		t.Error("a player saw a hidden league")
	}
	if !contains(asPlayer, shown.ID) {
		t.Error("a player lost a league that is not hidden")
	}

	asOperator, err := s.League().List(t.Context(), store.LeagueFilter{LeagueType: "scheduled"}, nil)
	if err != nil {
		t.Fatalf("list as operator: %v", err)
	}
	if !contains(asOperator, gone.ID) {
		t.Error("the operator cannot see a hidden league; nil is the trusted-internal path")
	}
}

// The money path must ignore the flag entirely. A hidden league with
// participants still resolves, distributes and pays; filtering it out would
// strand real funds, which is a worse failure than the one `hidden` fixes.
//
// The first version of this test seeded a hidden league with NO participants
// and asserted one List query returned it. That is the opposite of the stated
// risk: it proved the league is visible to a query, and never reached a payout.
// This one carries players, a leaderboard and a finalization.
func TestHidden_DoesNotReachTheMoneyPath(t *testing.T) {
	db, s := scheduleEnv(t)

	// Already finished: enrollment, start and end all in the past.
	gone := seedHidden(t, db, "probe-money-"+uuid.NewString()[:8], true,
		time.Now().Add(-72*time.Hour).UTC())
	players := seedPlayers(t, db, gone, 4)

	// 1. Resolution reads with a nil viewer, which is what keeps a hidden
	//    league inside it.
	ended, err := s.League().List(t.Context(), store.LeagueFilter{
		LeagueType:       "scheduled",
		EnrollmentStatus: store.EnrollmentEnded,
	}, nil)
	if err != nil {
		t.Fatalf("list ended: %v", err)
	}
	if !contains(ended, gone.ID) {
		t.Fatal("a hidden league dropped out of the ended set; its players would never be paid")
	}

	// 2. Distribution reads the leaderboard, and the rows have to come back.
	//    scheduler/distribution.go builds its whole payout from this call.
	rows := make([]models.LeagueLeaderboard, len(players))
	for i, userID := range players {
		rows[i] = models.LeagueLeaderboard{
			LeagueID: gone.ID, UserID: userID, Rank: i + 1,
			TotalPoints: float32(100 - i*10), LpEarned: 10,
			WalletAddress: fmt.Sprintf("0x%040d", i+1),
		}
	}
	if err := s.Leaderboard().FinalizeLeague(t.Context(), gone, rows); err != nil {
		t.Fatalf("finalize a hidden league: %v", err)
	}
	back, err := s.Leaderboard().GetByLeagueID(t.Context(), gone.ID)
	if err != nil {
		t.Fatalf("read the leaderboard back: %v", err)
	}
	if len(back) != len(rows) {
		t.Fatalf("leaderboard has %d rows, want %d: distribution would pay the wrong set",
			len(back), len(rows))
	}

	// 3. The payout math never consults the flag, and every winner is paid.
	bps := distribution.ComputePowerLawBpsFor(back, distribution.LadderOf(gone))
	sum := 0
	for _, b := range bps {
		sum += b
	}
	if sum != 10000 {
		t.Errorf("a hidden league's bps sum to %d, want 10000", sum)
	}
	if w := distribution.WinnerCutoffFor(back, distribution.LadderOf(gone)); w < 1 {
		t.Fatalf("a hidden league has %d winners", w)
	} else if bps[0] <= 0 {
		t.Error("rank 1 of a hidden league is paid nothing")
	}

	// 4. And the counters moved, which is what proves finalization ran rather
	//    than silently skipping a hidden league.
	ids := make([]string, len(players))
	for i, p := range players {
		ids[i] = string(p)
	}
	var won int64
	if err := db.Raw(
		`SELECT coalesce(sum(leagues_won), 0) FROM users WHERE privy_user_id IN ?`,
		ids).Scan(&won).Error; err != nil {
		t.Fatalf("read leagues_won: %v", err)
	}
	if won == 0 {
		t.Error("no player was credited a win in a hidden league")
	}
}

// seedPlayers registers n users and joins them to the league, which is what the
// money path needs and what the first version of this test did not have.
func seedPlayers(t *testing.T, db *gorm.DB, league models.League, n int) []models.UserID {
	t.Helper()
	ids := make([]models.UserID, n)
	for i := range n {
		id := models.UserID("did:privy:hidden-" + uuid.NewString()[:12])
		wallet := fmt.Sprintf("0x%040d", i+1)
		if err := db.Create(&models.User{
			PrivyUserID: id, WalletAddress: &wallet,
		}).Error; err != nil {
			t.Fatalf("seed user: %v", err)
		}
		if err := db.Create(&models.LeagueParticipant{
			LeagueID: league.ID, UserID: id, Captain: "bitcoin",
			Players:       []string{"ethereum", "solana", "cardano", "polkadot"},
			WalletAddress: wallet,
		}).Error; err != nil {
			t.Fatalf("seed participant: %v", err)
		}
		ids[i] = id
	}
	return ids
}

// ── hiding takes a league off the board, not away from its players ──────────

// A flat `hidden = false` for every viewer 404'd the team, the swap and the
// reward for somebody who had already paid to enter. Hiding is for the people
// who are NOT in the league.
func TestHidden_AMemberKeepsSeeingTheLeagueTheyPaidFor(t *testing.T) {
	db, s := scheduleEnv(t)
	gone := seedHidden(t, db, "probe-member-"+uuid.NewString()[:8], true,
		time.Now().Add(-2*time.Hour).UTC())
	players := seedPlayers(t, db, gone, 1)

	member := &models.User{PrivyUserID: players[0]}
	if _, err := s.League().GetByID(t.Context(), gone.ID, member); err != nil {
		t.Errorf("a member cannot open the league they joined: %v", err)
	}

	// And a stranger cannot see it, which is the point of hiding.
	strangerID := models.UserID("did:privy:stranger-" + uuid.NewString()[:8])
	wallet := "0x000000000000000000000000000000000000dead"
	if err := db.Create(&models.User{PrivyUserID: strangerID, WalletAddress: &wallet}).Error; err != nil {
		t.Fatalf("seed stranger: %v", err)
	}
	stranger := &models.User{PrivyUserID: strangerID}
	if _, err := s.League().GetByID(t.Context(), gone.ID, stranger); err == nil {
		t.Error("a stranger can still open a hidden league")
	}
}

// An entry code is an invitation, and hiding withdraws it. The code lookup is
// the deliberate exception to the visibility cascade, so it has to honour this
// one predicate itself.
func TestHidden_AnEntryCodeNoLongerFindsAHiddenLeague(t *testing.T) {
	db, s := scheduleEnv(t)
	code := "ZZZZ01"
	open := seedHidden(t, db, "probe-code-"+uuid.NewString()[:8], false,
		time.Now().Add(-time.Hour).UTC())
	if err := db.Model(&models.League{}).Where("id = ?", open.ID).
		Updates(map[string]any{"entry_code": code, "league_type": "custom"}).Error; err != nil {
		t.Fatalf("set entry code: %v", err)
	}

	found, err := s.League().FindByEntryCodeOpen(t.Context(), code)
	if err != nil {
		t.Fatalf("lookup: %v", err)
	}
	if len(found) != 1 {
		t.Fatalf("a visible league was not found by its code: %d results", len(found))
	}

	if err := db.Model(&models.League{}).Where("id = ?", open.ID).
		Update("hidden", true).Error; err != nil {
		t.Fatalf("hide: %v", err)
	}
	found, err = s.League().FindByEntryCodeOpen(t.Context(), code)
	if err != nil {
		t.Fatalf("lookup after hiding: %v", err)
	}
	if len(found) != 0 {
		t.Error("a hidden league is still joinable by its entry code")
	}
}
