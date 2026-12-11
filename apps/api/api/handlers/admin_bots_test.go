package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

var errBotFakeNotFound = errors.New("not found")

type botFakeStore struct {
	store.Store
	league       models.League
	participants []models.LeagueParticipant
	alloc        *models.BotAllocation
	entries      []models.BotEntry
	idle         []models.User
	created      []models.User
	audits       []models.AdminAuditLog
	applyErr     error
}

type botFakeLeagues struct {
	store.LeagueRepo
	s *botFakeStore
}

type botFakeParticipants struct {
	store.LeagueParticipantRepo
	s *botFakeStore
}

type botFakeAudit struct {
	store.AdminAuditRepo
	s *botFakeStore
}

type botFakeRepo struct {
	store.BotRepo
	s *botFakeStore
}

func (f *botFakeStore) IsErrNotFound(err error) bool { return errors.Is(err, errBotFakeNotFound) }
func (f *botFakeStore) League() store.LeagueRepo     { return &botFakeLeagues{s: f} }
func (f *botFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &botFakeParticipants{s: f}
}
func (f *botFakeStore) AdminAudit() store.AdminAuditRepo { return &botFakeAudit{s: f} }
func (f *botFakeStore) Bot() store.BotRepo               { return &botFakeRepo{s: f} }

func (l *botFakeLeagues) GetByID(_ context.Context, id models.LeagueID, _ *models.User) (models.League, error) {
	if id != l.s.league.ID {
		return models.League{}, errBotFakeNotFound
	}
	return l.s.league, nil
}

func (p *botFakeParticipants) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	return p.s.participants, nil
}

func (a *botFakeAudit) Insert(_ context.Context, e models.AdminAuditLog) error {
	a.s.audits = append(a.s.audits, e)
	return nil
}

func (r *botFakeRepo) GetAllocation(context.Context, models.GameMode, uuid.UUID) (models.BotAllocation, bool, error) {
	if r.s.alloc == nil {
		return models.BotAllocation{}, false, nil
	}
	return *r.s.alloc, true, nil
}

func (r *botFakeRepo) Entries(context.Context, models.GameMode, uuid.UUID) ([]models.BotEntry, error) {
	return r.s.entries, nil
}

func (r *botFakeRepo) NameSample(context.Context, int) (store.BotNameSample, error) {
	return store.BotNameSample{
		RealUsernames: []string{"Degen Gino", "satoshi_fan99"},
		RealPfps:      []int{1, 1, 4},
		AllUsernames:  []string{"Degen Gino", "satoshi_fan99"},
	}, nil
}

func (r *botFakeRepo) IdleBots(_ context.Context, _ models.GameMode, _ uuid.UUID, limit int) ([]models.User, error) {
	return r.s.idle[:min(limit, len(r.s.idle))], nil
}

func (r *botFakeRepo) ApplyPlan(_ context.Context, plan store.BotPlan) error {
	if r.s.applyErr != nil {
		return r.s.applyErr
	}
	alloc := plan.Allocation
	r.s.alloc = &alloc
	r.s.created = append(r.s.created, plan.NewBots...)
	var kept []models.BotEntry
	for _, e := range r.s.entries {
		removed := false
		for _, gone := range plan.Remove {
			if gone.BotUserID == e.BotUserID {
				removed = true
			}
		}
		if !removed {
			kept = append(kept, e)
		}
	}
	r.s.entries = append(kept, plan.Add...)
	return nil
}

var botTestNow = time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)

func newBotStore() *botFakeStore {
	id := uint64(9)
	return &botFakeStore{league: models.League{
		ID:               uuid.New(),
		PrizePool:        "0",
		ContractLeagueID: &id,
		SupportedCoins:   pgarray.StringArray{"bitcoin", "ethereum", "solana", "dogecoin", "cardano"},
		EnrollmentStart:  botTestNow.Add(-time.Hour),
		EnrollmentEnd:    botTestNow.Add(6 * time.Hour),
		StartTime:        botTestNow.Add(6 * time.Hour),
		EndTime:          botTestNow.Add(30 * time.Hour),
	}}
}

// setBody is a save that saw expected bots.
func setBody(target, expected int) map[string]int {
	return map[string]int{"target_count": target, "expected_count": expected}
}

// A save from an older view of the panel must not undo a change it did not
// show: 10 bots shown, another operator raised them to 50, this save says 20.
func TestSetBotsRefusesASaveFromAnOlderView(t *testing.T) {
	fs := newBotStore()
	for range 50 {
		fs.entries = append(fs.entries, models.BotEntry{BotUserID: models.NewBotUserID(), JoinAt: botTestNow.Add(time.Hour)})
	}
	w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(20, 10))
	if w.Code != http.StatusConflict || !bytes.Contains(w.Body.Bytes(), []byte(errBotsChanged)) {
		t.Fatalf("status = %d, body %s, want 409 bots_changed", w.Code, w.Body)
	}
	if len(fs.entries) != 50 || len(fs.audits) != 0 {
		t.Fatalf("entries = %d, audits = %d: a refused save changed the bots", len(fs.entries), len(fs.audits))
	}
	if w := serveBots(fs, http.MethodPut, leaguePath(fs), map[string]int{"target_count": 20}); w.Code != http.StatusBadRequest {
		t.Fatalf("a save with no expected_count: status = %d, want 400", w.Code)
	}
}

