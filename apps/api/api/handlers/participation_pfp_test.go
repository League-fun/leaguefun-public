package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// These tests pin `pfp_index` onto the two responses that name another
// player: a match's enemy (ApiMatchEnemy) and a standings row
// (LeaderboardElem).
//
// The field is free — both build paths already load the users row to read
// Username — and without it the only way to draw an avatar next to a name is
// one GET /users/:id per row. The point of these tests is that the field must
// be populated FROM THAT
// ALREADY-LOADED ROW: a future refactor that stops hydrating the user, or that
// reads the index off the participation row (which does not have one), would
// silently ship 0 — a valid index, and therefore invisible.
//
// Assertions run over decoded JSON, not the Go struct, because the wire shape
// is the contract packages/core hand-mirrors.

// --- fakes ---------------------------------------------------------------

// pfpUserRepo answers GetByPrivyID / GetByPrivyIDs from a fixed table so a test
// can prove the emitted index came from the user record and not from a zero
// value or a participation row.
type pfpUserRepo struct {
	store.UserRepo
	users map[models.UserID]models.User
}

func (r *pfpUserRepo) GetByPrivyID(_ context.Context, id models.UserID) (models.User, error) {
	return r.users[id], nil
}

func (r *pfpUserRepo) GetByPrivyIDs(_ context.Context, ids []models.UserID) (map[models.UserID]models.User, error) {
	out := make(map[models.UserID]models.User, len(ids))
	for _, id := range ids {
		out[id] = r.users[id]
	}
	return out, nil
}

// pfpMatchRepo returns a fixed participant pair for any match id.
type pfpMatchRepo struct {
	store.MatchRepo
	participants []models.MatchParticipant
}

func (r *pfpMatchRepo) GetParticipants(context.Context, uuid.UUID) ([]models.MatchParticipant, error) {
	return r.participants, nil
}

// pfpStore wires only the two repos these code paths touch; everything else
// nil-panics loudly (the monorepo fake-store convention).
type pfpStore struct {
	store.Store
	users   *pfpUserRepo
	matches *pfpMatchRepo
}

func (s *pfpStore) User() store.UserRepo   { return s.users }
func (s *pfpStore) Match() store.MatchRepo { return s.matches }
func (s *pfpStore) XP() store.XPRepo       { return pfpXPRepo{} }

// pfpXPRepo has a ledger row for self only, as for a player whose league
// finalized after the ledger shipped next to one that has no row.
type pfpXPRepo struct{ store.XPRepo }

func (pfpXPRepo) LeagueXP(context.Context, models.LeagueID) (map[models.UserID]float64, error) {
	return map[models.UserID]float64{pfpSelfDID: 9}, nil
}

const (
	pfpSelfDID     = "did:privy:self"
	pfpOpponentDID = "did:privy:opponent"
)

// opponentPfp is deliberately NOT 0 and NOT the default: a test that passed on
// 0 would pass against a field that is never assigned.
const opponentPfp = 7

// opponentBadge is claimed by the opponent only, never self, so a test can
// tell "took it from the opponent's row" from "leaked from somewhere else".
var opponentBadge = models.BadgeTierPro

func pfpFixtureStore(participants []models.MatchParticipant) *pfpStore {
	return &pfpStore{
		users: &pfpUserRepo{users: map[models.UserID]models.User{
			pfpSelfDID: {PrivyUserID: pfpSelfDID, Username: "self", PfpIndex: 3},
			pfpOpponentDID: {
				PrivyUserID:  pfpOpponentDID,
				Username:     "opponent",
				PfpIndex:     opponentPfp,
				ClaimedBadge: &opponentBadge,
			},
		}},
		matches: &pfpMatchRepo{participants: participants},
	}
}

