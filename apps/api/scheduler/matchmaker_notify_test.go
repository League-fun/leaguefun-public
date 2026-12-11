package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// resolveRound must tell BOTH players how their round went, and the type it
// picks has to agree with the points it just wrote — a player told they lost a
// round the standings credit them with winning is the worst version of this
// bug, because the app and the notification disagree about the same fact.

func TestResolveRound_NotifiesBothSidesOfAMatch(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		Name:      "Degen Summer",
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "winner", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "loser", Captain: "doge", Players: players},
		},
		pending: models.Match{
			ID: matchID, LeagueID: league.ID, RoundNumber: 1,
			MatchTime: start.Add(MatchmakingInterval),
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "winner", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "loser", LeagueID: league.ID, RoundNumber: 1, Captain: "doge", Players: players},
		},
		// Only the captains move, in opposite directions — the shared players
		// contribute identically to both scores, so the outcome is decided and
		// unambiguous.
		currentPrices: map[models.CoinID]float64{"btc": 200, "doge": 50},
		usernames:     map[models.UserID]string{"winner": "alice", "loser": "bob"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	if len(f.notifications) != 2 {
		t.Fatalf("emitted %d notifications, want one per player", len(f.notifications))
	}
	byUser := map[models.UserID]models.Notification{}
	for _, n := range f.notifications {
		byUser[n.UserID] = n
	}

	if got := byUser["winner"].Type; got != models.NotifMatchWon {
		t.Errorf("winner got %s, want match_won", got)
	}
	if got := byUser["loser"].Type; got != models.NotifMatchLost {
		t.Errorf("loser got %s, want match_lost", got)
	}

	// The payload must name the OTHER player, not the recipient — the copy
	// reads "You beat <opponent>".
	var winnerPayload notifications.MatchResultPayload
	if err := json.Unmarshal([]byte(byUser["winner"].Payload), &winnerPayload); err != nil {
		t.Fatalf("winner payload: %v", err)
	}
	if winnerPayload.OpponentUsername != "bob" {
		t.Errorf("winner's opponent = %q, want bob", winnerPayload.OpponentUsername)
	}
	if winnerPayload.OpponentScore == nil || winnerPayload.Score <= *winnerPayload.OpponentScore {
		t.Errorf("winner's payload does not show a winning score: %+v", winnerPayload)
	}
	if winnerPayload.LeagueID != league.ID || winnerPayload.LeagueName != "Degen Summer" {
		t.Errorf("payload does not identify the league: %+v", winnerPayload)
	}
	if winnerPayload.RoundNumber != 1 {
		t.Errorf("round = %d, want 1", winnerPayload.RoundNumber)
	}

	// And the mirror image for the loser: their opponent is the winner.
	var loserPayload notifications.MatchResultPayload
	if err := json.Unmarshal([]byte(byUser["loser"].Payload), &loserPayload); err != nil {
		t.Fatalf("loser payload: %v", err)
	}
	if loserPayload.OpponentUsername != "alice" {
		t.Errorf("loser's opponent = %q, want alice", loserPayload.OpponentUsername)
	}
}

// A bye is a real result — the player's standing moved — so staying silent
// would look like the scheduler having skipped them.
func TestResolveRound_NotifiesTheByeAsAWin(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		Name:      "Degen Summer",
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		// Three participants, one pending pair — "solo" is the unpaired one.
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "b", Captain: "eth", Players: players},
			{LeagueID: league.ID, UserID: "solo", Captain: "sol", Players: players},
		},
		pending: models.Match{
			ID: matchID, LeagueID: league.ID, RoundNumber: 1,
			MatchTime: start.Add(MatchmakingInterval),
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "eth", Players: players},
		},
		usernames: map[models.UserID]string{"a": "alice", "b": "bob", "solo": "carol"},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}

	var bye *models.Notification
	for i, n := range f.notifications {
		if n.UserID == "solo" {
			bye = &f.notifications[i]
		}
	}
	if bye == nil {
		t.Fatal("the bye recipient got no notification")
	}
	if bye.Type != models.NotifMatchWon {
		t.Errorf("bye notification is %s, want match_won", bye.Type)
	}

	var payload notifications.MatchResultPayload
	if err := json.Unmarshal([]byte(bye.Payload), &payload); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if !payload.AutomaticWin {
		t.Error("bye payload does not set automatic_win")
	}
	// There was no opponent — inventing one would produce "You beat , 7 to 0".
	if payload.OpponentScore != nil {
		t.Errorf("bye payload carries an opponent score: %v", *payload.OpponentScore)
	}
	if payload.OpponentUsername != "" {
		t.Errorf("bye payload names an opponent: %q", payload.OpponentUsername)
	}
}

// The username lookup is a convenience, not a dependency: a player whose
// opponent has been deleted still played the round and must still hear about
// it. The copy falls back to "your opponent".
func TestResolveRound_MissingOpponentUsernameStillNotifies(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID: uuid.New(), Name: "Degen Summer",
		StartTime: start, EndTime: start.Add(2 * MatchmakingInterval),
	}
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "b", Captain: "eth", Players: players},
		},
		pending: models.Match{
			ID: matchID, LeagueID: league.ID, RoundNumber: 1,
			MatchTime: start.Add(MatchmakingInterval),
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "eth", Players: players},
		},
		usernames: nil, // nobody resolves
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound: %v", err)
	}
	if len(f.notifications) != 2 {
		t.Fatalf("emitted %d notifications, want 2", len(f.notifications))
	}
	for _, n := range f.notifications {
		var payload notifications.MatchResultPayload
		if err := json.Unmarshal([]byte(n.Payload), &payload); err != nil {
			t.Fatalf("payload: %v", err)
		}
		if payload.OpponentUsername != "" {
			t.Errorf("expected an empty username to fall through to the copy layer, got %q", payload.OpponentUsername)
		}
	}
}
