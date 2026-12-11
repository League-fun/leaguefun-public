package main

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// --- resolveRound "current snapshot" selection ---
//
// resolveRound must score a round against the snapshot at (or before) the
// round's scheduled match_time, NOT the absolute latest snapshot. Scoring
// against the latest snapshot would make a round's outcome depend on *when* the
// scheduler happened to run (downtime / catch-up tick).
//
// resolveFakeStore is a minimal store.Store that records which snapshot lookups
// resolveRound performs. Only the methods resolveRound (and its trailing
// generateRound no-op) touch are implemented; everything else panics so an
// unexpected call surfaces loudly.

type resolveFakeStore struct {
	// opponentsByRound scripts GetOpponentsByLeagueAndRound for the round being
	// resolved: every pair of the round, resolved or pending.
	opponentsByRound map[int]map[models.UserID]models.UserID
	scores           map[models.UserID]float64
	captains         map[models.UserID]models.CoinID
	// resolvedPlayers and resolvedShorts record the lineup UpdateResolution
	// wrote beside each score.
	resolvedPlayers map[models.UserID][]string
	resolvedShorts  map[models.UserID][]models.CoinID
	participants    []models.LeagueParticipant
	pending         models.Match
	mps             []models.MatchParticipant

	snapshotTargets []time.Time // GetClosestAtOrBefore targetTime args, in call order
	// leagues backs League().List for the boundary runner.
	leagues []models.League
	// pinned records every CreateBulkIfAbsent row, in call order.
	pinned        []models.CoinSnapshot
	latestByCoins bool // set true if GetLatestByCoins is (wrongly) called

	// pendingRoundSeq, when non-empty, scripts successive GetLowestPendingRound
	// answers — one per call, with the final value repeating once exhausted. It
	// lets the drainPendingRounds tests drive the loop (backlog, no-progress)
	// without standing up a full multi-round match fixture. Left empty, the fake
	// falls back to reporting the single `pending` match's round.
	pendingRoundSeq []int
	pendingRoundIdx int

	// currentPrices, when set, overrides the flat fixture price for the SECOND
	// snapshot lookup (the round's match_time). Baseline stays flat, so a coin
	// listed here moves and everything else holds — which is how a test makes
	// one team beat another.
	currentPrices map[models.CoinID]float64

	// usernames backs GetByPrivyIDs for the notification fan-out. Absent ids
	// simply do not appear in the returned map, which is the real repo's
	// behavior and the case emitMatchResults degrades to "your opponent" for.
	usernames   map[models.UserID]string
	totalPoints map[models.UserID]float32
	// notifications records every emitted row, in emission order.
	notifications []models.Notification
	// byeWrites records the auto-win participant rows resolveRound created.
	byeWrites []models.MatchParticipant

	// prevOpponents scripts GetOpponentsByLeagueAndRound — the previous round's
	// pairing map generateRound reads for rematch avoidance. Left nil the method
	// panics, so the resolve tests keep surfacing an unexpected call loudly.
	prevOpponents map[models.UserID]models.UserID
	// prevOpponentRounds records the round argument of every call, in order.
	prevOpponentRounds []int

	// createdPairs records both user ids of every pending match generateRound
	// writes, but only once recordCreates is set — otherwise
	// CreatePendingWithParticipants keeps panicking for the resolve tests, which
	// expect their trailing generateRound to write nothing.
	recordCreates bool
	createdPairs  [][2]models.UserID
	createdRows   []models.MatchParticipant
}

var _ store.Store = (*resolveFakeStore)(nil)

func (f *resolveFakeStore) CoinSnapshot() store.CoinSnapshotRepo { return &resolveSnapRepo{f} }
func (f *resolveFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &resolvePartRepo{f}
}
func (f *resolveFakeStore) Match() store.MatchRepo   { return &resolveMatchRepo{f} }
func (f *resolveFakeStore) IsErrNotFound(error) bool { return false }

