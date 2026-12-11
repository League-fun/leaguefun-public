package handlers

// leagues_membership_test.go builds a handler-level harness for HandleJoinLeague
// and HandleCreateLeague's wallet-ownership gate. It mirrors the embedded-nil-
// interface fake-store convention of scheduler/leagues_nonce_test.go and
// api/handlers/admin_wallets_test.go: every fake repo embeds the real store
// interface (nil), so any method not wired here panics loudly instead of
// silently returning a zero value — the panic on
// PendingLeagueParticipant().Create / PendingLeague().Create IS the "no row is
// written on a rejected request" proof. The spy ownership checker
// (spyOwnershipChecker) is the one defined in wallet_membership_test.go.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// errMembershipNotFound is the fake store's IsErrNotFound sentinel — stands in
// for gorm.ErrRecordNotFound so fake repos can signal "not found" without a
// real DB dependency.
var errMembershipNotFound = errors.New("leagues_membership_test: not found")

// --- fake store -------------------------------------------------------------

type fakeMembershipStore struct {
	store.Store

	userRepo               *fakeMembershipUserRepo
	leagueRepo             *fakeMembershipLeagueRepo
	leagueParticipantRepo  *fakeMembershipLeagueParticipantRepo
	pendingParticipantRepo *fakeMembershipPendingParticipantRepo
	voucherRepo            *fakeMembershipVoucherRepo
	pendingLeagueRepo      *fakeMembershipPendingLeagueRepo
}

var _ store.Store = (*fakeMembershipStore)(nil)

func (f *fakeMembershipStore) ScheduledJob() store.ScheduledJobRepo { panic("ScheduledJob") }
func (f *fakeMembershipStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	panic("ScheduledJobFire")
}

func (f *fakeMembershipStore) User() store.UserRepo     { return f.userRepo }
func (f *fakeMembershipStore) League() store.LeagueRepo { return f.leagueRepo }
func (f *fakeMembershipStore) LeagueParticipant() store.LeagueParticipantRepo {
	return f.leagueParticipantRepo
}
func (f *fakeMembershipStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	return f.pendingParticipantRepo
}
func (f *fakeMembershipStore) Voucher() store.VoucherRepo             { return f.voucherRepo }
func (f *fakeMembershipStore) PendingLeague() store.PendingLeagueRepo { return f.pendingLeagueRepo }

func (f *fakeMembershipStore) IsErrNotFound(err error) bool {
	return errors.Is(err, errMembershipNotFound)
}

// --- fake User() ------------------------------------------------------------

// fakeMembershipUserRepo implements only SetWalletAddressIfNull — the join
// path's backfill hook on the fresh-join success path. Every other
// UserRepo method panics via the embedded nil interface.
type fakeMembershipUserRepo struct {
	store.UserRepo

	setWalletIfNullCalls int
}

var _ store.UserRepo = (*fakeMembershipUserRepo)(nil)

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *fakeMembershipUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *fakeMembershipUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *fakeMembershipUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *fakeMembershipUserRepo) SetWalletAddressIfNull(context.Context, models.UserID, string) error {
	r.setWalletIfNullCalls++
	return nil
}

// --- fake League() -----------------------------------------------------------

type fakeMembershipLeagueRepo struct {
	store.LeagueRepo

	league models.League

	existsByName    bool
	existsByNameErr error

	// findByEntryCodeOpen is what HandleCreateLeague's collision check reads.
	// A nil slice (the zero value) means "code is free", which is what every
	// pre-existing test in this file wants without saying so.
	findByEntryCodeOpen     []models.League
	findByEntryCodeOpenErr  error
	findByEntryCodeOpenCode string
	findByEntryCodeOpenCall int
}

var _ store.LeagueRepo = (*fakeMembershipLeagueRepo)(nil)

func (r *fakeMembershipLeagueRepo) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	return r.league, nil
}

func (r *fakeMembershipLeagueRepo) ExistsByName(context.Context, string) (bool, error) {
	return r.existsByName, r.existsByNameErr
}

func (r *fakeMembershipLeagueRepo) FindByEntryCodeOpen(_ context.Context, code string) ([]models.League, error) {
	r.findByEntryCodeOpenCall++
	r.findByEntryCodeOpenCode = code
	return r.findByEntryCodeOpen, r.findByEntryCodeOpenErr
}

// --- fake LeagueParticipant() -------------------------------------------------

type fakeMembershipLeagueParticipantRepo struct {
	store.LeagueParticipantRepo

	exists        bool
	discordExists bool
	discordErr    error
}

var _ store.LeagueParticipantRepo = (*fakeMembershipLeagueParticipantRepo)(nil)

func (r *fakeMembershipLeagueParticipantRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	return r.exists, nil
}

func (r *fakeMembershipLeagueParticipantRepo) ExistsDiscordUser(context.Context, models.LeagueID, models.UserID, string) (bool, error) {
	return r.discordExists, r.discordErr
}

// --- fake PendingLeagueParticipant() ------------------------------------------

// fakeMembershipPendingParticipantRepo's Create PANICS by default
// (panicOnCreate defaults false only when a test explicitly opts in via the
// proceed-path recording variant) — this is the proof: a rejected
// join must leave no pending participation row behind, and a passing test
// with no recovered panic is what proves it.
type fakeMembershipPendingParticipantRepo struct {
	store.PendingLeagueParticipantRepo
	mu sync.Mutex

	exists bool

	panicOnCreate bool
	createCalled  bool
	createdRow    models.PendingLeagueParticipant
	deleted       int
	createFn      func(models.PendingLeagueParticipant) error

	// pending is the stored team a replay reads. markMissing makes
	// MarkVoucherSigned find no team, as after a cleanup.
	pending     models.PendingLeagueParticipant
	markMissing bool
	marked      []string
}

var _ store.PendingLeagueParticipantRepo = (*fakeMembershipPendingParticipantRepo)(nil)

func (r *fakeMembershipPendingParticipantRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	return r.exists, nil
}

func (r *fakeMembershipPendingParticipantRepo) GetByLeagueAndUser(context.Context, models.LeagueID, models.UserID) (models.PendingLeagueParticipant, error) {
	return r.pending, nil
}

func (r *fakeMembershipPendingParticipantRepo) MarkVoucherSigned(_ context.Context, _ models.LeagueID, _ models.UserID, wallet string) (bool, error) {
	if r.markMissing {
		return false, nil
	}
	r.marked = append(r.marked, wallet)
	return true, nil
}

func (r *fakeMembershipPendingParticipantRepo) Create(_ context.Context, p models.PendingLeagueParticipant) error {
	if r.panicOnCreate {
		panic("fakeMembershipPendingParticipantRepo: Create must not be called on a rejected/resume join (VOUC-03)")
	}
	r.mu.Lock()
	r.createCalled = true
	r.createdRow = p
	r.mu.Unlock()
	if r.createFn != nil {
		return r.createFn(p)
	}
	return nil
}

// --- fake Voucher() ------------------------------------------------------------

type fakeMembershipVoucherRepo struct {
	store.VoucherRepo

	unconsumedByUserAndLeague    models.Voucher
	unconsumedByUserAndLeagueErr error

	unconsumedByWalletAndLeague    models.Voucher
	unconsumedByWalletAndLeagueErr error

	createCalled bool
	created      []models.Voucher
}

var _ store.VoucherRepo = (*fakeMembershipVoucherRepo)(nil)

func (r *fakeMembershipVoucherRepo) GetLatestUnconsumedByUserAndLeague(context.Context, models.UserID, models.LeagueID, string) (models.Voucher, error) {
	return r.unconsumedByUserAndLeague, r.unconsumedByUserAndLeagueErr
}

func (r *fakeMembershipVoucherRepo) GetLatestUnconsumedByWalletAndLeague(context.Context, string, models.LeagueID, string) (models.Voucher, error) {
	return r.unconsumedByWalletAndLeague, r.unconsumedByWalletAndLeagueErr
}

func (r *fakeMembershipVoucherRepo) Create(_ context.Context, v models.Voucher) error {
	r.createCalled = true
	r.created = append(r.created, v)
	return nil
}

// --- fake PendingLeague() -------------------------------------------------------

// fakeMembershipPendingLeagueRepo.Create PANICS by default, mirroring
// fakeMembershipPendingParticipantRepo — the create-league analogue of that
// proof: a rejected create must leave no pending_leagues row behind.
type fakeMembershipPendingLeagueRepo struct {
	store.PendingLeagueRepo

	// createErr makes Create fail, as a lost name race does.
	createErr error

	byName    models.PendingLeague
	byNameErr error

	panicOnCreate bool
	createCalled  bool

	creatorWallet *string

	// markMissing makes MarkVoucherSigned find no pending league, as after a
	// cleanup.
	markMissing bool
	marked      []models.LeagueID
}

func (r *fakeMembershipPendingLeagueRepo) MarkVoucherSigned(_ context.Context, id models.LeagueID) (bool, error) {
	if r.markMissing {
		return false, nil
	}
	r.marked = append(r.marked, id)
	return true, nil
}

var _ store.PendingLeagueRepo = (*fakeMembershipPendingLeagueRepo)(nil)