func matchPair(leagueID models.LeagueID, matchID uuid.UUID) []models.MatchParticipant {
	score := 0.042
	points := float32(1)
	enemyScore := 0.011
	enemyPoints := float32(0)
	return []models.MatchParticipant{
		{
			MatchID: matchID, UserID: pfpSelfDID, LeagueID: leagueID, RoundNumber: 1,
			Captain: "bitcoin", Players: pgarray.StringArray{"ethereum", "solana", "cardano", "ripple"},
			Score: &score, Points: &points,
		},
		{
			MatchID: matchID, UserID: pfpOpponentDID, LeagueID: leagueID, RoundNumber: 1,
			Captain: "tron", Players: pgarray.StringArray{"polkadot", "chainlink", "litecoin", "dogecoin"},
			Score: &enemyScore, Points: &enemyPoints,
		},
	}
}

// --- match history -------------------------------------------------------

func TestBuildMatchesFromResolvedCarriesOpponentPfpIndex(t *testing.T) {
	leagueID := uuid.New()
	matchID := uuid.New()
	st := pfpFixtureStore(matchPair(leagueID, matchID))
	app := &App{store: st}

	out, err := app.buildMatchesFromResolved(context.Background(), pfpSelfDID, []models.Match{
		{ID: matchID, LeagueID: leagueID, RoundNumber: 1, MatchTime: time.Date(2026, 3, 6, 12, 0, 0, 0, time.UTC)},
	})
	if err != nil {
		t.Fatalf("buildMatchesFromResolved: %v", err)
	}
	if len(out) != 1 {
		t.Fatalf("matches = %d; want 1", len(out))
	}
	if out[0].Enemy == nil {
		t.Fatal("enemy must be present for a two-participant match")
	}
	if got := out[0].Enemy.PfpIndex; got != opponentPfp {
		t.Errorf("enemy.PfpIndex = %d; want %d (the opponent's users row)", got, opponentPfp)
	}

	// The wire shape is what packages/core mirrors, so assert the JSON key.
	raw, err := json.Marshal(out[0].Enemy)
	if err != nil {
		t.Fatalf("marshal enemy: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("decode enemy: %v", err)
	}
	if got, ok := decoded["pfp_index"]; !ok || got != float64(opponentPfp) {
		t.Errorf("enemy JSON pfp_index = %v (present=%v); want %d", got, ok, opponentPfp)
	}
}

func TestBuildMatchFromNextPendingCarriesOpponentPfpIndex(t *testing.T) {
	leagueID := uuid.New()
	matchID := uuid.New()
	pair := matchPair(leagueID, matchID)
	// A pending round has no scores yet — the field must still be populated,
	// because the card that shows "Result Pending" is the one that most needs
	// to say WHO you are about to play.
	pair[0].Score, pair[0].Points = nil, nil
	pair[1].Score, pair[1].Points = nil, nil

	app := &App{store: pfpFixtureStore(pair)}
	out, err := app.buildMatchFromNextPending(context.Background(), store.NextPendingMatch{
		Match:    models.Match{ID: matchID, LeagueID: leagueID, RoundNumber: 2, MatchTime: time.Date(2026, 3, 7, 12, 0, 0, 0, time.UTC)},
		Self:     pair[0],
		Opponent: pair[1],
	})
	if err != nil {
		t.Fatalf("buildMatchFromNextPending: %v", err)
	}
	if out.Enemy == nil {
		t.Fatal("enemy must be present when the pending round is paired")
	}
	if got := out.Enemy.PfpIndex; got != opponentPfp {
		t.Errorf("enemy.PfpIndex = %d; want %d", got, opponentPfp)
	}
	if out.Score != nil || out.Enemy.Score != nil {
		t.Error("a pending round must keep null scores (issue #226)")
	}
}

func TestBuildMatchesFromResolvedAutomaticWinHasNoEnemy(t *testing.T) {
	leagueID := uuid.New()
	matchID := uuid.New()
	autoWin := true
	app := &App{store: pfpFixtureStore(matchPair(leagueID, matchID))}

	out, err := app.buildMatchesFromResolved(context.Background(), pfpSelfDID, []models.Match{
		{ID: matchID, LeagueID: leagueID, RoundNumber: 1, IsAutomaticWin: &autoWin,
			MatchTime: time.Date(2026, 3, 6, 12, 0, 0, 0, time.UTC)},
	})
	if err != nil {
		t.Fatalf("buildMatchesFromResolved: %v", err)
	}
	if out[0].Enemy != nil {
		t.Errorf("a bye must serialize enemy=null; got %+v", out[0].Enemy)
	}
}

// --- live leaderboard ------------------------------------------------------

// liveLeagueRepo answers GetByID with a single fixed league, visibility
// aside (every test here uses the anonymous viewer against a public league).
type liveLeagueRepo struct {
	store.LeagueRepo
	league models.League
}

func (r *liveLeagueRepo) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	return r.league, nil
}