func (f *resolveFakeStore) ScheduledJob() store.ScheduledJobRepo         { panic("ScheduledJob") }
func (f *resolveFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo { panic("ScheduledJobFire") }

func (f *resolveFakeStore) User() store.UserRepo     { return &resolveUserRepo{f: f} }
func (f *resolveFakeStore) League() store.LeagueRepo { return &resolveLeagueRepo{s: f} }

// resolveLeagueRepo serves List from the fixture's leagues for the boundary
// runner. Every other method is the nil embedded interface and panics.
type resolveLeagueRepo struct {
	store.LeagueRepo
	s *resolveFakeStore
}

func (r *resolveLeagueRepo) List(context.Context, store.LeagueFilter, *models.User) ([]models.League, error) {
	return r.s.leagues, nil
}
func (f *resolveFakeStore) Leaderboard() store.LeaderboardRepo { return &resolveLeaderboardRepo{} }
func (f *resolveFakeStore) XP() store.XPRepo                   { panic("XP") }

// resolveLeaderboardRepo reports no leaderboard, so buildLeagueLeaderboard
// reaches its scoring stage. Every other method panics.
type resolveLeaderboardRepo struct{ store.LeaderboardRepo }

func (resolveLeaderboardRepo) ExistsByLeagueID(context.Context, models.LeagueID) (bool, error) {
	return false, nil
}
func (f *resolveFakeStore) Reward() store.RewardRepo         { panic("resolveFakeStore: Reward") }
func (f *resolveFakeStore) Referral() store.ReferralRepo     { panic("resolveFakeStore: Referral") }
func (f *resolveFakeStore) AdminAudit() store.AdminAuditRepo { panic("resolveFakeStore: AdminAudit") }
func (f *resolveFakeStore) AdminUser() store.AdminUserRepo   { panic("resolveFakeStore: AdminUser") }
func (f *resolveFakeStore) AdminSession() store.AdminSessionRepo {
	panic("resolveFakeStore: AdminSession")
}

func (f *resolveFakeStore) ProPurchase() store.ProPurchaseRepo {
	panic("resolveFakeStore: ProPurchase")
}
func (f *resolveFakeStore) PendingLeague() store.PendingLeagueRepo {
	panic("resolveFakeStore: PendingLeague")
}
func (f *resolveFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("resolveFakeStore: PendingLeagueParticipant")
}
func (f *resolveFakeStore) Voucher() store.VoucherRepo { panic("resolveFakeStore: Voucher") }
func (f *resolveFakeStore) ContractEvent() store.ContractEventRepo {
	panic("resolveFakeStore: ContractEvent")
}
func (f *resolveFakeStore) ChainSyncState() store.ChainSyncStateRepo {
	panic("resolveFakeStore: ChainSyncState")
}
func (f *resolveFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("resolveFakeStore: SchedulerHeartbeat")
}
func (f *resolveFakeStore) Notification() store.NotificationRepo {
	return &resolveNotificationRepo{f: f}
}

// resolveUserRepo answers only the batch username lookup emitMatchResults makes.
type resolveUserRepo struct {
	store.UserRepo
	f *resolveFakeStore
}

func (r *resolveUserRepo) GetByPrivyIDs(_ context.Context, ids []models.UserID) (map[models.UserID]models.User, error) {
	out := map[models.UserID]models.User{}
	for _, id := range ids {
		if name, ok := r.f.usernames[id]; ok {
			out[id] = models.User{PrivyUserID: id, Username: name}
		}
	}
	return out, nil
}

// resolveNotificationRepo records emissions. Embedding the interface keeps the
// unused methods panicking on call rather than needing stubs.
type resolveNotificationRepo struct {
	store.NotificationRepo
	f *resolveFakeStore
}

func (r *resolveNotificationRepo) Create(_ context.Context, n models.Notification) (models.Notification, error) {
	r.f.notifications = append(r.f.notifications, n)
	return n, nil
}
func (f *resolveFakeStore) Push() store.PushRepo         { panic("resolveFakeStore: Push") }
func (f *resolveFakeStore) Telegram() store.TelegramRepo { panic("resolveFakeStore: Telegram") }
func (f *resolveFakeStore) DiscordPost() store.DiscordPostRepo {
	panic("resolveFakeStore: DiscordPost")
}
func (f *resolveFakeStore) IsErrAmbiguousContractID(error) bool { return false }
func (f *resolveFakeStore) Notify(context.Context, string, string) error {
	panic("resolveFakeStore: Notify")
}
func (f *resolveFakeStore) WithTx(context.Context, func(store.Store) error) error {
	panic("resolveFakeStore: WithTx")
}

type resolveSnapRepo struct{ s *resolveFakeStore }

func (r *resolveSnapRepo) CreateBulk(context.Context, []models.CoinSnapshot) error {
	panic("resolveSnapRepo: CreateBulk")
}

func (r *resolveSnapRepo) CreateBulkIfAbsent(_ context.Context, rows []models.CoinSnapshot) error {
	r.s.pinned = append(r.s.pinned, rows...)
	return nil
}
func (r *resolveSnapRepo) GetLatestByCoins(context.Context, []models.CoinID) (map[models.CoinID]models.CoinSnapshot, error) {
	r.s.latestByCoins = true
	return nil, nil
}

func (r *resolveSnapRepo) GetClosestAtOrBefore(_ context.Context, ids []models.CoinID, t time.Time) (map[models.CoinID]models.CoinSnapshot, error) {
	r.s.snapshotTargets = append(r.s.snapshotTargets, t)
	// Call 1 is the baseline at league StartTime; call 2 is the round's
	// match_time. Only the latter can move.
	current := len(r.s.snapshotTargets) > 1
	m := make(map[models.CoinID]models.CoinSnapshot, len(ids))
	for _, id := range ids {
		value := 100.0
		if current {
			if override, ok := r.s.currentPrices[id]; ok {
				value = override
			}
		}
		m[id] = models.CoinSnapshot{Time: t, CoinID: id, CoinValue: value}
	}
	return m, nil
}

func (r *resolveSnapRepo) GetHourlySeriesSince(context.Context, []models.CoinID, time.Time) (map[models.CoinID][]models.CoinSnapshot, error) {
	panic("resolveSnapRepo: GetHourlySeriesSince")
}

func (r *resolveSnapRepo) DeleteUnreferenced(context.Context, time.Time, time.Duration) (int64, error) {
	panic("resolveSnapRepo: DeleteUnreferenced")
}

type resolvePartRepo struct{ s *resolveFakeStore }

func (r *resolvePartRepo) GetByWalletAndLeague(context.Context, string, models.LeagueID) (models.LeagueParticipant, error) {
	panic("resolvePartRepo: GetByWalletAndLeague")
}

func (r *resolvePartRepo) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	return r.s.participants, nil
}
func (r *resolvePartRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	panic("resolvePartRepo: Exists")
}