func (r *fakeMembershipPendingLeagueRepo) BindCreatorWallet(_ context.Context, _ models.LeagueID, wallet string) (string, error) {
	if r.creatorWallet == nil {
		r.creatorWallet = &wallet
	}
	return *r.creatorWallet, nil
}

func (r *fakeMembershipPendingLeagueRepo) GetByName(context.Context, string) (models.PendingLeague, error) {
	return r.byName, r.byNameErr
}

func (r *fakeMembershipPendingLeagueRepo) Create(_ context.Context, l models.PendingLeague) (models.PendingLeague, error) {
	if r.panicOnCreate {
		panic("fakeMembershipPendingLeagueRepo: Create must not be called on a rejected create (VOUC-03 analogue)")
	}
	r.createCalled = true
	if r.createErr != nil {
		return models.PendingLeague{}, r.createErr
	}
	l.ID = uuid.New()
	return l, nil
}

// --- fixtures ------------------------------------------------------------------

// membershipSupportedCoins / membershipCaptain / membershipPlayers are the
// fixed team shape every join test submits.
var (
	membershipSupportedCoins = []models.CoinID{"btc", "eth", "sol", "ada", "xrp"}
	membershipCaptain        = models.CoinID("btc")
	membershipPlayers        = []models.CoinID{"eth", "sol", "ada", "xrp"}
)

// membershipScheduledLeague builds a scheduled (EntryCode == nil) league with
// an open enrollment window and a non-nil ContractLeagueID, so the join path's
// entry-code gate is skipped and the on-chain-live check passes.
func membershipScheduledLeague() models.League {
	now := time.Now()
	contractID := uint64(42)
	return models.League{
		ID:               uuid.New(),
		Name:             "Membership Test League",
		EntryCode:        nil,
		EnrollmentStart:  now.Add(-time.Hour),
		EnrollmentEnd:    now.Add(time.Hour),
		StartTime:        now.Add(time.Hour),
		EndTime:          now.Add(2 * time.Hour),
		EntryFee:         0,
		SupportedCoins:   membershipSupportedCoins,
		LeagueType:       "scheduled",
		ContractLeagueID: &contractID,
	}
}

// newMembershipTestVoucherService builds a real, fully-functional
// *gateway.VoucherService from a deterministic throwaway key (no funds,
// test-only — same key already used by scheduler/leagues_nonce_test.go).
// mockNonce="0" makes resolveNonce return a fixed nonce without touching
// gatewayClient (which stays nil apart from .Address), so voucher signing
// completes with no network/RPC dependency. A real (not zero-value)
// VoucherService is required: VoucherService's fields are unexported, and
// signing a zero-value one panics on a nil chainID/private key — the plan's
// gate tests instead prove "never reached" via the panicking fake store, not
// via a broken VoucherService.
func newMembershipTestVoucherService(t *testing.T) *gateway.VoucherService {
	t.Helper()
	stubClient := &gateway.Client{Address: common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")}
	vs, err := gateway.NewVoucherService(
		"ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
		stubClient, big.NewInt(31337), time.Hour, "0",
	)
	if err != nil {
		t.Fatalf("build test voucher service: %v", err)
	}
	return vs
}

// newLeagueMembershipHarness wires a gin engine exposing both gated endpoints
// (HandleJoinLeague and HandleCreateLeague) against a real *App backed by the
// fake store above, with a tiny middleware standing in for mw.Authenticated()'s
// "user" context key.
func newLeagueMembershipHarness(t *testing.T, fs *fakeMembershipStore, checker walletOwnershipChecker, user models.User) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)

	app := &App{
		store:            fs,
		VoucherService:   newMembershipTestVoucherService(t),
		WalletMembership: checker,
		TokenDecimals:    6,
	}

	injectUser := func(c *gin.Context) {
		c.Set("user", user)
		c.Next()
	}

	engine := gin.New()
	engine.POST("/leagues/:league_id/join", injectUser, app.HandleJoinLeague)
	engine.POST("/leagues", injectUser, app.HandleCreateLeague)
	return engine
}

func newDiscordJoinHarness(t *testing.T, fs *fakeMembershipStore, checker walletOwnershipChecker, user models.User, discordID string, member discord.Member) *gin.Engine {
	t.Helper()
	gin.SetMode(gin.TestMode)
	mock := &privy.MockResolver{}
	mock.SetDiscordUserID(user.PrivyUserID, discordID)
	app := &App{
		store: fs, VoucherService: newMembershipTestVoucherService(t), WalletMembership: checker,
		TokenDecimals: 6, PrivyDiscord: mock,
	}
	app.ConfigureDiscordEligibility(&eligibilityMembers{member: member}, 30)
	engine := gin.New()
	engine.POST("/leagues/:league_id/join", func(c *gin.Context) {
		c.Set("user", user)
		app.HandleJoinLeague(c)
	})
	return engine
}