// liveParticipantRepo answers ListByLeague with a fixed pair.
type liveParticipantRepo struct {
	store.LeagueParticipantRepo
	participants []models.LeagueParticipant
}

func (r *liveParticipantRepo) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	return r.participants, nil
}

// liveMatchRepo answers only GetPointsBulk — the live leaderboard path's one
// Match() call — with zero points for every row, so ranks stay a tie and the
// two rows' relative order (and therefore which one carries the badge) is
// exactly the ListByLeague order, not an artifact of the point-based sort.
type liveMatchRepo struct {
	store.MatchRepo
	n int
}

func (r *liveMatchRepo) GetPointsBulk(context.Context, []models.LeagueParticipant) ([]float32, error) {
	return make([]float32, r.n), nil
}

// liveLeaderboardStore wires the four repos HandleLeaderboard's live branch
// touches (League, LeagueParticipant, Match, User) — everything else nil-
// panics loudly per the monorepo fake-store convention.
type liveLeaderboardStore struct {
	store.Store
	league       *liveLeagueRepo
	participants *liveParticipantRepo
	matches      *liveMatchRepo
	users        *pfpUserRepo
}

func (s *liveLeaderboardStore) League() store.LeagueRepo                       { return s.league }
func (s *liveLeaderboardStore) LeagueParticipant() store.LeagueParticipantRepo { return s.participants }
func (s *liveLeaderboardStore) Match() store.MatchRepo                         { return s.matches }
func (s *liveLeaderboardStore) User() store.UserRepo                           { return s.users }

func TestLiveLeaderboardCarriesClaimedBadge(t *testing.T) {
	gin.SetMode(gin.TestMode)
	leagueID := uuid.New()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leagues/"+leagueID.String()+"/leaderboard", nil)
	c.Params = gin.Params{{Key: "league_id", Value: leagueID.String()}}
	// No "user_id" in context → resolveViewer's anonymous sentinel.

	participants := []models.LeagueParticipant{
		{LeagueID: leagueID, UserID: pfpSelfDID, Captain: "bitcoin", Players: pgarray.StringArray{"ethereum"}},
		{LeagueID: leagueID, UserID: pfpOpponentDID, Captain: "tron", Players: pgarray.StringArray{"polkadot"}},
	}
	st := &liveLeaderboardStore{
		league: &liveLeagueRepo{league: models.League{
			ID: leagueID, EntryFee: 500,
			// Both in the future: skips serveFinalizedLeaderboard (not ended)
			// AND the LP/CoinSnapshot computation (not started) — this test
			// is about ClaimedBadge, not scoring, and stubbing CoinSnapshot
			// too would test nothing extra.
			StartTime: time.Now().Add(time.Hour),
			EndTime:   time.Now().Add(48 * time.Hour),
		}},
		participants: &liveParticipantRepo{participants: participants},
		matches:      &liveMatchRepo{n: len(participants)},
		users:        pfpFixtureStore(nil).users,
	}
	app := &App{store: st, TokenDecimals: 6}

	app.HandleLeaderboard(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var rows []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatalf("decode leaderboard: %v (raw=%s)", err, rec.Body.String())
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d; want 2", len(rows))
	}
	// LP ties at 0 pre-start, so competition ranking preserves ListByLeague's
	// order: self first (no badge), opponent second (claimed pro).
	if got := rows[0]["claimed_badge"]; got != nil {
		t.Errorf("self claimed_badge = %v; want null (no badge claimed)", got)
	}
	if got := rows[1]["claimed_badge"]; got != "pro" {
		t.Errorf("opponent claimed_badge = %v; want \"pro\"", got)
	}
}