func serveBots(fs *botFakeStore, method, path string, body any) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.Use(func(c *gin.Context) { c.Set("admin_name", "ops@league.fun") })
	app := &App{store: fs, now: func() time.Time { return botTestNow }}
	engine.GET("/admin/bots/:game_mode/:competition_id", app.HandleAdminGetBots)
	engine.PUT("/admin/bots/:game_mode/:competition_id", app.HandleAdminSetBots)
	var reader *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)
	return w
}

func leaguePath(fs *botFakeStore) string { return "/admin/bots/league/" + fs.league.ID.String() }

func TestSetBotsPlansJoinsInsideTheWindow(t *testing.T) {
	fs := newBotStore()
	reused := models.User{PrivyUserID: models.NewBotUserID(), Username: "Rosa Wagmi"}
	fs.idle = []models.User{reused}
	w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(20, len(fs.entries)))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	if len(fs.entries) != 20 {
		t.Fatalf("entries = %d, want 20", len(fs.entries))
	}
	if len(fs.created) != 19 {
		t.Fatalf("new bots = %d, want 19 beside the one reused", len(fs.created))
	}
	if fs.entries[0].BotUserID != reused.PrivyUserID {
		t.Errorf("the idle bot was not reused first")
	}
	for _, bot := range fs.created {
		if !models.IsBotUserID(bot.PrivyUserID) || bot.Username == "" || bot.WalletAddress == nil {
			t.Fatalf("new bot %+v lacks the bot prefix, a name or a wallet", bot)
		}
		if bot.Username == "Degen Gino" || bot.Username == "satoshi_fan99" {
			t.Fatalf("new bot copies the real name %q", bot.Username)
		}
	}
	for _, e := range fs.entries {
		if e.JoinAt.Before(botTestNow) || !e.JoinAt.Before(fs.league.EnrollmentEnd) {
			t.Fatalf("join at %s is outside the enrollment window", e.JoinAt)
		}
	}
	if len(fs.audits) != 1 || fs.audits[0].Action != "bots_set" {
		t.Fatalf("audits = %+v, want one bots_set row", fs.audits)
	}
	var body adminBotsResponse
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if body.TargetCount != 20 || body.BotsPlanned != 20 || body.BotsJoined != 0 {
		t.Errorf("response = %+v", body)
	}
}

func TestSetBotsRefusesALeagueThatIsNotXPOnly(t *testing.T) {
	fs := newBotStore()
	fs.league.EntryFee = 500
	w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(10, len(fs.entries)))
	if w.Code != http.StatusConflict || !bytes.Contains(w.Body.Bytes(), []byte("not_xp_only")) {
		t.Fatalf("status = %d, body %s, want 409 not_xp_only", w.Code, w.Body)
	}
	if len(fs.entries) != 0 || len(fs.audits) != 0 {
		t.Fatal("a refused raise wrote something")
	}
}

// The store refuses a plan made from a read that the join tick or another
// save has changed since. The operator gets a code, not a 500, and no audit
// row claims a change.
func TestSetBotsAnswersAStalePlanWithAConflict(t *testing.T) {
	fs := newBotStore()
	fs.applyErr = store.ErrBotPlanStale
	w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(10, len(fs.entries)))
	if w.Code != http.StatusConflict || !bytes.Contains(w.Body.Bytes(), []byte("bots_changed")) {
		t.Fatalf("status = %d, body %s, want 409 bots_changed", w.Code, w.Body)
	}
	if len(fs.audits) != 0 {
		t.Fatal("a refused plan wrote an audit row")
	}
}

func TestSetBotsRefusesAClosedEnrollment(t *testing.T) {
	fs := newBotStore()
	fs.league.EnrollmentEnd = botTestNow.Add(-time.Minute)
	w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(10, len(fs.entries)))
	if w.Code != http.StatusConflict || !bytes.Contains(w.Body.Bytes(), []byte("enrollment_closed")) {
		t.Fatalf("status = %d, body %s, want 409 enrollment_closed", w.Code, w.Body)
	}
}