func newDiscordJoinHarnessWithResolvers(t *testing.T, fs *fakeMembershipStore, checker walletOwnershipChecker, user models.User, resolver privy.DiscordIDResolver, members *eligibilityMembers) *gin.Engine {
	t.Helper()
	app := &App{
		store: fs, VoucherService: newMembershipTestVoucherService(t), WalletMembership: checker,
		TokenDecimals: 6, PrivyDiscord: resolver,
	}
	app.ConfigureDiscordEligibility(members, 30)
	engine := gin.New()
	engine.POST("/leagues/:league_id/join", func(c *gin.Context) {
		c.Set("user", user)
		app.HandleJoinLeague(c)
	})
	return engine
}

func joinRequestBody(t *testing.T, walletAddress string, captain models.CoinID, players []models.CoinID) []byte {
	t.Helper()
	body, err := json.Marshal(apimodels.JoinLeagueRequest{
		Captain:       captain,
		Players:       players,
		WalletAddress: walletAddress,
	})
	if err != nil {
		t.Fatalf("marshal join request: %v", err)
	}
	return body
}

func doJoinLeague(engine *gin.Engine, leagueID uuid.UUID, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/leagues/"+leagueID.String()+"/join", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func decodeErrorBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var decoded map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("failed to decode body: %v (body=%s)", err, rec.Body.String())
	}
	return decoded
}

// --- Task 1: HandleJoinLeague ---------------------------------------------------

func TestHandleJoinLeague_WalletNotOwned(t *testing.T) {
	league := membershipScheduledLeague()
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-join-not-owned"}

	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: false, panicOnCreate: true},
		voucherRepo:            &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	body := joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers)
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (body %s)", rec.Code, rec.Body.String())
	}
	decoded := decodeErrorBody(t, rec)
	if len(decoded) != 1 {
		t.Fatalf("expected exactly one key in body, got %v", decoded)
	}
	if decoded["error"] != "wallet_not_owned" {
		t.Fatalf("expected error=wallet_not_owned, got %v", decoded)
	}
	// fs.pendingParticipantRepo.panicOnCreate == true above: reaching this
	// assertion at all (no panic propagated out of ServeHTTP) IS the proof
	// that PendingLeagueParticipant().Create was never called.
	if fs.pendingParticipantRepo.createCalled {
		t.Fatalf("PendingLeagueParticipant().Create was called on a rejected join")
	}
}

func TestHandleJoinLeague_WalletOwned_Proceeds(t *testing.T) {
	league := membershipScheduledLeague()
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-join-owned"}

	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: false, panicOnCreate: false},
		voucherRepo:            &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	body := joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers)
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if !fs.pendingParticipantRepo.createCalled {
		t.Fatalf("PendingLeagueParticipant().Create was never called on an owned/fresh join")
	}
	if checker.isOwnedCalls != 1 {
		t.Fatalf("expected exactly 1 IsOwned call, got %d", checker.isOwnedCalls)
	}
}

func TestHandleJoinLeague_DiscordRefusalWritesNoPendingRow(t *testing.T) {
	league := membershipScheduledLeague()
	guildID := "12345678901234567"
	league.DiscordGuildID = &guildID
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:discord-refused"}
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{panicOnCreate: true}, voucherRepo: &fakeMembershipVoucherRepo{},
	}
	engine := newDiscordJoinHarness(t, fs, &spyOwnershipChecker{owned: true}, user, snowflakeAt(time.Now().Add(-time.Hour)), discord.Member{})
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
	if rec.Code != http.StatusForbidden || fs.pendingParticipantRepo.createCalled {
		t.Fatalf("status=%d body=%s pending=%v", rec.Code, rec.Body.String(), fs.pendingParticipantRepo.createCalled)
	}
}

func TestHandleJoinLeague_AllowedPendingCarriesDiscordID(t *testing.T) {
	league := membershipScheduledLeague()
	guildID := "12345678901234567"
	league.DiscordGuildID = &guildID
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:discord-allowed"}
	discordID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{}, voucherRepo: &fakeMembershipVoucherRepo{},
	}
	engine := newDiscordJoinHarness(t, fs, &spyOwnershipChecker{owned: true}, user, discordID, discord.Member{})
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if got := fs.pendingParticipantRepo.createdRow.DiscordUserID; got == nil || *got != discordID {
		t.Fatalf("pending DiscordUserID = %v, want %s", got, discordID)
	}
}

