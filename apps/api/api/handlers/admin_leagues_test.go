package handlers_test

// admin_leagues_test.go — external test package for the same reason as
// admin_wallets_test.go (its header comment is canonical): the negative-auth
// cases run against the REAL mw.RequireAdmin() gate, which an internal
// `handlers`-package test cannot import without an import cycle.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// --- fakes: embedded nil interfaces so an unexpected call panics loudly
// (the scheduler/leagues_nonce_test.go convention admin_wallets_test.go cites).

type fakeAdminLeagueRepo struct {
	store.LeagueRepo

	listCalled  bool
	gotFilter   store.LeagueFilter
	gotViewer   *models.User
	leagues     []models.League
	listErr     error
	getByIDErr  error
	getByIDRow  models.League
	getCalledID models.LeagueID
}

func (r *fakeAdminLeagueRepo) List(_ context.Context, filter store.LeagueFilter, user *models.User) ([]models.League, error) {
	r.listCalled = true
	r.gotFilter = filter
	r.gotViewer = user
	return r.leagues, r.listErr
}

func (r *fakeAdminLeagueRepo) GetByID(_ context.Context, id models.LeagueID, user *models.User) (models.League, error) {
	r.getCalledID = id
	r.gotViewer = user
	if r.getByIDErr != nil {
		return models.League{}, r.getByIDErr
	}
	return r.getByIDRow, nil
}

type fakeAdminParticipantRepo struct {
	store.LeagueParticipantRepo

	countCalled  bool
	gotCountIDs  []models.LeagueID
	counts       []int
	participants []models.LeagueParticipant
}

func (r *fakeAdminParticipantRepo) CountBulkByLeagues(_ context.Context, ids []models.LeagueID) ([]int, error) {
	r.countCalled = true
	r.gotCountIDs = ids
	if r.counts != nil {
		return r.counts, nil
	}
	return make([]int, len(ids)), nil
}

func (r *fakeAdminParticipantRepo) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	return r.participants, nil
}

type fakeAdminPendingRepo struct {
	store.PendingLeagueRepo

	listCalled bool
	pending    []models.PendingLeague
}

func (r *fakeAdminPendingRepo) List(context.Context) ([]models.PendingLeague, error) {
	r.listCalled = true
	return r.pending, nil
}

type fakeAdminLeaderboardRepo struct {
	store.LeaderboardRepo

	rows []models.LeagueLeaderboard
}

func (r *fakeAdminLeaderboardRepo) GetByLeagueID(context.Context, models.LeagueID) ([]models.LeagueLeaderboard, error) {
	return r.rows, nil
}

type fakeAdminRewardRepo struct {
	store.RewardRepo

	rows []models.LeagueReward
}

func (r *fakeAdminRewardRepo) GetByLeagueID(context.Context, models.LeagueID) ([]models.LeagueReward, error) {
	return r.rows, nil
}

type fakeLeaguesUserRepo struct {
	store.UserRepo

	gotIDs []models.UserID
	users  map[models.UserID]models.User
}

func (r *fakeLeaguesUserRepo) GetByPrivyIDs(_ context.Context, ids []models.UserID) (map[models.UserID]models.User, error) {
	r.gotIDs = ids
	return r.users, nil
}

type fakeAdminMatchRepo struct {
	store.MatchRepo
	matches      []models.Match
	participants []models.MatchParticipant
	err          error
}

func (r *fakeAdminMatchRepo) ListByLeague(context.Context, models.LeagueID) ([]models.Match, []models.MatchParticipant, error) {
	return r.matches, r.participants, r.err
}

type fakeLeaguesStore struct {
	matchRepo *fakeAdminMatchRepo
	store.Store

	leagueRepo      *fakeAdminLeagueRepo
	participantRepo *fakeAdminParticipantRepo
	pendingRepo     *fakeAdminPendingRepo
	leaderboardRepo *fakeAdminLeaderboardRepo
	rewardRepo      *fakeAdminRewardRepo
	userRepo        *fakeLeaguesUserRepo
}