func TestSetBotsKeepsJoinedBotsAfterTheStart(t *testing.T) {
	fs := newBotStore()
	fs.league.StartTime = botTestNow.Add(-time.Hour)
	joined := botTestNow.Add(-2 * time.Hour)
	fs.entries = []models.BotEntry{
		{BotUserID: models.NewBotUserID(), JoinAt: joined, JoinedAt: &joined},
		{BotUserID: models.NewBotUserID(), JoinAt: botTestNow.Add(time.Hour)},
	}
	if w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(1, len(fs.entries))); w.Code != http.StatusOK {
		t.Fatalf("removing a planned bot: status = %d, body %s", w.Code, w.Body)
	}
	if len(fs.entries) != 1 || fs.entries[0].JoinedAt == nil {
		t.Fatalf("entries = %+v, want only the joined bot", fs.entries)
	}
	w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(0, len(fs.entries)))
	if w.Code != http.StatusConflict || !bytes.Contains(w.Body.Bytes(), []byte(errBotLeagueStarted)) {
		t.Fatalf("status = %d, body %s, want 409 league_started", w.Code, w.Body)
	}
	if len(fs.entries) != 1 {
		t.Fatal("a refused removal removed a bot")
	}
}

func TestSetBotsRemovesJoinedBotsBeforeTheStart(t *testing.T) {
	fs := newBotStore()
	joined := botTestNow.Add(-30 * time.Minute)
	fs.entries = []models.BotEntry{{BotUserID: models.NewBotUserID(), JoinAt: joined, JoinedAt: &joined}}
	if w := serveBots(fs, http.MethodPut, leaguePath(fs), setBody(0, len(fs.entries))); w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	if len(fs.entries) != 0 {
		t.Fatalf("entries = %d, want 0", len(fs.entries))
	}
}

func TestBotEndpointsValidateTheirInput(t *testing.T) {
	fs := newBotStore()
	cases := []struct {
		method, path string
		body         any
		want         int
	}{
		{http.MethodPut, leaguePath(fs), setBody(MaxBotsPerCompetition+1, 0), http.StatusBadRequest},
		{http.MethodPut, leaguePath(fs), setBody(-1, 0), http.StatusBadRequest},
		{http.MethodPut, leaguePath(fs), map[string]string{}, http.StatusBadRequest},
		{http.MethodGet, "/admin/bots/chess/" + fs.league.ID.String(), nil, http.StatusBadRequest},
		{http.MethodGet, "/admin/bots/league/not-a-uuid", nil, http.StatusBadRequest},
		{http.MethodGet, "/admin/bots/fly_high/" + fs.league.ID.String(), nil, http.StatusUnprocessableEntity},
		{http.MethodGet, "/admin/bots/league/" + uuid.NewString(), nil, http.StatusNotFound},
	}
	for _, tc := range cases {
		if w := serveBots(fs, tc.method, tc.path, tc.body); w.Code != tc.want {
			t.Errorf("%s %s: status = %d, want %d (body %s)", tc.method, tc.path, w.Code, tc.want, w.Body)
		}
	}
}

func TestGetBotsCountsRealPlayersAndBots(t *testing.T) {
	fs := newBotStore()
	bot := models.NewBotUserID()
	joined := botTestNow
	fs.participants = []models.LeagueParticipant{{UserID: "did:privy:a"}, {UserID: "did:privy:b"}, {UserID: bot}}
	fs.entries = []models.BotEntry{{BotUserID: bot, JoinedAt: &joined}, {BotUserID: models.NewBotUserID()}}
	w := serveBots(fs, http.MethodGet, leaguePath(fs), nil)
	var body adminBotsResponse
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", w.Code, w.Body)
	}
	if body.RealPlayers != 2 || body.BotsJoined != 1 || body.BotsPlanned != 1 || body.Refusal != "" || !body.CanRemoveJoined {
		t.Errorf("response = %+v", body)
	}
}

func TestBotsToRemoveTakesTheLatestPlannedFirst(t *testing.T) {
	joined := botTestNow
	early := models.BotEntry{BotUserID: models.NewBotUserID(), JoinAt: botTestNow.Add(time.Hour)}
	late := models.BotEntry{BotUserID: models.NewBotUserID(), JoinAt: botTestNow.Add(5 * time.Hour)}
	in := models.BotEntry{BotUserID: models.NewBotUserID(), JoinedAt: &joined}
	rng := rand.New(rand.NewPCG(1, 2))
	got, refusal := botsToRemove(rng, []models.BotEntry{early, in, late}, 1, false)
	if refusal != "" || len(got) != 1 || got[0].BotUserID != late.BotUserID {
		t.Fatalf("got %+v %q, want the late planned bot", got, refusal)
	}
	if _, refusal := botsToRemove(rng, []models.BotEntry{early, in, late}, 3, false); refusal != errBotLeagueStarted {
		t.Fatalf("refusal = %q, want %q", refusal, errBotLeagueStarted)
	}
	got, _ = botsToRemove(rng, []models.BotEntry{early, in, late}, 3, true)
	if len(got) != 3 {
		t.Fatalf("got %d, want 3", len(got))
	}
}
