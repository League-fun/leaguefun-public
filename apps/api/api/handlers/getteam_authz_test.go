package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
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
	"gorm.io/gorm"
)

// These tests pin HandleGetTeam's authorization: a team's hidden Reserves
// (money-relevant substitute coins in super-subs custom leagues) must be
// revealed ONLY to that team's own owner. Reserves are exposed on no other
// endpoint, so serving them to any viewer of a public/scheduled league would
// leak a competitor's bench.
//
// The assertions run over the RAW decoded JSON map, not a struct round-trip: a
// struct round-trip re-materializes the omitempty field and cannot tell an
// OMITTED `reserves` key from a present-but-empty one. Only the raw map (or raw
// bytes) can prove the key is absent — which is the whole no-existence-leak
// contract of the fix.
//
// getTeamStore is a minimal panic-stub fake store (pattern copied from
// scheduler/probought_test.go): it implements ONLY what HandleGetTeam touches
// (IsErrNotFound, User().GetByPrivyID, League().GetByID,
// LeagueParticipant().GetByLeagueAndUser, Match().GetResolvedByLeagueAndUser and
// Match().GetNextPendingForUser); every other repo/method panics so an
// accidental new dependency is caught loudly.

type getTeamStore struct {
	// Embedded nil interface: methods this fake doesn't define nil-panic
	// loudly (monorepo fake-store convention — see leagues_membership_test.go)
	// instead of breaking the build when the Store interface grows.
	store.Store

	league           models.League
	privateLeague    bool  // League().GetByID → ErrRecordNotFound for an anonymous viewer
	leagueErr        error // League().GetByID hard error (overrides the rows above)
	participation    models.LeagueParticipant
	participationErr error // LeagueParticipant().GetByLeagueAndUser error (e.g. not participating)
	viewerErr        error // User().GetByPrivyID hard error (drives the resolveViewer 5xx path)
	matchErr         error // Match().GetResolvedByLeagueAndUser error (drives the getMatchData 5xx path)
}

func (s *getTeamStore) IsErrNotFound(err error) bool { return errors.Is(err, gorm.ErrRecordNotFound) }

func (s *getTeamStore) IsErrAmbiguousContractID(error) bool {
	panic("getTeamStore: IsErrAmbiguousContractID not used")
}

func (s *getTeamStore) User() store.UserRepo     { return &getTeamUserRepo{s: s} }
func (s *getTeamStore) League() store.LeagueRepo { return &getTeamLeagueRepo{s: s} }
func (s *getTeamStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &getTeamParticipantRepo{s: s}
}
func (s *getTeamStore) Match() store.MatchRepo { return &getTeamMatchRepo{s: s} }

func (s *getTeamStore) CoinSnapshot() store.CoinSnapshotRepo {
	panic("getTeamStore: CoinSnapshot not used")
}
func (s *getTeamStore) Leaderboard() store.LeaderboardRepo {
	panic("getTeamStore: Leaderboard not used")
}
func (s *getTeamStore) XP() store.XPRepo             { panic("XP") }
func (s *getTeamStore) Reward() store.RewardRepo     { panic("getTeamStore: Reward not used") }
func (s *getTeamStore) Referral() store.ReferralRepo { panic("getTeamStore: Referral not used") }
func (s *getTeamStore) ProPurchase() store.ProPurchaseRepo {
	panic("getTeamStore: ProPurchase not used")
}
func (s *getTeamStore) PendingLeague() store.PendingLeagueRepo {
	panic("getTeamStore: PendingLeague not used")
}
func (s *getTeamStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("getTeamStore: PendingLeagueParticipant not used")
}
func (s *getTeamStore) Voucher() store.VoucherRepo { panic("getTeamStore: Voucher not used") }
func (s *getTeamStore) ContractEvent() store.ContractEventRepo {
	panic("getTeamStore: ContractEvent not used")
}
func (s *getTeamStore) ChainSyncState() store.ChainSyncStateRepo {
	panic("getTeamStore: ChainSyncState not used")
}
func (s *getTeamStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("getTeamStore: SchedulerHeartbeat not used")
}
func (s *getTeamStore) Notification() store.NotificationRepo {
	panic("getTeamStore: Notification not used")
}
func (s *getTeamStore) Push() store.PushRepo {
	panic("getTeamStore: Push not used")
}
func (s *getTeamStore) Notify(context.Context, string, string) error {
	panic("getTeamStore: Notify not used")
}
func (s *getTeamStore) WithTx(context.Context, func(store.Store) error) error {
	panic("getTeamStore: WithTx not used")
}