func (r *resolvePartRepo) ExistsDiscordUser(context.Context, models.LeagueID, models.UserID, string) (bool, error) {
	panic("resolvePartRepo: ExistsDiscordUser")
}
func (r *resolvePartRepo) MembershipBulkByUser(context.Context, models.UserID, []models.LeagueID) ([]store.LeagueMembership, error) {
	panic("resolvePartRepo: MembershipBulkByUser")
}
func (r *resolvePartRepo) MarkRevealedIfNull(context.Context, models.LeagueID, models.UserID) error {
	panic("resolvePartRepo: MarkRevealedIfNull")
}
func (r *resolvePartRepo) Create(context.Context, models.LeagueParticipant) error {
	panic("resolvePartRepo: Create")
}
func (r *resolvePartRepo) GetByLeagueAndUser(context.Context, models.LeagueID, models.UserID) (models.LeagueParticipant, error) {
	panic("resolvePartRepo: GetByLeagueAndUser")
}
func (r *resolvePartRepo) Update(context.Context, models.LeagueParticipant) error {
	panic("resolvePartRepo: Update")
}
func (r *resolvePartRepo) CountByLeague(context.Context, models.LeagueID) (int, error) {
	panic("resolvePartRepo: CountByLeague")
}
func (r *resolvePartRepo) CountBulkByLeagues(context.Context, []models.LeagueID) ([]int, error) {
	panic("resolvePartRepo: CountBulkByLeagues")
}
func (r *resolvePartRepo) ListConfirmedJoinedWaveIDs(context.Context, models.UserID) ([]uuid.UUID, error) {
	panic("resolvePartRepo: ListConfirmedJoinedWaveIDs")
}
func (r *resolvePartRepo) UpdateTeamAtomic(context.Context, models.LeagueID, models.UserID, func(models.LeagueParticipant) (models.LeagueParticipant, error)) error {
	panic("resolvePartRepo: UpdateTeamAtomic")
}

type resolveMatchRepo struct{ s *resolveFakeStore }

func (r *resolveMatchRepo) GetLatestByLeague(context.Context, models.LeagueID) (models.Match, error) {
	return r.s.pending, nil
}
func (r *resolveMatchRepo) GetPendingByLeagueAndRound(context.Context, models.LeagueID, int) ([]models.Match, error) {
	return []models.Match{r.s.pending}, nil
}