func (f *fakeLeaguesStore) Match() store.MatchRepo   { return f.matchRepo }
func (f *fakeLeaguesStore) League() store.LeagueRepo { return f.leagueRepo }
func (f *fakeLeaguesStore) LeagueParticipant() store.LeagueParticipantRepo {
	return f.participantRepo
}
func (f *fakeLeaguesStore) PendingLeague() store.PendingLeagueRepo { return f.pendingRepo }
func (f *fakeLeaguesStore) Leaderboard() store.LeaderboardRepo     { return f.leaderboardRepo }
func (f *fakeLeaguesStore) XP() store.XPRepo                       { panic("XP") }
func (f *fakeLeaguesStore) Reward() store.RewardRepo               { return f.rewardRepo }
func (f *fakeLeaguesStore) User() store.UserRepo                   { return f.userRepo }
func (f *fakeLeaguesStore) IsErrNotFound(err error) bool {
	return err == gorm.ErrRecordNotFound
}

func newLeaguesStore() *fakeLeaguesStore {
	return &fakeLeaguesStore{
		matchRepo:       &fakeAdminMatchRepo{},
		leagueRepo:      &fakeAdminLeagueRepo{},
		participantRepo: &fakeAdminParticipantRepo{},
		pendingRepo:     &fakeAdminPendingRepo{},
		leaderboardRepo: &fakeAdminLeaderboardRepo{},
		rewardRepo:      &fakeAdminRewardRepo{},
		userRepo:        &fakeLeaguesUserRepo{users: map[models.UserID]models.User{}},
	}
}

// newLeaguesEngine wires the REAL admin gate in front of the real handlers,
// mirroring admin_wallets_test.go's newTestEngine. TokenDecimals is 6 (USDC).
func newLeaguesEngine(fs *fakeLeaguesStore) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)

	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.GET("/leagues", app.HandleAdminListLeagues)
	admin.GET("/leagues/:league_id", app.HandleAdminGetLeague)
	return engine
}

func adminLeague(name string, start time.Time) models.League {
	return models.League{
		ID:              models.LeagueID(uuid.New()),
		Name:            name,
		LeagueType:      "scheduled",
		EntryFee:        500, // 5.00 in payment-token minor units
		PrizePool:       "0",
		EnrollmentStart: start.Add(-2 * time.Hour),
		EnrollmentEnd:   start,
		StartTime:       start,
		EndTime:         start.Add(24 * time.Hour),
	}
}

// --- 401: unreachable without a valid admin credential ---

func TestAdminLeagues_Unauthorized(t *testing.T) {
	for _, path := range []string{"/admin/leagues", "/admin/leagues/" + uuid.NewString()} {
		fs := newLeaguesStore()
		engine := newLeaguesEngine(fs)

		rec := doRequest(engine, path, "")
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s: status = %d, want 401", path, rec.Code)
		}
		if fs.leagueRepo.listCalled || fs.pendingRepo.listCalled {
			t.Fatalf("%s: handler body ran on a 401 path", path)
		}
	}
}

// --- list: sorting, pagination, decimals, pending ---