// --- User repo: only GetByPrivyID is reached (via resolveViewer for authed viewers) ---

type getTeamUserRepo struct {
	store.UserRepo
	s *getTeamStore
}

// GetByPrivyID returns a registered user with the requested DID so resolveViewer
// yields a non-anonymous viewer for authed callers. The reserves ownership check
// does NOT depend on this value (it uses the raw context user_id); it only feeds
// league visibility, where a public league is visible to everyone regardless.
func (r *getTeamUserRepo) GetByPrivyID(_ context.Context, id models.UserID) (models.User, error) {
	if r.s.viewerErr != nil {
		return models.User{}, r.s.viewerErr
	}
	return models.User{PrivyUserID: id}, nil
}

func (r *getTeamUserRepo) GetByPrivyIDs(context.Context, []models.UserID) (map[models.UserID]models.User, error) {
	panic("getTeamUserRepo: GetByPrivyIDs not used")
}
func (r *getTeamUserRepo) Create(context.Context, models.UserID, string, *models.UserID) (models.User, error) {
	panic("getTeamUserRepo: Create not used")
}
func (r *getTeamUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	panic("getTeamUserRepo: UpdateProfile not used")
}
func (r *getTeamUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("getTeamUserRepo: ListRankedGlobal not used")
}
func (r *getTeamUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("getTeamUserRepo: CountRankedGlobal not used")
}
func (r *getTeamUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	panic("getTeamUserRepo: GetGlobalRank not used")
}
func (r *getTeamUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("getTeamUserRepo: TotalVolume not used")
}
func (r *getTeamUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("getTeamUserRepo: TotalVolumeBatch")
}
func (r *getTeamUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("getTeamUserRepo: SetWalletAddress not used")
}

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *getTeamUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *getTeamUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *getTeamUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *getTeamUserRepo) SetWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("getTeamUserRepo: SetWalletAddressIfNull not used")
}
func (r *getTeamUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("getTeamUserRepo: GetByWallet not used")
}
func (r *getTeamUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	panic("getTeamUserRepo: LatestParticipantWallet not used")
}
func (r *getTeamUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("getTeamUserRepo: ClaimBadgeAtomic not used")
}
func (r *getTeamUserRepo) ClaimBadgeAtomicWithReferralCode(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("getTeamUserRepo: ClaimBadgeAtomicWithReferralCode not used")
}
func (r *getTeamUserRepo) ClearClaimedBadge(context.Context, models.UserID) (models.User, error) {
	panic("getTeamUserRepo: ClearClaimedBadge not used")
}
func (r *getTeamUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("getTeamUserRepo: GetClaimedBadgesBulk not used")
}
func (r *getTeamUserRepo) SetLastNotifiedStreak(context.Context, models.UserID, int) error {
	panic("getTeamUserRepo: SetLastNotifiedStreak not used")
}
func (r *getTeamUserRepo) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	panic("getTeamUserRepo: ListEagerDemotionCandidates not used")
}

// --- League repo: only GetByID is reached (via fetchVisibleLeague) ---

type getTeamLeagueRepo struct {
	store.LeagueRepo
	s *getTeamStore
}

func (r *getTeamLeagueRepo) GetByID(_ context.Context, _ models.LeagueID, viewer *models.User) (models.League, error) {
	if r.s.leagueErr != nil {
		return models.League{}, r.s.leagueErr
	}
	// A private league is invisible to an anonymous viewer (empty DID) — the
	// visibility predicate the real repo enforces. 404 cascade.
	if r.s.privateLeague && (viewer == nil || viewer.PrivyUserID == "") {
		return models.League{}, gorm.ErrRecordNotFound
	}
	return r.s.league, nil
}