func TestHandleJoinLeague_SecondPrivyUserWithSameDiscordIDIsRefused(t *testing.T) {
	league := membershipScheduledLeague()
	guildID := "12345678901234567"
	league.DiscordGuildID = &guildID
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:discord-second"}
	discordID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{discordExists: true},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{panicOnCreate: true}, voucherRepo: &fakeMembershipVoucherRepo{},
	}
	engine := newDiscordJoinHarness(t, fs, &spyOwnershipChecker{owned: true}, user, discordID, discord.Member{})
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
	body := decodeErrorBody(t, rec)
	if rec.Code != http.StatusForbidden || body["code"] != string(RefusalDiscordAlreadyEntered) {
		t.Fatalf("status=%d body=%v", rec.Code, body)
	}
}

func TestHandleJoinLeague_ConcurrentDiscordJoinMapsUniqueViolation(t *testing.T) {
	league := membershipScheduledLeague()
	guildID := "12345678901234567"
	league.DiscordGuildID = &guildID
	discordID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	var mu sync.Mutex
	creates := 0
	repo := &fakeMembershipPendingParticipantRepo{}
	repo.createFn = func(models.PendingLeagueParticipant) error {
		mu.Lock()
		defer mu.Unlock()
		creates++
		if creates == 2 {
			return &pgconn.PgError{Code: pgerrcode.UniqueViolation, ConstraintName: "idx_pending_league_participants_discord_user"}
		}
		return nil
	}
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo: &fakeMembershipLeagueParticipantRepo{}, pendingParticipantRepo: repo,
		voucherRepo: &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: true}
	engines := []*gin.Engine{
		newDiscordJoinHarness(t, fs, checker, models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:first"}, discordID, discord.Member{}),
		newDiscordJoinHarness(t, fs, checker, models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:second"}, discordID, discord.Member{}),
	}
	results := make(chan *httptest.ResponseRecorder, 2)
	for _, engine := range engines {
		go func(engine *gin.Engine) {
			results <- doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
		}(engine)
	}
	statuses := map[int]int{}
	for range engines {
		result := <-results
		statuses[result.Code]++
		if result.Code == http.StatusForbidden {
			body := decodeErrorBody(t, result)
			if body["code"] != string(RefusalDiscordAlreadyEntered) {
				t.Fatalf("refusal body = %v", body)
			}
		}
	}
	if statuses[http.StatusOK] != 1 || statuses[http.StatusForbidden] != 1 {
		t.Fatalf("statuses = %v, want one 200 and one 403", statuses)
	}
}

func TestHandleJoinLeague_OtherUniqueViolationKeepsPendingConflict(t *testing.T) {
	league := membershipScheduledLeague()
	guildID := "12345678901234567"
	league.DiscordGuildID = &guildID
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:other-unique"}
	repo := &fakeMembershipPendingParticipantRepo{createFn: func(models.PendingLeagueParticipant) error {
		return &pgconn.PgError{Code: pgerrcode.UniqueViolation, ConstraintName: "pending_league_participants_pkey"}
	}}
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo: &fakeMembershipLeagueParticipantRepo{}, pendingParticipantRepo: repo,
		voucherRepo: &fakeMembershipVoucherRepo{},
	}
	discordID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	engine := newDiscordJoinHarness(t, fs, &spyOwnershipChecker{owned: true}, user, discordID, discord.Member{})
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
	body := decodeErrorBody(t, rec)
	if rec.Code != http.StatusConflict || body["code"] != nil {
		t.Fatalf("response = %d %v, want the pending-row conflict", rec.Code, body)
	}
}

