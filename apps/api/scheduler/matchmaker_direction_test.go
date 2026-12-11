package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// A match is scored from the participant row, which carries the Up/Down set,
// and the match row holds the starters' half of that set for the match
// endpoints. Both are pinned here.

// A Down captain whose price falls must win the match.
func TestResolveRound_ShortCaptainOnTheMatchRowScoresPositive(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		Name:      "Direction League",
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "bear", Captain: "btc", Players: players,
				ShortCoins: pgarray.StringArray{"btc"}},
			{LeagueID: league.ID, UserID: "bull", Captain: "btc", Players: players},
		},
		pending: models.Match{
			ID: matchID, LeagueID: league.ID, RoundNumber: 1,
			MatchTime: start.Add(MatchmakingInterval),
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "bear", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: players, ShortCoins: pgarray.StringArray{"btc"}},
			{MatchID: matchID, UserID: "bull", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: players},
		},
		// Only the captain moves, and it falls 20%. Everything else is flat, so
		// the direction is the only thing that decides the round.
		currentPrices: map[models.CoinID]float64{"btc": 80},
		usernames:     map[models.UserID]string{"bear": "bear", "bull": "bull"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	bear, ok := f.scores["bear"]
	if !ok {
		t.Fatal("no resolution written for the Down side")
	}
	bull, ok := f.scores["bull"]
	if !ok {
		t.Fatal("no resolution written for the Up side")
	}
	if bear <= 0 {
		t.Errorf("Down captain on a 20%% fall scored %v; want a positive score", bear)
	}
	if bull >= 0 {
		t.Errorf("Up captain on a 20%% fall scored %v; want a negative score", bull)
	}
	if bear != -bull {
		t.Errorf("the two sides must mirror each other: Down=%v Up=%v", bear, bull)
	}

	// And the notifications must agree with the scores they were derived from.
	byUser := map[models.UserID]models.NotificationType{}
	for _, n := range f.notifications {
		byUser[n.UserID] = n.Type
	}
	if byUser["bear"] != models.NotifMatchWon {
		t.Errorf("Down side got %s; want match_won", byUser["bear"])
	}
	if byUser["bull"] != models.NotifMatchLost {
		t.Errorf("Up side got %s; want match_lost", byUser["bull"])
	}
}

// The bye row is written at resolution rather than at pairing, so it is the one
// match row whose Down set is not copied by generateRound. It must still carry
// the set, filtered to the starters.
func TestResolveRound_ByeRowCarriesTheStarterShorts(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "b", Captain: "doge", Players: players},
			// The bye recipient: one starter and one BENCH coin are Down.
			{LeagueID: league.ID, UserID: "bye", Captain: "btc", Players: players,
				Reserves:   pgarray.StringArray{"ltc"},
				ShortCoins: pgarray.StringArray{"btc", "ltc"}},
		},
		pending: models.Match{
			ID: matchID, LeagueID: league.ID, RoundNumber: 1,
			MatchTime: start.Add(MatchmakingInterval),
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "doge", Players: players},
		},
		usernames: map[models.UserID]string{"a": "a", "b": "b"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	if len(f.byeWrites) != 1 {
		t.Fatalf("bye rows written = %d; want 1", len(f.byeWrites))
	}
	got := f.byeWrites[0].ShortCoins
	if got == nil {
		t.Fatal("the bye row's short_coins is nil; the column is NOT NULL")
	}
	if len(got) != 1 || got[0] != "btc" {
		t.Errorf("bye row short_coins = %v; want [btc] — the bench coin ltc must be filtered out", got)
	}
}