func (r *getTeamLeagueRepo) List(context.Context, store.LeagueFilter, *models.User) ([]models.League, error) {
	panic("getTeamLeagueRepo: List not used")
}
func (r *getTeamLeagueRepo) Create(context.Context, models.League) (models.League, error) {
	panic("getTeamLeagueRepo: Create not used")
}
func (r *getTeamLeagueRepo) GetLatest(context.Context, store.LeagueFilter, *models.User) (models.League, error) {
	panic("getTeamLeagueRepo: GetLatest not used")
}
func (r *getTeamLeagueRepo) GetByContractID(context.Context, uint64, *models.User) (models.League, error) {
	panic("getTeamLeagueRepo: GetByContractID not used")
}
func (r *getTeamLeagueRepo) FindByEntryCodeOpen(context.Context, string) ([]models.League, error) {
	panic("getTeamLeagueRepo: FindByEntryCodeOpen not used")
}
func (r *getTeamLeagueRepo) ExistsByName(context.Context, string) (bool, error) {
	panic("getTeamLeagueRepo: ExistsByName not used")
}
func (r *getTeamLeagueRepo) GetMaxScheduledIndex(context.Context, string) (int, error) {
	panic("getTeamLeagueRepo: GetMaxScheduledIndex not used")
}
func (r *getTeamLeagueRepo) ListWavesAfterEnrollmentStart(context.Context) ([]store.Wave, error) {
	panic("getTeamLeagueRepo: ListWavesAfterEnrollmentStart not used")
}
func (r *getTeamLeagueRepo) ListByContractID(context.Context, uint64) ([]models.League, error) {
	panic("getTeamLeagueRepo: ListByContractID not used")
}
func (r *getTeamLeagueRepo) HasParticipationInDuplicateContract(context.Context, string) (bool, error) {
	panic("getTeamLeagueRepo: HasParticipationInDuplicateContract not used")
}
func (r *getTeamLeagueRepo) ConfirmFromPending(context.Context, models.LeagueID, *uint64, *string, string) (models.League, error) {
	panic("getTeamLeagueRepo: ConfirmFromPending not used")
}
func (r *getTeamLeagueRepo) SeedPrizePool(context.Context, models.LeagueID, string) error {
	panic("getTeamLeagueRepo: SeedPrizePool not used")
}

func (r *getTeamLeagueRepo) CreditPrizePool(context.Context, models.LeagueID, string) error {
	panic("getTeamLeagueRepo: CreditPrizePool not used")
}
func (r *getTeamLeagueRepo) SetPrizePool(context.Context, models.LeagueID, string, string) (bool, error) {
	panic("getTeamLeagueRepo: SetPrizePool not used")
}

// --- LeagueParticipant repo: only GetByLeagueAndUser is reached ---

type getTeamParticipantRepo struct {
	store.LeagueParticipantRepo
	s *getTeamStore
}

func (r *getTeamParticipantRepo) GetByLeagueAndUser(_ context.Context, _ models.LeagueID, _ models.UserID) (models.LeagueParticipant, error) {
	if r.s.participationErr != nil {
		return models.LeagueParticipant{}, r.s.participationErr
	}
	return r.s.participation, nil
}