func TestHandleJoinLeague_DiscordPendingReplayRechecksGate(t *testing.T) {
	oldID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	roleID := "22345678901234567"
	for _, tc := range []struct {
		name     string
		resolver privy.DiscordIDResolver
		members  *eligibilityMembers
		want     int
	}{
		{name: "unlinked", resolver: &privy.MockResolver{}, members: &eligibilityMembers{}, want: http.StatusForbidden},
		{name: "left guild", resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{err: discord.ErrNotMember}, want: http.StatusForbidden},
		{name: "lost role", resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{member: discord.Member{}}, want: http.StatusForbidden},
		{name: "Privy unavailable", resolver: &eligibilityDiscordIDs{err: errors.New("privy down")}, members: &eligibilityMembers{}, want: http.StatusServiceUnavailable},
		{name: "Discord unavailable", resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{err: discord.ErrUnavailable}, want: http.StatusServiceUnavailable},
		{name: "still eligible", resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{member: discord.Member{Roles: []string{roleID}}}, want: http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			league := membershipScheduledLeague()
			guildID := "12345678901234567"
			league.DiscordGuildID = &guildID
			league.DiscordRoleIDs = []string{roleID}
			user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:discord-replay"}
			wallet := "0x222222222222222222222222222222222222222b"
			fs := &fakeMembershipStore{
				userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
				leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{},
				pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: true, panicOnCreate: true},
				voucherRepo: &fakeMembershipVoucherRepo{unconsumedByUserAndLeague: models.Voucher{
					Deadline: time.Now().Add(10 * time.Minute), WalletAddress: &wallet,
				}},
			}
			engine := newDiscordJoinHarnessWithResolvers(t, fs, &spyOwnershipChecker{owned: true}, user, tc.resolver, tc.members)
			rec := doJoinLeague(engine, league.ID, joinRequestBody(t, wallet, membershipCaptain, membershipPlayers))
			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d: %s", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

func TestHandleJoinLeague_MainParticipantGetsConflictBeforeDiscordGate(t *testing.T) {
	league := membershipScheduledLeague()
	guildID := "12345678901234567"
	league.DiscordGuildID = &guildID
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:already-joined"}
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: true},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{}, voucherRepo: &fakeMembershipVoucherRepo{},
	}
	engine := newDiscordJoinHarnessWithResolvers(t, fs, &spyOwnershipChecker{owned: true}, user, &eligibilityDiscordIDs{err: errors.New("privy down")}, &eligibilityMembers{})
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "You have already joined this league") {
		t.Fatalf("response = %d %s", rec.Code, rec.Body.String())
	}
}

func TestHandleJoinLeague_ResumeSkipsMembershipCheck(t *testing.T) {
	league := membershipScheduledLeague()
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-join-resume"}

	victimWallet := "0x222222222222222222222222222222222222222b"
	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: true, panicOnCreate: true},
		voucherRepo: &fakeMembershipVoucherRepo{
			unconsumedByUserAndLeague: models.Voucher{
				Selector:      "0xaabbccdd",
				Nonce:         5,
				Deadline:      time.Now().Add(10 * time.Minute),
				ExpectedValue: "0",
				WalletAddress: &victimWallet,
				Digest:        "0xresumedigest",
				Signature:     "0xresumesig",
			},
			unconsumedByUserAndLeagueErr: nil,
		},
	}
	// owned: false — if requireWalletOwnership were (incorrectly) consulted on
	// the resume branch, this would 403 instead of 200, failing the test.
	checker := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	// The request body names a wallet the caller definitely does not own
	// (distinct from the stored victimWallet too) — the resume path must
	// ignore it entirely and reuse the already-validated stored value.
	body := joinRequestBody(t, "0x333333333333333333333333333333333333333c", membershipCaptain, membershipPlayers)
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if checker.isOwnedCalls != 0 {
		t.Fatalf("expected exactly 0 IsOwned calls on the resume path, got %d", checker.isOwnedCalls)
	}
}

func TestHandleJoinLeague_ValidationStillPrecedesGate(t *testing.T) {
	league := membershipScheduledLeague()
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-join-validation-first"}

	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: false, panicOnCreate: true},
		voucherRepo:            &fakeMembershipVoucherRepo{},
	}
	// owned: false — if the gate ran BEFORE the coin-support validation, this
	// would 403; the test asserts 400 instead, proving validation still runs
	// first.
	checker := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	// "unsupported_coin" is not in league.SupportedCoins.
	body := joinRequestBody(t, "0x111111111111111111111111111111111111111a", "unsupported_coin", membershipPlayers)
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body %s)", rec.Code, rec.Body.String())
	}
	if checker.isOwnedCalls != 0 {
		t.Fatalf("expected 0 IsOwned calls when a pre-existing 400 validation fires first, got %d", checker.isOwnedCalls)
	}
}

// --- Task 2: HandleCreateLeague -------------------------------------------------

func createRequestBody(t *testing.T, name, walletAddress string) []byte {
	t.Helper()
	now := time.Now()
	entryFee := uint(0)
	body, err := json.Marshal(apimodels.CreateLeagueRequest{
		Name:            name,
		EntryCode:       "ABCD12",
		EnrollmentStart: now.Add(time.Hour),
		EnrollmentEnd:   now.Add(2 * time.Hour),
		EndTime:         now.Add(3 * time.Hour),
		EntryFee:        &entryFee,
		Mode:            "auto",
		WalletAddress:   walletAddress,
	})
	if err != nil {
		t.Fatalf("marshal create request: %v", err)
	}
	return body
}