// --- standings -----------------------------------------------------------

func TestFinalizedLeaderboardCarriesPfpIndex(t *testing.T) {
	gin.SetMode(gin.TestMode)
	leagueID := uuid.New()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leagues/"+leagueID.String()+"/leaderboard", nil)

	app := &App{store: pfpFixtureStore(nil), TokenDecimals: 6}
	app.serveFinalizedLeaderboard(c,
		models.League{ID: leagueID, EntryFee: 500, EndTime: time.Now().Add(-time.Hour)},
		[]models.LeagueParticipant{
			{LeagueID: leagueID, UserID: pfpSelfDID, Captain: "bitcoin", Players: pgarray.StringArray{"ethereum"}},
			{LeagueID: leagueID, UserID: pfpOpponentDID, Captain: "tron", Players: pgarray.StringArray{"polkadot"}},
		},
		[]models.LeagueLeaderboard{
			{LeagueID: leagueID, UserID: pfpOpponentDID, Rank: 1, LpEarned: 12.5},
			{LeagueID: leagueID, UserID: pfpSelfDID, Rank: 2, LpEarned: 4.5, Multiplier: 1.2},
		},
	)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var rows []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatalf("decode leaderboard: %v (raw=%s)", err, rec.Body.String())
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d; want 2", len(rows))
	}
	// The ledger's XP rides on the row that has one; the other row reads null.
	if rows[1]["xp"] != 9.0 || rows[0]["xp"] != nil {
		t.Errorf("xp = %v (self), %v (opponent); want 9 and null", rows[1]["xp"], rows[0]["xp"])
	}
	if rows[1]["xp_multiplier"] != 1.2 || rows[0]["xp_multiplier"] != nil {
		t.Errorf("xp_multiplier = %v (self), %v (opponent); want 1.2 and null", rows[1]["xp_multiplier"], rows[0]["xp_multiplier"])
	}
	// Rank 1 is the opponent — its index must be theirs, not the other row's.
	if got := rows[0]["pfp_index"]; got != float64(opponentPfp) {
		t.Errorf("rank 1 pfp_index = %v; want %d", got, opponentPfp)
	}
	if got := rows[1]["pfp_index"]; got != float64(3) {
		t.Errorf("rank 2 pfp_index = %v; want 3", got)
	}
	// Rank 1 (the opponent) claimed pro; rank 2 (self) claimed nothing. Assert
	// both, not just the presence of one, so a future edit that always writes
	// "pro" (or always omits it) still fails.
	if got := rows[0]["claimed_badge"]; got != "pro" {
		t.Errorf("rank 1 claimed_badge = %v; want \"pro\"", got)
	}
	if got, ok := rows[1]["claimed_badge"]; !ok || got != nil {
		t.Errorf("rank 2 claimed_badge = %v (present=%v); want null (no badge claimed)", got, ok)
	}
}

// --- short_coins on both leaderboard branches ---------------------------
//
// buildLeaderboardElem is the one place a standings row is assembled, and both
// branches source it from different shapes — a freshly-scored lbRow, and a
// persisted league_leaderboards row plus a separately-hydrated participation.
// That is the seam where a new field lands on one branch and is forgotten on
// the other, so both are asserted here.
//
// A standings row shows captain and players, so the Down set it carries is
// filtered to those. A bench coin in it would leak the bench (issue #238's rule
// applied to the second field that can name one).