func (r *getTeamParticipantRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	panic("getTeamParticipantRepo: Exists not used")
}
func (r *getTeamParticipantRepo) MembershipBulkByUser(context.Context, models.UserID, []models.LeagueID) ([]store.LeagueMembership, error) {
	panic("getTeamParticipantRepo: MembershipBulkByUser not used")
}
func (r *getTeamParticipantRepo) Create(context.Context, models.LeagueParticipant) error {
	panic("getTeamParticipantRepo: Create not used")
}
func (r *getTeamParticipantRepo) Update(context.Context, models.LeagueParticipant) error {
	panic("getTeamParticipantRepo: Update not used")
}
func (r *getTeamParticipantRepo) UpdateTeamAtomic(context.Context, models.LeagueID, models.UserID, func(models.LeagueParticipant) (models.LeagueParticipant, error)) error {
	panic("getTeamParticipantRepo: UpdateTeamAtomic not used")
}
func (r *getTeamParticipantRepo) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	panic("getTeamParticipantRepo: ListByLeague not used")
}
func (r *getTeamParticipantRepo) CountByLeague(context.Context, models.LeagueID) (int, error) {
	panic("getTeamParticipantRepo: CountByLeague not used")
}
func (r *getTeamParticipantRepo) CountBulkByLeagues(context.Context, []models.LeagueID) ([]int, error) {
	panic("getTeamParticipantRepo: CountBulkByLeagues not used")
}
func (r *getTeamParticipantRepo) ListConfirmedJoinedWaveIDs(context.Context, models.UserID) ([]uuid.UUID, error) {
	panic("getTeamParticipantRepo: ListConfirmedJoinedWaveIDs not used")
}

// --- Match repo: getMatchData reaches GetResolvedByLeagueAndUser + GetNextPendingForUser ---

type getTeamMatchRepo struct {
	store.MatchRepo
	s *getTeamStore
}

// GetResolvedByLeagueAndUser: no resolved history — keeps the response's
// `matches` an empty array without a per-match participant/opponent fan-out.
func (r *getTeamMatchRepo) GetResolvedByLeagueAndUser(context.Context, models.LeagueID, models.UserID) ([]models.Match, error) {
	if r.s.matchErr != nil {
		return nil, r.s.matchErr
	}
	return nil, nil
}

// GetNextPendingForUser: no pending round (ErrRecordNotFound) — getMatchData
// treats not-found as "no pending match" and moves on.
func (r *getTeamMatchRepo) GetNextPendingForUser(context.Context, models.LeagueID, models.UserID) (store.NextPendingMatch, error) {
	return store.NextPendingMatch{}, gorm.ErrRecordNotFound
}

func (r *getTeamMatchRepo) CreateWithParticipants(context.Context, models.Match, []models.MatchParticipant) (models.Match, error) {
	panic("getTeamMatchRepo: CreateWithParticipants not used")
}
func (r *getTeamMatchRepo) CreatePendingWithParticipants(context.Context, models.Match, []models.MatchParticipant) (models.Match, error) {
	panic("getTeamMatchRepo: CreatePendingWithParticipants not used")
}
func (r *getTeamMatchRepo) GetLatestByLeague(context.Context, models.LeagueID) (models.Match, error) {
	panic("getTeamMatchRepo: GetLatestByLeague not used")
}
func (r *getTeamMatchRepo) GetUserTotalPoints(context.Context, models.LeagueID) (map[models.UserID]float32, error) {
	panic("getTeamMatchRepo: GetUserTotalPoints not used")
}
func (r *getTeamMatchRepo) GetParticipants(context.Context, uuid.UUID) ([]models.MatchParticipant, error) {
	panic("getTeamMatchRepo: GetParticipants not used")
}
func (r *getTeamMatchRepo) GetPointsBulk(context.Context, []models.LeagueParticipant) ([]float32, error) {
	panic("getTeamMatchRepo: GetPointsBulk not used")
}
func (r *getTeamMatchRepo) GetPendingByLeagueAndRound(context.Context, models.LeagueID, int) ([]models.Match, error) {
	panic("getTeamMatchRepo: GetPendingByLeagueAndRound not used")
}
func (r *getTeamMatchRepo) UpdateResolution(context.Context, uuid.UUID, models.UserID, float64, float32, models.CoinID, []string, []models.CoinID) error {
	panic("getTeamMatchRepo: UpdateResolution not used")
}
func (r *getTeamMatchRepo) UpdateAutomaticWin(context.Context, uuid.UUID, bool) error {
	panic("getTeamMatchRepo: UpdateAutomaticWin not used")
}