func doCreateLeague(engine *gin.Engine, body []byte) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/leagues", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func TestHandleCreateLeague_WalletNotOwned(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-create-not-owned"}

	fs := &fakeMembershipStore{
		userRepo:          &fakeMembershipUserRepo{},
		leagueRepo:        &fakeMembershipLeagueRepo{existsByName: false},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{byNameErr: errMembershipNotFound, panicOnCreate: true},
		voucherRepo:       &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)
	// app.CgClient is left nil (zero value) on purpose — a nil-pointer panic
	// reaching the CoinGecko call would prove the gate is in the wrong place.

	body := createRequestBody(t, "Never Created League", "0x444444444444444444444444444444444444444d")
	rec := doCreateLeague(engine, body)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (body %s)", rec.Code, rec.Body.String())
	}
	decoded := decodeErrorBody(t, rec)
	if len(decoded) != 1 || decoded["error"] != "wallet_not_owned" {
		t.Fatalf("expected body exactly {error: wallet_not_owned}, got %v", decoded)
	}
	if fs.pendingLeagueRepo.createCalled {
		t.Fatalf("PendingLeague().Create was called on a rejected create")
	}
}

func TestHandleCreateLeagueRefusesInvalidFixedPrizeSplit(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:fixed-split"}
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{panicOnCreate: true}, voucherRepo: &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: true, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)
	now, fee := time.Now(), uint(100)
	body, err := json.Marshal(apimodels.CreateLeagueRequest{
		Name: "Bad Split", EntryCode: "ABCD12", EnrollmentStart: now,
		EnrollmentEnd: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
		EntryFee: &fee, Mode: "auto", WalletAddress: "0x444444444444444444444444444444444444444d",
		FixedPrizeSplitBps: []int{5000, 2000, 3000},
	})
	if err != nil {
		t.Fatal(err)
	}
	rec := doCreateLeague(engine, body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	if checker.isOwnedCalls != 0 || fs.pendingLeagueRepo.createCalled {
		t.Fatal("invalid split reached wallet or persistence work")
	}
}

func TestHandleCreateLeague_ReplaySkipsMembershipCheck(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-create-replay"}
	existingWallet := "0x555555555555555555555555555555555555555e"
	pendingID := uuid.New()

	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{},
		leagueRepo: &fakeMembershipLeagueRepo{
			existsByName: false,
			// A league already holds this code. The replay branch must not
			// care: it returns above the collision check, and a client
			// re-submitting a lost create is re-sending the code of the very
			// league it is recovering. Checking first would turn recovery into
			// a permanent 409 — this is the ordering guard for that.
			findByEntryCodeOpen: []models.League{{Name: "Replayed League"}},
		},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{
			// The replay branch is reachable only for the pending row's own
			// creator (the CreatorUserID gate 409s strangers), so the row must
			// carry the caller's DID for the skip-the-checker claim to be
			// about the replay path and not about the ownership 409.
			byName: models.PendingLeague{ID: pendingID, Name: "Replayed League", CreatorUserID: &user.PrivyUserID},
		},
		voucherRepo: &fakeMembershipVoucherRepo{
			unconsumedByWalletAndLeague: models.Voucher{
				WalletAddress: &existingWallet,
				Deadline:      time.Now().Add(10 * time.Minute),
				ExpectedValue: "0",
				Digest:        "0xreplaydigest",
				Signature:     "0xreplaysig",
				Nonce:         1,
			},
		},
	}
	// owned: false — if the replay branch (incorrectly) consulted the checker,
	// this would 403 instead of 200.
	checker := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	body := createRequestBody(t, "Replayed League", "0x666666666666666666666666666666666666666f")
	rec := doCreateLeague(engine, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if checker.isOwnedCalls != 0 {
		t.Fatalf("expected 0 IsOwned calls on the replay path, got %d", checker.isOwnedCalls)
	}
	if fs.leagueRepo.findByEntryCodeOpenCall != 0 {
		t.Fatalf("the entry-code collision check ran on the replay path (%d calls) — recovery would 409 forever",
			fs.leagueRepo.findByEntryCodeOpenCall)
	}
}