func TestAdminListLeagues_Success(t *testing.T) {
	older := adminLeague("Older", time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC))
	newer := adminLeague("Newer", time.Date(2026, 8, 20, 0, 0, 0, 0, time.UTC))
	newer.PrizePool = "12345678" // 12.345678 at 6 decimals
	code := "ABCD12"
	newer.EntryCode = &code

	fs := newLeaguesStore()
	// Store returns oldest-first — the handler must re-sort newest-first.
	fs.leagueRepo.leagues = []models.League{older, newer}
	fs.participantRepo.counts = []int{7, 3}
	fs.pendingRepo.pending = []models.PendingLeague{{
		ID:         models.LeagueID(uuid.New()),
		Name:       "Stuck league",
		LeagueType: "custom",
		EntryFee:   250,
		CreatedAt:  time.Date(2026, 8, 30, 12, 0, 0, 0, time.UTC),
	}}
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}

	var body struct {
		Total   int `json:"total"`
		Leagues []struct {
			ID               string  `json:"id"`
			Name             string  `json:"name"`
			EntryCode        *string `json:"entry_code"`
			EntryFee         uint    `json:"entry_fee"`
			EntryFeeDecimal  string  `json:"entry_fee_decimal"`
			PrizePool        string  `json:"prize_pool"`
			PrizePoolDecimal string  `json:"prize_pool_decimal"`
			ParticipantCount int     `json:"participant_count"`
		} `json:"leagues"`
		PendingLeagues []struct {
			Name            string `json:"name"`
			EntryFeeDecimal string `json:"entry_fee_decimal"`
		} `json:"pending_leagues"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v (body %s)", err, rec.Body.String())
	}

	if body.Total != 2 || len(body.Leagues) != 2 {
		t.Fatalf("total=%d len=%d, want 2/2", body.Total, len(body.Leagues))
	}
	if body.Leagues[0].Name != "Newer" || body.Leagues[1].Name != "Older" {
		t.Errorf("order = [%s, %s], want newest StartTime first", body.Leagues[0].Name, body.Leagues[1].Name)
	}
	// The admin surface does NOT redact entry_code (unlike the public list).
	if body.Leagues[0].EntryCode == nil || *body.Leagues[0].EntryCode != "ABCD12" {
		t.Errorf("entry_code = %v, want ABCD12", body.Leagues[0].EntryCode)
	}
	if body.Leagues[0].EntryFeeDecimal != "5.00" {
		t.Errorf("entry_fee_decimal = %q, want 5.00 (500 minor units)", body.Leagues[0].EntryFeeDecimal)
	}
	if body.Leagues[0].PrizePoolDecimal != "12.345678" {
		t.Errorf("prize_pool_decimal = %q, want 12.345678", body.Leagues[0].PrizePoolDecimal)
	}
	// Counts must follow the SORTED page order, not the store order.
	if body.Leagues[0].ParticipantCount != 7 || body.Leagues[1].ParticipantCount != 3 {
		t.Errorf("participant counts = [%d, %d], want [7, 3] (aligned to sorted page)",
			body.Leagues[0].ParticipantCount, body.Leagues[1].ParticipantCount)
	}
	if fs.participantRepo.gotCountIDs[0] != newer.ID {
		t.Error("CountBulkByLeagues was not called with the sorted page's ids")
	}

	if len(body.PendingLeagues) != 1 || body.PendingLeagues[0].Name != "Stuck league" {
		t.Fatalf("pending_leagues = %+v, want the one stuck league", body.PendingLeagues)
	}
	if body.PendingLeagues[0].EntryFeeDecimal != "2.50" {
		t.Errorf("pending entry_fee_decimal = %q, want 2.50", body.PendingLeagues[0].EntryFeeDecimal)
	}

	// The visibility bypass: the viewer must be nil (trusted internal path), never a
	// sentinel user that would filter private leagues out of the admin view.
	if fs.leagueRepo.gotViewer != nil {
		t.Error("List was called with a non-nil viewer — private leagues would be hidden")
	}
}

func TestAdminListLeagues_Pagination(t *testing.T) {
	base := time.Date(2026, 8, 1, 0, 0, 0, 0, time.UTC)
	var leagues []models.League
	for i := range 5 {
		leagues = append(leagues, adminLeague("L", base.Add(time.Duration(i)*time.Hour)))
	}

	fs := newLeaguesStore()
	fs.leagueRepo.leagues = leagues
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues?limit=2&offset=4", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	var body struct {
		Total   int               `json:"total"`
		Leagues []json.RawMessage `json:"leagues"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.Total != 5 {
		t.Errorf("total = %d, want 5 (all matches, not the page)", body.Total)
	}
	if len(body.Leagues) != 1 {
		t.Errorf("page len = %d, want 1 (offset 4 of 5)", len(body.Leagues))
	}

	// Offset past the end is an empty page, not an error or a panic.
	rec = doRequest(engine, "/admin/leagues?offset=999", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("offset past end: status = %d, want 200", rec.Code)
	}
}

func TestAdminListLeagues_FilterPassThrough(t *testing.T) {
	fs := newLeaguesStore()
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues?enrollment_status=enrolling&league_type=custom", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if fs.leagueRepo.gotFilter.EnrollmentStatus != store.EnrollmentEnrolling {
		t.Errorf("enrollment_status not forwarded: got %q", fs.leagueRepo.gotFilter.EnrollmentStatus)
	}
	if fs.leagueRepo.gotFilter.LeagueType != "custom" {
		t.Errorf("league_type not forwarded: got %q", fs.leagueRepo.gotFilter.LeagueType)
	}
}

func TestAdminListLeagues_EmptyRendersArrays(t *testing.T) {
	fs := newLeaguesStore()
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("decode: %v", err)
	}
	for _, key := range []string{"leagues", "pending_leagues"} {
		if string(m[key]) != "[]" {
			t.Errorf("%s = %s, want [] (never null)", key, m[key])
		}
	}
}

func TestAdminListLeagues_BadParams(t *testing.T) {
	cases := []string{
		"?limit=0", "?limit=-1", "?limit=201", "?limit=abc",
		"?offset=-1", "?offset=abc",
		"?enrollment_status=bogus", "?league_type=bogus",
	}
	for _, query := range cases {
		t.Run(query, func(t *testing.T) {
			fs := newLeaguesStore()
			engine := newLeaguesEngine(fs)

			rec := doRequest(engine, "/admin/leagues"+query, "Bearer testkey")
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (body %s)", rec.Code, rec.Body.String())
			}
			if fs.leagueRepo.listCalled {
				t.Fatal("store was called despite an invalid param")
			}
		})
	}
}