// generateRound freezes the starters' half of the set onto both paired rows. A
// bench coin on the row would leak the bench through the match endpoints, which
// serve the row verbatim.
func TestGenerateRound_FreezesStarterShortsOnBothRows(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(10 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	resolved := false

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players,
				Reserves:   pgarray.StringArray{"ltc"},
				ShortCoins: pgarray.StringArray{"btc", "ltc"}},
			{LeagueID: league.ID, UserID: "b", Captain: "doge", Players: players},
		},
		// A RESOLVED round 1, so newRoundNumber asks for round 2 and
		// generateRound does real work.
		pending: models.Match{
			ID: uuid.New(), LeagueID: league.ID, RoundNumber: 1,
			MatchTime: start.Add(MatchmakingInterval), IsAutomaticWin: &resolved,
		},
		// Non-nil and empty: nothing to avoid, and the fake stops panicking on
		// the rematch lookup round 2 makes.
		prevOpponents: map[models.UserID]models.UserID{},
		recordCreates: true,
	}

	if err := generateRound(context.Background(), f, league); err != nil {
		t.Fatalf("generateRound: %v", err)
	}

	if len(f.createdRows) != 2 {
		t.Fatalf("participant rows written = %d; want 2", len(f.createdRows))
	}
	byUser := map[models.UserID]models.MatchParticipant{}
	for _, mp := range f.createdRows {
		byUser[mp.UserID] = mp
	}

	a := byUser["a"].ShortCoins
	if len(a) != 1 || a[0] != "btc" {
		t.Errorf("a's frozen short_coins = %v; want [btc] — ltc is a bench coin", a)
	}
	// The row for a participant with no Down coins must still be an empty set,
	// never nil: short_coins is NOT NULL and a nil array writes SQL NULL.
	if byUser["b"].ShortCoins == nil {
		t.Error("b's frozen short_coins is nil; want an empty set")
	}
	if len(byUser["b"].ShortCoins) != 0 {
		t.Errorf("b's frozen short_coins = %v; want an empty set", byUser["b"].ShortCoins)
	}
}

// UpdateResolution rewrites captain and players from the match-time lineup. It
// must rewrite the Down set with them: a swap between pairing and the resolve
// tick narrows the pending row's set against the POST-swap starters, so a coin
// the resolution puts back in `players` has no entry beside it and every card
// drawn off the row badges it Up on a score computed Down.
func TestResolveRound_WritesTheDownSetBesideTheResolvedLineup(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	matchTime := start.Add(MatchmakingInterval)
	matchID := uuid.New()

	// "bear" paired with a Down eth among the starters, then benched it AFTER
	// match_time. The round still scores the lineup of its own window, so eth
	// is back in `players` at resolution.
	events, err := json.Marshal([]models.SwapEvent{
		{Slot: "players[0]", IncomingCoinID: "ltc", IncomingBaselinePrice: 100, OutgoingCoinID: "eth", OutgoingClosePrice: 90, OccurredAt: matchTime.Add(time.Hour)},
	})
	if err != nil {
		t.Fatal(err)
	}
	pairedPlayers := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	livePlayers := pgarray.StringArray{"ltc", "bnb", "sol", "xrp"}

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "bear", Captain: "btc", Players: livePlayers,
				Reserves: pgarray.StringArray{"eth"}, ShortCoins: pgarray.StringArray{"eth"},
				ScoringVersion: 2, SwapEvents: string(events)},
			{LeagueID: league.ID, UserID: "bull", Captain: "btc", Players: pairedPlayers, ScoringVersion: 2},
		},
		pending: models.Match{ID: matchID, LeagueID: league.ID, RoundNumber: 1, MatchTime: matchTime},
		mps: []models.MatchParticipant{
			// The swap already ran UpdateTeamAtomic over this row: it carries
			// the post-swap starters, and eth's direction is gone with eth.
			{MatchID: matchID, UserID: "bear", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: livePlayers, ShortCoins: pgarray.StringArray{}},
			{MatchID: matchID, UserID: "bull", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: pairedPlayers},
		},
		currentPrices: map[models.CoinID]float64{"eth": 80},
		usernames:     map[models.UserID]string{"bear": "bear", "bull": "bull"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	players := f.resolvedPlayers["bear"]
	if len(players) == 0 || players[0] != "eth" {
		t.Fatalf("written players for bear = %v; want eth in slot 0, the coin the score used", players)
	}
	shorts := f.resolvedShorts["bear"]
	if len(shorts) != 1 || shorts[0] != "eth" {
		t.Errorf("written short_coins for bear = %v; want [eth] — the set must describe the lineup written with it", shorts)
	}
	// The score is the other half of the same claim: eth fell, and bear ran it
	// Down, so the side must be up on it.
	if f.scores["bear"] <= f.scores["bull"] {
		t.Errorf("Down side scored %v against Up side %v on a falling coin", f.scores["bear"], f.scores["bull"])
	}
}