// An open league already holding the rolled entry code must be refused at
// CREATE time. Without this check the duplicate ships silently and the damage
// lands on joiners: HandleGetLeagueByEntryCode answers 409 "ambiguous" while
// both enrollment windows overlap, and the code cannot be changed afterwards,
// so two leagues stay unjoinable for up to 48 hours.
//
// The assertion on the body being EXACTLY {error: entry_code_taken} is the
// contract packages/core narrows on: this 409 shares its status with the two
// name-conflict 409s, and prose is not something the client may branch on.
func TestHandleCreateLeague_EntryCodeTaken(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-create-code-taken"}

	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{},
		leagueRepo: &fakeMembershipLeagueRepo{
			existsByName: false,
			// One open league already holds ABCD12 — the code createRequestBody sends.
			findByEntryCodeOpen: []models.League{{Name: "Incumbent League"}},
		},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{
			byNameErr: errMembershipNotFound,
			// The proof that a refused create writes no row.
			panicOnCreate: true,
		},
		voucherRepo: &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: true, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	body := createRequestBody(t, "Colliding League", "0x888888888888888888888888888888888888888b")
	rec := doCreateLeague(engine, body)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (body %s)", rec.Code, rec.Body.String())
	}
	decoded := decodeErrorBody(t, rec)
	if len(decoded) != 1 || decoded["error"] != "entry_code_taken" {
		t.Fatalf("expected body exactly {error: entry_code_taken}, got %v", decoded)
	}
	if fs.leagueRepo.findByEntryCodeOpenCode != "ABCD12" {
		t.Fatalf("collision check looked up %q, want the request's own code ABCD12",
			fs.leagueRepo.findByEntryCodeOpenCode)
	}
	if fs.pendingLeagueRepo.createCalled {
		t.Fatalf("PendingLeague().Create was called on a create refused for a taken entry code")
	}
}

// A free code must not be refused — the companion to the test above, and the
// one that would fail if the check ever inverted its emptiness test.
//
// The request carries mode "manual" with no coins, which the handler rejects a
// few lines FURTHER DOWN than the collision check. That 400 is the assertion:
// reaching it proves the collision check ran and let the request through. The
// alternative — a valid request — runs on into the CoinGecko call this
// harness deliberately leaves nil, and a nil-pointer panic is not a test
// result.
func TestHandleCreateLeague_FreeEntryCodeIsCheckedAndAllowed(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-create-code-free"}

	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{},
		leagueRepo: &fakeMembershipLeagueRepo{
			existsByName: false,
			// No open league holds it.
			findByEntryCodeOpen: nil,
		},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{
			byNameErr: errMembershipNotFound,
			// Still nothing written: this request is rejected too, just later.
			panicOnCreate: true,
		},
		voucherRepo: &fakeMembershipVoucherRepo{},
	}
	checker := &spyOwnershipChecker{owned: true, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	now := time.Now()
	entryFee := uint(0)
	body, err := json.Marshal(apimodels.CreateLeagueRequest{
		Name:            "Uncontested League",
		EntryCode:       "ZZZZ99",
		EnrollmentStart: now.Add(time.Hour),
		EnrollmentEnd:   now.Add(2 * time.Hour),
		EndTime:         now.Add(3 * time.Hour),
		EntryFee:        &entryFee,
		Mode:            "manual", // with no coins — the downstream 400
		WalletAddress:   "0x999999999999999999999999999999999999999c",
	})
	if err != nil {
		t.Fatalf("marshal create request: %v", err)
	}
	rec := doCreateLeague(engine, body)

	// The check must have RUN against this request's own code — a check that
	// never runs would also "allow".
	if fs.leagueRepo.findByEntryCodeOpenCall != 1 {
		t.Fatalf("FindByEntryCodeOpen called %d times, want exactly 1",
			fs.leagueRepo.findByEntryCodeOpenCall)
	}
	if fs.leagueRepo.findByEntryCodeOpenCode != "ZZZZ99" {
		t.Fatalf("collision check looked up %q, want ZZZZ99", fs.leagueRepo.findByEntryCodeOpenCode)
	}
	// Past the check: the failure is the LATER coin-count 400, not a 409.
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 from the coin-count check downstream of the collision check (body %s)",
			rec.Code, rec.Body.String())
	}
}

func TestHandleCreateLeague_NameTakenStillConflicts(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:membership-create-name-taken"}
	pendingID := uuid.New()

	fs := &fakeMembershipStore{
		userRepo:   &fakeMembershipUserRepo{},
		leagueRepo: &fakeMembershipLeagueRepo{existsByName: false},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{
			byName: models.PendingLeague{ID: pendingID, Name: "Contested League"},
		},
		voucherRepo: &fakeMembershipVoucherRepo{
			unconsumedByWalletAndLeagueErr: errMembershipNotFound,
		},
	}
	checker := &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	body := createRequestBody(t, "Contested League", "0x777777777777777777777777777777777777777a")
	rec := doCreateLeague(engine, body)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (body %s)", rec.Code, rec.Body.String())
	}
	if checker.isOwnedCalls != 0 {
		t.Fatalf("expected 0 IsOwned calls when the replay branch resolves to a 409, got %d", checker.isOwnedCalls)
	}
}

func (f *fakeMembershipStore) Settlement() store.SettlementRepo { panic("Settlement") }

func (r *fakeMembershipUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("fakeMembershipUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *fakeMembershipUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("fakeMembershipUserRepo: GetByReferralWallet not used")
}