// --- HTTP harness ---

const (
	ownerDID = "did:privy:owner"
	otherDID = "did:privy:other"
)

// ownerParticipation is a fully-populated team row for ownerDID, including a
// three-coin reserves bench (the sensitive field under test).
func ownerParticipation(leagueID models.LeagueID, reserves pgarray.StringArray) models.LeagueParticipant {
	return models.LeagueParticipant{
		LeagueID: leagueID,
		UserID:   ownerDID,
		JoinedAt: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
		Captain:  "btc",
		Players:  pgarray.StringArray{"eth", "sol", "ada", "xrp"},
		Reserves: reserves,
	}
}

// invokeGetTeam drives HandleGetTeam through a gin test context and hands back
// the context + recorder so callers can inspect c.Errors on the c.Error()
// propagation paths. leagueParam is the raw :league_id path value (so a
// malformed UUID can be exercised). viewer==nil models an anonymous caller
// (mw.Optional set no user_id); a non-nil viewer models an authenticated caller
// with that DID in context.
func invokeGetTeam(t *testing.T, st store.Store, leagueParam, targetUID string, viewer *string) (*gin.Context, *httptest.ResponseRecorder) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leagues/"+leagueParam+"/teams/"+targetUID, nil)
	c.Params = gin.Params{
		{Key: "league_id", Value: leagueParam},
		{Key: "user_id", Value: targetUID},
	}
	if viewer != nil {
		c.Set("user_id", *viewer) // mirrors mw.Optional() / mw.Authenticated()
	}

	app := &App{store: st}
	app.HandleGetTeam(c)
	return c, rec
}

// runGetTeam is the common-case wrapper: it takes a well-formed league UUID and
// returns just the status and raw response bytes.
func runGetTeam(t *testing.T, st store.Store, leagueID models.LeagueID, targetUID string, viewer *string) (int, []byte) {
	t.Helper()
	_, rec := invokeGetTeam(t, st, leagueID.String(), targetUID, viewer)
	return rec.Code, rec.Body.Bytes()
}

func decodeBody(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("decode response body: %v (raw=%s)", err, raw)
	}
	return m
}

// assertReservesPresent asserts the `reserves` key exists and equals want.
func assertReservesPresent(t *testing.T, body map[string]any, want []string) {
	t.Helper()
	raw, ok := body["reserves"]
	if !ok {
		t.Fatalf("owner response MUST carry the reserves key; got keys %v", keysOf(body))
	}
	arr, ok := raw.([]any)
	if !ok {
		t.Fatalf("reserves = %T; want JSON array", raw)
	}
	got := make([]string, len(arr))
	for i, v := range arr {
		got[i], _ = v.(string)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("reserves = %v; want %v", got, want)
	}
}

// assertReservesAbsent asserts the `reserves` key is OMITTED entirely — the
// no-existence-leak contract. A present-but-empty `[]` would fail this.
func assertReservesAbsent(t *testing.T, body map[string]any) {
	t.Helper()
	if _, ok := body["reserves"]; ok {
		t.Errorf("reserves key MUST be omitted for a non-owner viewer; body=%v", body)
	}
}

func keysOf(m map[string]any) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	return ks
}

// Case 1: owner via the /teams/me alias → reserves present with values.
func TestGetTeam_OwnerViaMe_SeesReserves(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	v := ownerDID
	code, raw := runGetTeam(t, st, leagueID, "me", &v)
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	assertReservesPresent(t, decodeBody(t, raw), []string{"doge", "ltc", "trx"})
}

// Case 2: owner via an explicit own user_id → identical to the "me" path.
func TestGetTeam_OwnerViaExplicitUID_SeesReserves(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	v := ownerDID
	code, raw := runGetTeam(t, st, leagueID, ownerDID, &v)
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	assertReservesPresent(t, decodeBody(t, raw), []string{"doge", "ltc", "trx"})
}

// Case 3: authenticated NON-owner on a public league → reserves ABSENT. This is
// the leak case.
func TestGetTeam_AuthedNonOwner_ReservesOmitted(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	v := otherDID
	code, raw := runGetTeam(t, st, leagueID, ownerDID, &v)
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	body := decodeBody(t, raw)
	assertReservesAbsent(t, body)
	// Public data must still be present — the fix redacts reserves only.
	for _, k := range []string{"captain", "players", "matches"} {
		if _, ok := body[k]; !ok {
			t.Errorf("expected public field %q present for non-owner; body=%v", k, body)
		}
	}
}

// Case 4: anonymous viewer on a public league → reserves ABSENT, but captain,
// players, and matches remain (didn't over-redact).
func TestGetTeam_Anonymous_ReservesOmittedPublicFieldsPresent(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	code, raw := runGetTeam(t, st, leagueID, ownerDID, nil) // nil viewer = anonymous
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	body := decodeBody(t, raw)
	assertReservesAbsent(t, body)
	for _, k := range []string{"captain", "players", "matches"} {
		if _, ok := body[k]; !ok {
			t.Errorf("expected public field %q present for anonymous viewer; body=%v", k, body)
		}
	}
}

// Case 5: a non-owner viewing a target whose reserves are EMPTY must produce a
// byte-shape identical (w.r.t. the reserves key, and in fact wholesale) response
// to a non-owner viewing a target with a POPULATED bench. If the two differed —
// e.g. `[]` for empty vs omitted for populated — key-presence would leak whether
// a bench exists.
func TestGetTeam_NonOwner_EmptyVsPopulatedReserves_ByteIdentical(t *testing.T) {
	leagueID := uuid.New()
	v := otherDID

	populated := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	empty := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{}),
	}

	codeA, rawA := runGetTeam(t, populated, leagueID, ownerDID, &v)
	codeB, rawB := runGetTeam(t, empty, leagueID, ownerDID, &v)

	if codeA != http.StatusOK || codeB != http.StatusOK {
		t.Fatalf("status = %d / %d; want 200 / 200", codeA, codeB)
	}
	assertReservesAbsent(t, decodeBody(t, rawA))
	assertReservesAbsent(t, decodeBody(t, rawB))
	if !bytes.Equal(rawA, rawB) {
		t.Errorf("non-owner responses differ by reserves cardinality — existence leak:\n populated=%s\n empty=%s", rawA, rawB)
	}
}

// Case 6a: target is not participating → 404, regardless of viewer.
func TestGetTeam_TargetNotParticipating_404(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:           models.League{ID: leagueID},
		participationErr: gorm.ErrRecordNotFound,
	}
	v := otherDID
	code, raw := runGetTeam(t, st, leagueID, ownerDID, &v)
	if code != http.StatusNotFound {
		t.Fatalf("status = %d; want 404 (raw=%s)", code, raw)
	}
}

// Case 6b: anonymous viewer on a PRIVATE league → 404 cascade at the visibility
// gate (the league's existence must not leak), never reaching reserves.
func TestGetTeam_AnonymousOnPrivateLeague_404Cascade(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		privateLeague: true,
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	code, raw := runGetTeam(t, st, leagueID, ownerDID, nil) // anonymous
	if code != http.StatusNotFound {
		t.Fatalf("status = %d; want 404 (raw=%s)", code, raw)
	}
	if bytes.Contains(raw, []byte("doge")) {
		t.Errorf("private-league 404 must not leak reserves; raw=%s", raw)
	}
}

// Guard: a malformed :league_id short-circuits to 400 before any store access
// (parseLeagueID) — exercised with a store whose every method would panic if
// reached.
func TestGetTeam_InvalidLeagueID_400(t *testing.T) {
	st := &getTeamStore{} // any store access here would eventually panic; none should occur
	v := ownerDID
	c, rec := invokeGetTeam(t, st, "not-a-uuid", ownerDID, &v)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d; want 400", rec.Code)
	}
	if len(c.Errors) != 0 {
		t.Errorf("expected no recorded errors on a 400 validation; got %v", c.Errors)
	}
}