// GetLowestPendingRound backs nextPendingRoundNumber, which resolveRound calls
// to pick its target round. The fake holds exactly one pending match, so its
// round IS the lowest pending one.
func (r *resolveMatchRepo) GetLowestPendingRound(context.Context, models.LeagueID) (int, error) {
	if len(r.s.pendingRoundSeq) > 0 {
		i := r.s.pendingRoundIdx
		if i >= len(r.s.pendingRoundSeq) {
			i = len(r.s.pendingRoundSeq) - 1 // final value repeats
		}
		r.s.pendingRoundIdx++
		return r.s.pendingRoundSeq[i], nil
	}
	for _, mp := range r.s.mps {
		if mp.Points == nil {
			return r.s.pending.RoundNumber, nil
		}
	}
	return 0, nil
}
func (r *resolveMatchRepo) GetParticipants(context.Context, uuid.UUID) ([]models.MatchParticipant, error) {
	return r.s.mps, nil
}
func (r *resolveMatchRepo) UpdateResolution(_ context.Context, _ uuid.UUID, user models.UserID, score float64, _ float32, captain models.CoinID, players []string, shortCoins []models.CoinID) error {
	if r.s.scores == nil {
		r.s.scores = map[models.UserID]float64{}
		r.s.captains = map[models.UserID]models.CoinID{}
		r.s.resolvedPlayers = map[models.UserID][]string{}
		r.s.resolvedShorts = map[models.UserID][]models.CoinID{}
	}
	r.s.scores[user] = score
	r.s.captains[user] = captain
	r.s.resolvedPlayers[user] = players
	r.s.resolvedShorts[user] = shortCoins
	return nil
}
func (r *resolveMatchRepo) UpdateAutomaticWin(context.Context, uuid.UUID, bool) error { return nil }

// CreateWithParticipants and GetUserTotalPoints are real (not stubs) because
// the BYE path in resolveRound goes through both: it picks the lowest
// cumulative scorer, then writes their auto-win row.
func (r *resolveMatchRepo) CreateWithParticipants(_ context.Context, m models.Match, mps []models.MatchParticipant) (models.Match, error) {
	r.s.byeWrites = append(r.s.byeWrites, mps...)
	return m, nil
}
func (r *resolveMatchRepo) CreatePendingWithParticipants(_ context.Context, m models.Match, mps []models.MatchParticipant) (models.Match, error) {
	if !r.s.recordCreates {
		panic("resolveMatchRepo: CreatePendingWithParticipants")
	}
	r.s.createdRows = append(r.s.createdRows, mps...)
	if len(mps) != 2 {
		panic("resolveMatchRepo: CreatePendingWithParticipants expects a pair")
	}
	r.s.createdPairs = append(r.s.createdPairs, [2]models.UserID{mps[0].UserID, mps[1].UserID})
	return m, nil
}
func (r *resolveMatchRepo) GetOpponentsByLeagueAndRound(_ context.Context, _ models.LeagueID, round int) (map[models.UserID]models.UserID, error) {
	if m, ok := r.s.opponentsByRound[round]; ok {
		return m, nil
	}
	if r.s.prevOpponents == nil {
		// resolveRound asks for the round it resolves; a test that scripts
		// nothing has no resolved matches to exclude.
		return map[models.UserID]models.UserID{}, nil
	}
	r.s.prevOpponentRounds = append(r.s.prevOpponentRounds, round)
	return r.s.prevOpponents, nil
}

// All-zero totals: with a single unpaired participant, lowestScorerIndex has
// only one candidate to pick, so the standings never matter here.
func (r *resolveMatchRepo) GetUserTotalPoints(context.Context, models.LeagueID) (map[models.UserID]float32, error) {
	if r.s.totalPoints != nil {
		return r.s.totalPoints, nil
	}
	return map[models.UserID]float32{}, nil
}
func (r *resolveMatchRepo) GetPointsBulk(context.Context, []models.LeagueParticipant) ([]float32, error) {
	panic("resolveMatchRepo: GetPointsBulk")
}
func (r *resolveMatchRepo) GetResolvedByLeagueAndUser(context.Context, models.LeagueID, models.UserID) ([]models.Match, error) {
	panic("resolveMatchRepo: GetResolvedByLeagueAndUser")
}
func (r *resolveMatchRepo) GetNextPendingForUser(context.Context, models.LeagueID, models.UserID) (store.NextPendingMatch, error) {
	panic("resolveMatchRepo: GetNextPendingForUser")
}