// The Down set written at resolution is narrowed to the starters, the same way
// generateRound and the bye path narrow theirs. A bench coin on the row leaks
// the bench through every match endpoint, which serves the row verbatim.
func TestResolveRound_WrittenDownSetExcludesTheBench(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "bear", Captain: "btc", Players: players,
				Reserves:   pgarray.StringArray{"ltc"},
				ShortCoins: pgarray.StringArray{"btc", "ltc"}},
			{LeagueID: league.ID, UserID: "bull", Captain: "btc", Players: players},
		},
		pending: models.Match{ID: matchID, LeagueID: league.ID, RoundNumber: 1, MatchTime: start.Add(MatchmakingInterval)},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "bear", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: players, ShortCoins: pgarray.StringArray{"btc"}},
			{MatchID: matchID, UserID: "bull", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: players},
		},
		usernames: map[models.UserID]string{"bear": "bear", "bull": "bull"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	got := f.resolvedShorts["bear"]
	if len(got) != 1 || got[0] != "btc" {
		t.Errorf("written short_coins for bear = %v; want [btc] — the bench coin ltc must be filtered out", got)
	}
	// A side with no Down coins writes an empty set, never nil: the column is
	// NOT NULL and a nil array writes SQL NULL.
	if f.resolvedShorts["bull"] == nil {
		t.Error("written short_coins for bull is nil; want an empty set")
	}
}

// A participant the league no longer lists is scored from the match row alone.
// The row's coins reach no participant slot, so the snapshot set must be built
// from the rows as well as from the roster — without them every baseline lookup
// for that side misses and the side scores exactly zero.
func TestResolveRound_PricesCoinsOnTheMatchRowNotOnlyTheLiveRoster(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	matchTime := start.Add(MatchmakingInterval)
	matchID := uuid.New()
	// No coin of the departed side appears on the roster below.
	gonePlayers := pgarray.StringArray{"gone1", "gone2", "gone3", "gone4"}
	stayPlayers := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "stay", Captain: "btc", Players: stayPlayers},
		},
		pending: models.Match{ID: matchID, LeagueID: league.ID, RoundNumber: 1, MatchTime: matchTime},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "stay", LeagueID: league.ID, RoundNumber: 1,
				Captain: "btc", Players: stayPlayers},
			{MatchID: matchID, UserID: "gone", LeagueID: league.ID, RoundNumber: 1,
				Captain: "gonecap", Players: gonePlayers, ShortCoins: pgarray.StringArray{"gonecap"}},
		},
		// Every coin of the departed side rises 20%. Its captain is Down, so a
		// side scored from the row scores negative; a side with no baseline
		// scores exactly zero.
		currentPrices: map[models.CoinID]float64{
			"gonecap": 120, "gone1": 120, "gone2": 120, "gone3": 120, "gone4": 120,
		},
		usernames: map[models.UserID]string{"stay": "stay", "gone": "gone"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	got, ok := f.scores["gone"]
	if !ok {
		t.Fatal("no resolution written for the departed side")
	}
	if got == 0 {
		t.Fatal("the departed side scored exactly 0: its coins were never priced")
	}
	// captain -2*0.20 (Down, doubled) + four players at +0.20, over five slots.
	want := (-2*0.20 + 4*0.20) / 5
	if diff := got - want; diff > 1e-9 || diff < -1e-9 {
		t.Errorf("score for the departed side = %v; want %v", got, want)
	}
}