// Guard: `/teams/me` without authentication is a 401 (the "me" alias needs a
// caller identity), not an anonymous fall-through.
func TestGetTeam_MeUnauthenticated_401(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{league: models.League{ID: leagueID}}
	code, raw := runGetTeam(t, st, leagueID, "me", nil) // nil viewer = unauthenticated
	if code != http.StatusUnauthorized {
		t.Fatalf("status = %d; want 401 (raw=%s)", code, raw)
	}
}

// Propagation: a non-not-found store error from the participation lookup is
// handed to c.Error (→ 5xx via the router's error middleware), and never
// serializes a 200 body carrying reserves.
func TestGetTeam_ParticipationStoreError_Propagates(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:           models.League{ID: leagueID},
		participationErr: errors.New("db exploded"),
	}
	v := ownerDID
	c, rec := invokeGetTeam(t, st, leagueID.String(), ownerDID, &v)
	if len(c.Errors) == 0 {
		t.Fatalf("expected the store error to be recorded via c.Error; got none")
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("reserves")) {
		t.Errorf("error path must not emit a reserves-bearing body; raw=%s", rec.Body.Bytes())
	}
}

// Propagation: a hard error from resolveViewer (a non-not-found User lookup
// failure for an authed caller) is surfaced via c.Error before any league or
// participation access.
func TestGetTeam_ResolveViewerError_Propagates(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:    models.League{ID: leagueID},
		viewerErr: errors.New("user lookup failed"),
	}
	v := ownerDID
	c, rec := invokeGetTeam(t, st, leagueID.String(), ownerDID, &v)
	if len(c.Errors) == 0 {
		t.Fatalf("expected resolveViewer error to be recorded via c.Error; got none")
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("reserves")) {
		t.Errorf("error path must not emit a reserves-bearing body; raw=%s", rec.Body.Bytes())
	}
}

// Propagation: a hard error from the match-history fetch (getMatchData) is
// surfaced via c.Error rather than producing a partial 200.
func TestGetTeam_MatchDataError_Propagates(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
		matchErr:      errors.New("match query failed"),
	}
	v := ownerDID
	c, rec := invokeGetTeam(t, st, leagueID.String(), ownerDID, &v)
	if len(c.Errors) == 0 {
		t.Fatalf("expected getMatchData error to be recorded via c.Error; got none")
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("reserves")) {
		t.Errorf("error path must not emit a reserves-bearing body; raw=%s", rec.Body.Bytes())
	}
}

// Case 7: the pure gate. Reserves are returned verbatim to the owner, nil to
// everyone else — including the anonymous empty-string viewer against a
// malformed empty target (the "" == "" guard).
func TestVisibleReserves(t *testing.T) {
	bench := pgarray.StringArray{"doge", "ltc", "trx"}
	cases := []struct {
		name           string
		viewer, target string
		reserves       pgarray.StringArray
		want           []models.CoinID
	}{
		{"OwnerSeesReserves", ownerDID, ownerDID, bench, []models.CoinID{"doge", "ltc", "trx"}},
		{"NonOwnerGetsNil", otherDID, ownerDID, bench, nil},
		{"AnonymousGetsNil", "", ownerDID, bench, nil},
		{"OwnerEmptyReservesPassThrough", ownerDID, ownerDID, pgarray.StringArray{}, []models.CoinID{}},
		{"OwnerNilReservesStaysNil", ownerDID, ownerDID, nil, nil},
		{"AnonEmptyTargetGuarded", "", "", bench, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := visibleReserves(tc.viewer, tc.target, tc.reserves)
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("visibleReserves(%q, %q, %v) = %#v; want %#v", tc.viewer, tc.target, tc.reserves, got, tc.want)
			}
		})
	}
}

func (r *getTeamParticipantRepo) ListUserIDsByWave(context.Context, uuid.UUID) ([]models.UserID, error) {
	panic("getTeamParticipantRepo: ListUserIDsByWave")
}
func (r *getTeamParticipantRepo) ListConfirmedJoinedWaveIDsBulk(context.Context, []models.UserID) (map[models.UserID][]uuid.UUID, error) {
	panic("getTeamParticipantRepo: ListConfirmedJoinedWaveIDsBulk")
}

// --- short_coins on GET /leagues/:id/teams/:user (docs/DECISIONS.md, 2026-09-06) ---
//
// short_coins is a SECOND field that can name a bench coin, so it inherits the
// issue #238 ownership gate: a non-owner sees the starters' half only. It does
// NOT inherit the omitempty treatment. The starter half's size is public either
// way, so there is nothing for key-presence to protect, and every client asks
// "is this coin Down" — a question `null` answers badly.

// shortParticipation is ownerParticipation with a Down set that spans both a
// STARTER (the captain) and the BENCH.
func shortParticipation(leagueID models.LeagueID) models.LeagueParticipant {
	p := ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"})
	p.ShortCoins = pgarray.StringArray{"btc", "ltc"}
	return p
}

// assertShortCoins asserts the `short_coins` key exists and equals want.
func assertShortCoins(t *testing.T, body map[string]any, want []string) {
	t.Helper()
	raw, ok := body["short_coins"]
	if !ok {
		t.Fatalf("short_coins MUST always be present; got keys %v", keysOf(body))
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

// The owner sees the whole set, bench coins included.
func TestGetTeam_OwnerSeesTheWholeShortCoinsSet(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: shortParticipation(leagueID),
	}
	v := ownerDID
	code, raw := runGetTeam(t, st, leagueID, "me", &v)
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	assertShortCoins(t, decodeBody(t, raw), []string{"btc", "ltc"})
}

// A non-owner sees the starters' half only. "ltc" is a reserve, so naming it
// here would leak the bench through a second field — the exact leak issue #238
// closed on `reserves`.
func TestGetTeam_NonOwnerNeverSeesABenchCoinInShortCoins(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: shortParticipation(leagueID),
	}
	v := otherDID
	code, raw := runGetTeam(t, st, leagueID, ownerDID, &v)
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	assertShortCoins(t, decodeBody(t, raw), []string{"btc"})
	if bytes.Contains(raw, []byte("ltc")) {
		t.Errorf("a non-owner response named the bench coin ltc; raw=%s", raw)
	}
}

// An anonymous viewer is a non-owner too.
func TestGetTeam_AnonymousNeverSeesABenchCoinInShortCoins(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: shortParticipation(leagueID),
	}
	code, raw := runGetTeam(t, st, leagueID, ownerDID, nil)
	if code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
	}
	assertShortCoins(t, decodeBody(t, raw), []string{"btc"})
	if bytes.Contains(raw, []byte("ltc")) {
		t.Errorf("an anonymous response named the bench coin ltc; raw=%s", raw)
	}
}

// A team with no Down coins serializes `[]`, never `null` — for the owner and
// for a stranger alike.
func TestGetTeam_EmptyShortCoinsIsAnArrayNotNull(t *testing.T) {
	leagueID := uuid.New()
	st := &getTeamStore{
		league:        models.League{ID: leagueID},
		participation: ownerParticipation(leagueID, pgarray.StringArray{"doge", "ltc", "trx"}),
	}
	for name, viewer := range map[string]*string{
		"Owner":     ptrTo(ownerDID),
		"NonOwner":  ptrTo(otherDID),
		"Anonymous": nil,
	} {
		t.Run(name, func(t *testing.T) {
			code, raw := runGetTeam(t, st, leagueID, ownerDID, viewer)
			if code != http.StatusOK {
				t.Fatalf("status = %d; want 200 (raw=%s)", code, raw)
			}
			if !bytes.Contains(raw, []byte(`"short_coins":[]`)) {
				t.Errorf("empty short_coins must serialize as []; raw=%s", raw)
			}
			assertShortCoins(t, decodeBody(t, raw), []string{})
		})
	}
}

func ptrTo(s string) *string { return &s }

func (r *getTeamUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("getTeamUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *getTeamUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("getTeamUserRepo: GetByReferralWallet not used")
}