func TestResolveRound_ScoresAgainstRoundMatchTime(t *testing.T) {
	// Far-past schedule so the round is due for resolution against time.Now.
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	matchTime := start.Add(MatchmakingInterval) // round 1

	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	matchID := uuid.New()

	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "btc", Players: players},
			{LeagueID: league.ID, UserID: "b", Captain: "eth", Players: players},
		},
		pending: models.Match{
			ID:          matchID,
			LeagueID:    league.ID,
			RoundNumber: 1,
			MatchTime:   matchTime,
			// The nil points below keep the round pending, which also makes the
			// trailing inline generateRound a no-op.
		},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "eth", Players: players},
		},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound returned error: %v", err)
	}

	if f.latestByCoins {
		t.Error("resolveRound called GetLatestByCoins; it must score against the round match_time via GetClosestAtOrBefore")
	}

	// Exactly two snapshot lookups: baseline at StartTime, current at matchTime.
	if len(f.snapshotTargets) != 2 {
		t.Fatalf("expected 2 GetClosestAtOrBefore calls (baseline + current), got %d: %v", len(f.snapshotTargets), f.snapshotTargets)
	}
	if !f.snapshotTargets[0].Equal(start) {
		t.Errorf("baseline snapshot target = %s; want league StartTime %s", f.snapshotTargets[0], start)
	}
	if !f.snapshotTargets[1].Equal(matchTime) {
		t.Errorf("current snapshot target = %s; want round match_time %s (issue #162)", f.snapshotTargets[1], matchTime)
	}
}

// A participant who changed captain after pairing is scored on the slot
// timeline the participant row carries, not on the match row's lineup.
func TestResolveRound_ScoresTheParticipantRowNotThePairingLineup(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{
		ID:        uuid.New(),
		StartTime: start,
		EndTime:   start.Add(2 * MatchmakingInterval),
	}
	matchTime := start.Add(MatchmakingInterval)
	swapAt := start.Add(MatchmakingInterval / 2)
	matchID := uuid.New()

	// "a" paired as captain btc, then handed the armband to eth.
	events, err := json.Marshal([]models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "eth", IncomingBaselinePrice: 110, OutgoingCoinID: "btc", OutgoingClosePrice: 105, OccurredAt: swapAt},
		{Slot: "players[0]", IncomingCoinID: "btc", IncomingBaselinePrice: 105, OutgoingCoinID: "eth", OutgoingClosePrice: 110, OccurredAt: swapAt},
	})
	if err != nil {
		t.Fatal(err)
	}
	paired := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	now := pgarray.StringArray{"btc", "bnb", "sol", "xrp"}
	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "eth", Players: now, ScoringVersion: 2, SwapEvents: string(events)},
			{LeagueID: league.ID, UserID: "b", Captain: "sol", Players: pgarray.StringArray{"bnb", "xrp", "eth", "btc"}, ScoringVersion: 2},
		},
		pending: models.Match{ID: matchID, LeagueID: league.ID, RoundNumber: 1, MatchTime: matchTime},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: paired},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "sol", Players: pgarray.StringArray{"bnb", "xrp", "eth", "btc"}},
		},
		currentPrices: map[models.CoinID]float64{"btc": 110, "eth": 120},
	}

	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound returned error: %v", err)
	}

	// Per slot, from the baseline of 100: captain btc to 105 (x2), then eth
	// 110 to 120 (x2); players[0] eth to 110, then btc 105 to 110.
	want := (2*0.05 + 2*(10.0/110) + 0.10 + 5.0/105) / 5
	got := f.scores["a"]
	if diff := got - want; diff > 1e-9 || diff < -1e-9 {
		t.Errorf("score for a = %v; want %v (the participant row's slot timeline)", got, want)
	}
	// The pairing lineup scored as V1 would give (2*0.10 + 0.20) / 5.
	if v1 := 0.40 / 5; got == v1 {
		t.Errorf("score for a = %v is the V1 pairing-lineup figure", got)
	}
	// The card shows the captain the score used.
	if f.captains["a"] != "eth" {
		t.Errorf("written captain for a = %q; want eth, the captain at match_time", f.captains["a"])
	}
}