// --- detail: roster + leaderboard + rewards, username join, claim state ---

func TestAdminGetLeague_Success(t *testing.T) {
	league := adminLeague("Finalized", time.Date(2026, 8, 10, 0, 0, 0, 0, time.UTC))
	winner := models.UserID("did:privy:winner")
	loser := models.UserID("did:privy:loser")
	winnerWallet := "0x8ba1f109551bd432803012645ac136ddd64dba72"
	claimedAt := time.Date(2026, 8, 12, 9, 0, 0, 0, time.UTC)
	txHash := "0xdeadbeef"

	fs := newLeaguesStore()
	fs.leagueRepo.getByIDRow = league
	fs.participantRepo.participants = []models.LeagueParticipant{
		{LeagueID: league.ID, UserID: winner, WalletAddress: winnerWallet, Captain: "bitcoin", Players: []string{"ethereum", "solana"}, JoinedAt: claimedAt.Add(-72 * time.Hour)},
		{LeagueID: league.ID, UserID: loser, WalletAddress: "0x0000000000000000000000000000000000000001", Captain: "dogecoin", Players: []string{"pepe"}, JoinedAt: claimedAt.Add(-71 * time.Hour)},
	}
	fs.leaderboardRepo.rows = []models.LeagueLeaderboard{
		{LeagueID: league.ID, UserID: winner, WalletAddress: winnerWallet, Rank: 1, TotalPoints: 42.5, LpEarned: 10},
		{LeagueID: league.ID, UserID: loser, WalletAddress: "0x0000000000000000000000000000000000000001", Rank: 2, TotalPoints: 1.5, LpEarned: -2},
	}
	fs.rewardRepo.rows = []models.LeagueReward{
		{LeagueID: league.ID, UserID: winner, WalletAddress: winnerWallet, AmountBps: 5000, AmountUSDT: "9500000", Claimed: true, ClaimedAt: &claimedAt, ClaimedTxHash: &txHash},
	}
	// The winner resolves to a username; the loser is deliberately ABSENT from
	// the users map — the handler must degrade to "" rather than fail.
	fs.userRepo.users = map[models.UserID]models.User{
		winner: {PrivyUserID: winner, Username: "satoshi"},
	}
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues/"+uuid.UUID(league.ID).String(), "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}

	var body struct {
		League struct {
			Name             string `json:"name"`
			ParticipantCount int    `json:"participant_count"`
		} `json:"league"`
		Participants []struct {
			UserID        string   `json:"user_id"`
			Username      string   `json:"username"`
			WalletAddress string   `json:"wallet_address"`
			Captain       string   `json:"captain"`
			Players       []string `json:"players"`
			JoinedAt      string   `json:"joined_at"`
		} `json:"participants"`
		Leaderboard []struct {
			Rank        int     `json:"rank"`
			Username    string  `json:"username"`
			TotalPoints float32 `json:"total_points"`
			LpEarned    float64 `json:"lp_earned"`
		} `json:"leaderboard"`
		Rewards []struct {
			Rank          *int    `json:"rank"`
			Username      string  `json:"username"`
			AmountBps     int     `json:"amount_bps"`
			Amount        string  `json:"amount"`
			AmountDecimal string  `json:"amount_decimal"`
			Claimed       bool    `json:"claimed"`
			ClaimedAt     *string `json:"claimed_at"`
			ClaimedTxHash *string `json:"claimed_tx_hash"`
		} `json:"rewards"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v (body %s)", err, rec.Body.String())
	}

	if body.League.Name != "Finalized" || body.League.ParticipantCount != 2 {
		t.Errorf("league header = %+v, want Finalized with 2 participants", body.League)
	}

	if len(body.Participants) != 2 {
		t.Fatalf("participants len = %d, want 2", len(body.Participants))
	}
	if body.Participants[0].Username != "satoshi" {
		t.Errorf("winner username = %q, want satoshi", body.Participants[0].Username)
	}
	if body.Participants[1].Username != "" {
		t.Errorf("unknown user's username = %q, want \"\" (degrade, not fail)", body.Participants[1].Username)
	}
	// wallet.Checksum output — EIP-55, not the stored lowercase.
	if body.Participants[0].WalletAddress != "0x8ba1f109551bD432803012645Ac136ddd64DBA72" {
		t.Errorf("wallet = %q, want the EIP-55 checksum form", body.Participants[0].WalletAddress)
	}
	if body.Participants[0].Captain != "bitcoin" || len(body.Participants[0].Players) != 2 {
		t.Errorf("team = %+v, unexpected", body.Participants[0])
	}

	if len(body.Leaderboard) != 2 || body.Leaderboard[0].Rank != 1 || body.Leaderboard[0].Username != "satoshi" {
		t.Errorf("leaderboard = %+v, unexpected", body.Leaderboard)
	}
	if body.Leaderboard[1].LpEarned != -2 {
		t.Errorf("lp_earned = %v, want -2 (LP can be negative)", body.Leaderboard[1].LpEarned)
	}

	if len(body.Rewards) != 1 {
		t.Fatalf("rewards len = %d, want 1", len(body.Rewards))
	}
	reward := body.Rewards[0]
	if reward.Rank == nil || *reward.Rank != 1 {
		t.Errorf("reward rank = %v, want 1 (joined from the leaderboard row)", reward.Rank)
	}
	if reward.Amount != "9500000" || reward.AmountDecimal != "9.500000" {
		t.Errorf("amount = %q / %q, want 9500000 / 9.500000", reward.Amount, reward.AmountDecimal)
	}
	if !reward.Claimed || reward.ClaimedAt == nil || reward.ClaimedTxHash == nil || *reward.ClaimedTxHash != txHash {
		t.Errorf("claim state = %+v, want claimed with timestamp and tx hash", reward)
	}
}

func TestAdminGetLeague_NotFound(t *testing.T) {
	fs := newLeaguesStore()
	fs.leagueRepo.getByIDErr = gorm.ErrRecordNotFound
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues/"+uuid.NewString(), "Bearer testkey")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (body %s)", rec.Code, rec.Body.String())
	}
}

func TestAdminGetLeague_BadID(t *testing.T) {
	fs := newLeaguesStore()
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues/not-a-uuid", "Bearer testkey")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body %s)", rec.Code, rec.Body.String())
	}
}

func TestAdminGetLeague_EmptySectionsRenderArrays(t *testing.T) {
	league := adminLeague("Fresh", time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC))
	fs := newLeaguesStore()
	fs.leagueRepo.getByIDRow = league
	engine := newLeaguesEngine(fs)

	rec := doRequest(engine, "/admin/leagues/"+uuid.UUID(league.ID).String(), "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("decode: %v", err)
	}
	for _, key := range []string{"participants", "leaderboard", "rewards"} {
		if string(m[key]) != "[]" {
			t.Errorf("%s = %s, want [] (never null)", key, m[key])
		}
	}
}

func TestAdminGetLeagueIncludesMatchScores(t *testing.T) {
	fs := newLeaguesStore()
	league := models.League{ID: uuid.New(), Name: "Matches"}
	fs.leagueRepo.getByIDRow = league
	id := uuid.New()
	zero := float64(0)
	win := float32(1)
	fs.matchRepo.matches = []models.Match{{ID: id, LeagueID: league.ID, RoundNumber: 2}}
	fs.matchRepo.participants = []models.MatchParticipant{
		{MatchID: id, UserID: "winner", Score: &zero, Points: &win},
		{MatchID: id, UserID: "pending", Score: nil, Points: nil},
	}
	fs.userRepo.users["winner"] = models.User{PrivyUserID: "winner", Username: "Winner"}
	engine := newLeaguesEngine(fs)
	req := httptest.NewRequest(http.MethodGet, "/admin/leagues/"+league.ID.String(), nil)
	req.Header.Set("Authorization", "Bearer testkey")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	var body struct {
		Matches []struct {
			Round        int `json:"round_number"`
			Participants []struct {
				Username string   `json:"username"`
				Score    *float64 `json:"score"`
				Points   *float32 `json:"points"`
			} `json:"participants"`
		} `json:"matches"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || len(body.Matches) != 1 {
		t.Fatalf("response: %s", rec.Body.String())
	}
	match := body.Matches[0]
	if match.Round != 2 || len(match.Participants) != 2 || match.Participants[0].Username != "Winner" || match.Participants[0].Score == nil || *match.Participants[0].Score != 0 || match.Participants[1].Points != nil {
		t.Fatalf("match: %+v", match)
	}
}