// shortLeaderboardParticipants is the roster both branch tests use: the
// opponent has one STARTER and one BENCH coin Down; self has none.
func shortLeaderboardParticipants(leagueID models.LeagueID) []models.LeagueParticipant {
	return []models.LeagueParticipant{
		{LeagueID: leagueID, UserID: pfpSelfDID, Captain: "bitcoin", Players: pgarray.StringArray{"ethereum"}},
		{
			LeagueID: leagueID, UserID: pfpOpponentDID, Captain: "tron",
			Players:    pgarray.StringArray{"polkadot"},
			Reserves:   pgarray.StringArray{"litecoin"},
			ShortCoins: pgarray.StringArray{"litecoin", "tron"},
		},
	}
}

// assertRowShortCoins reads one decoded standings row's short_coins.
func assertRowShortCoins(t *testing.T, row map[string]any, want []string) {
	t.Helper()
	raw, ok := row["short_coins"]
	if !ok {
		t.Fatalf("short_coins missing from a standings row: %v", row)
	}
	arr, ok := raw.([]any)
	if !ok {
		t.Fatalf("short_coins = %T (%v); want a JSON array, never null", raw, raw)
	}
	got := make([]string, len(arr))
	for i, v := range arr {
		got[i], _ = v.(string)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("short_coins = %v; want %v", got, want)
	}
}

func TestLiveLeaderboardCarriesStarterShortCoins(t *testing.T) {
	gin.SetMode(gin.TestMode)
	leagueID := uuid.New()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leagues/"+leagueID.String()+"/leaderboard", nil)
	c.Params = gin.Params{{Key: "league_id", Value: leagueID.String()}}

	participants := shortLeaderboardParticipants(leagueID)
	st := &liveLeaderboardStore{
		league: &liveLeagueRepo{league: models.League{
			ID: leagueID, EntryFee: 500,
			// Both in the future, so ranks tie at 0 and ListByLeague's order
			// survives: self first, the Down-carrying opponent second.
			StartTime: time.Now().Add(time.Hour),
			EndTime:   time.Now().Add(48 * time.Hour),
		}},
		participants: &liveParticipantRepo{participants: participants},
		matches:      &liveMatchRepo{n: len(participants)},
		users:        pfpFixtureStore(nil).users,
	}
	app := &App{store: st, TokenDecimals: 6}

	app.HandleLeaderboard(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var rows []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatalf("decode leaderboard: %v (raw=%s)", err, rec.Body.String())
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d; want 2", len(rows))
	}
	// Self has no Down coins: `[]`, never null.
	assertRowShortCoins(t, rows[0], []string{})
	// The opponent's bench coin must not appear.
	assertRowShortCoins(t, rows[1], []string{"tron"})
	if bytes.Contains(rec.Body.Bytes(), []byte("litecoin")) {
		t.Errorf("a standings row named the bench coin litecoin; body=%s", rec.Body.String())
	}
}

func TestFinalizedLeaderboardCarriesStarterShortCoins(t *testing.T) {
	gin.SetMode(gin.TestMode)
	leagueID := uuid.New()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leagues/"+leagueID.String()+"/leaderboard", nil)

	app := &App{store: pfpFixtureStore(nil), TokenDecimals: 6}
	app.serveFinalizedLeaderboard(c,
		models.League{ID: leagueID, EntryFee: 500, EndTime: time.Now().Add(-time.Hour)},
		shortLeaderboardParticipants(leagueID),
		[]models.LeagueLeaderboard{
			{LeagueID: leagueID, UserID: pfpOpponentDID, Rank: 1, LpEarned: 12.5},
			{LeagueID: leagueID, UserID: pfpSelfDID, Rank: 2, LpEarned: 4.5},
		},
	)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var rows []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &rows); err != nil {
		t.Fatalf("decode leaderboard: %v (raw=%s)", err, rec.Body.String())
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d; want 2", len(rows))
	}
	// Rank 1 is the opponent, whose Down set is filtered to the starters.
	assertRowShortCoins(t, rows[0], []string{"tron"})
	assertRowShortCoins(t, rows[1], []string{})
	if bytes.Contains(rec.Body.Bytes(), []byte("litecoin")) {
		t.Errorf("a finalized standings row named the bench coin litecoin; body=%s", rec.Body.String())
	}
}