// A round resolved late must not see a swap made after its match_time: the
// slot scores the coin that held it at match_time.
func TestResolveRound_IgnoresSwapsAfterMatchTime(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{ID: uuid.New(), StartTime: start, EndTime: start.Add(2 * MatchmakingInterval)}
	matchTime := start.Add(MatchmakingInterval)
	matchID := uuid.New()

	events, err := json.Marshal([]models.SwapEvent{
		{Slot: "captain", IncomingCoinID: "eth", IncomingBaselinePrice: 125, OutgoingCoinID: "btc", OutgoingClosePrice: 112, OccurredAt: matchTime.Add(5 * time.Minute)},
		{Slot: "players[0]", IncomingCoinID: "btc", IncomingBaselinePrice: 112, OutgoingCoinID: "eth", OutgoingClosePrice: 125, OccurredAt: matchTime.Add(5 * time.Minute)},
	})
	if err != nil {
		t.Fatal(err)
	}
	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{
			{LeagueID: league.ID, UserID: "a", Captain: "eth", Players: pgarray.StringArray{"btc", "bnb", "sol", "xrp"}, ScoringVersion: 2, SwapEvents: string(events)},
			{LeagueID: league.ID, UserID: "b", Captain: "sol", Players: pgarray.StringArray{"bnb", "xrp", "eth", "btc"}, ScoringVersion: 2},
		},
		pending: models.Match{ID: matchID, LeagueID: league.ID, RoundNumber: 1, MatchTime: matchTime},
		mps: []models.MatchParticipant{
			{MatchID: matchID, UserID: "a", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"}},
			{MatchID: matchID, UserID: "b", LeagueID: league.ID, RoundNumber: 1, Captain: "sol", Players: pgarray.StringArray{"bnb", "xrp", "eth", "btc"}},
		},
		currentPrices: map[models.CoinID]float64{"btc": 110, "eth": 120},
	}
	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound returned error: %v", err)
	}
	// At match_time the lineup was captain btc (+10%, x2) and players[0] eth (+20%).
	want := (2*0.10 + 0.20) / 5
	got := f.scores["a"]
	if diff := got - want; diff > 1e-9 || diff < -1e-9 {
		t.Errorf("score for a = %v; want %v, the lineup at match_time", got, want)
	}
	if f.captains["a"] != "btc" {
		t.Errorf("written captain for a = %q; want btc, the captain at match_time", f.captains["a"])
	}
}

// A round resolved half-way on an earlier pass: matches 1 and 2 are done and no
// longer pending. Their players must not become the bye.
func TestResolveRound_ByeSkipsPlayersResolvedOnAnEarlierPass(t *testing.T) {
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	league := models.League{ID: uuid.New(), StartTime: start, EndTime: start.Add(2 * MatchmakingInterval)}
	matchTime := start.Add(MatchmakingInterval)
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	pendingID := uuid.New()
	part := func(id models.UserID) models.LeagueParticipant {
		return models.LeagueParticipant{LeagueID: league.ID, UserID: id, Captain: "btc", Players: players, ScoringVersion: 2}
	}
	f := &resolveFakeStore{
		participants: []models.LeagueParticipant{part("a"), part("b"), part("c"), part("d"), part("e")},
		pending:      models.Match{ID: pendingID, LeagueID: league.ID, RoundNumber: 1, MatchTime: matchTime},
		mps: []models.MatchParticipant{
			{MatchID: pendingID, UserID: "c", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
			{MatchID: pendingID, UserID: "d", LeagueID: league.ID, RoundNumber: 1, Captain: "btc", Players: players},
		},
		// (a,b) resolved on the earlier pass, (c,d) still pending.
		opponentsByRound: map[int]map[models.UserID]models.UserID{1: {"a": "b", "b": "a", "c": "d", "d": "c"}},
	}
	if err := resolveRound(context.Background(), f, league); err != nil {
		t.Fatalf("resolveRound returned error: %v", err)
	}
	if len(f.byeWrites) != 1 || f.byeWrites[0].UserID != "e" {
		t.Fatalf("bye written for %v; want exactly one, for e", f.byeWrites)
	}
}

func (r *resolvePartRepo) ListUserIDsByWave(context.Context, uuid.UUID) ([]models.UserID, error) {
	panic("resolvePartRepo: ListUserIDsByWave")
}
func (r *resolvePartRepo) ListConfirmedJoinedWaveIDsBulk(context.Context, []models.UserID) (map[models.UserID][]uuid.UUID, error) {
	panic("resolvePartRepo: ListConfirmedJoinedWaveIDsBulk")
}

func (r *resolveMatchRepo) ListByLeague(context.Context, models.LeagueID) ([]models.Match, []models.MatchParticipant, error) {
	panic("resolveMatchRepo: unexpected ListByLeague")
}

func (f *resolveFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }
