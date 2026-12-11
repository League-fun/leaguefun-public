package notifications

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

/* ---------------------------- match result type --------------------------- */

// matchResultType MUST agree with matchmaker.matchPoints: a win is a strictly
// higher score. If the two drift, a player is told they lost a round the
// standings credit them with winning — the worst kind of notification bug,
// because the app and the buzz disagree about the same fact.
func TestMatchResultType(t *testing.T) {
	score := func(v float64) *float64 { return &v }

	for name, tc := range map[string]struct {
		payload MatchResultPayload
		want    models.NotificationType
	}{
		"higher score wins": {
			MatchResultPayload{Score: 12.4, OpponentScore: score(9.1)},
			models.NotifMatchWon,
		},
		"lower score loses": {
			MatchResultPayload{Score: 9.1, OpponentScore: score(12.4)},
			models.NotifMatchLost,
		},
		// matchPoints awards 0.5/0.5 on an exact tie — nobody won, and there is
		// no third type. See the comment on matchResultType.
		"exact draw is not a win": {
			MatchResultPayload{Score: 10, OpponentScore: score(10)},
			models.NotifMatchLost,
		},
		"a bye is a win": {
			MatchResultPayload{Score: 7.5, AutomaticWin: true},
			models.NotifMatchWon,
		},
		// Defensive: a payload with no opponent but the flag unset is still a
		// bye in every way that matters, and must not report a loss against
		// nobody.
		"missing opponent score is a win": {
			MatchResultPayload{Score: 7.5},
			models.NotifMatchWon,
		},
		"negative scores still compare": {
			MatchResultPayload{Score: -2, OpponentScore: score(-5)},
			models.NotifMatchWon,
		},
	} {
		t.Run(name, func(t *testing.T) {
			if got := matchResultType(tc.payload); got != tc.want {
				t.Errorf("matchResultType = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestEmitMatchResult_UsesTheDerivedType(t *testing.T) {
	s := &fakeStore{}
	opponent := 3.0
	err := EmitMatchResult(context.Background(), s, nil, "user-1", MatchResultPayload{
		LeagueID: uuid.New(), Score: 9, OpponentScore: &opponent,
	})
	if err != nil {
		t.Fatalf("EmitMatchResult: %v", err)
	}
	if len(s.created) != 1 || s.created[0].Type != models.NotifMatchWon {
		t.Fatalf("created = %+v, want one match_won", s.created)
	}
}

/* --------------------------------- push ---------------------------------- */

// The inbox row is the durable record; the push is best-effort. Nothing may
// reach the push channel that was not first committed.
func TestEmit_PersistsBeforePushing(t *testing.T) {
	s := &fakeStore{createErr: errors.New("db down")}
	p := &fakePusher{}

	err := EmitReferralSignup(context.Background(), s, p, "referrer", ReferralSignupPayload{
		RefereeUserID: "new-user", RefereeUsername: "satoshi",
	})
	if err == nil {
		t.Fatal("expected the store error to propagate")
	}
	if len(p.delivered) != 0 {
		t.Fatalf("pushed %d notifications despite the write failing", len(p.delivered))
	}
}

func TestEmit_PushesTheSameBytesItStored(t *testing.T) {
	s := &fakeStore{}
	p := &fakePusher{}

	if err := EmitReferralSignup(context.Background(), s, p, "referrer", ReferralSignupPayload{
		RefereeUserID: "new-user", RefereeUsername: "satoshi",
	}); err != nil {
		t.Fatalf("EmitReferralSignup: %v", err)
	}

	if len(s.created) != 1 || len(p.delivered) != 1 {
		t.Fatalf("created %d rows, pushed %d", len(s.created), len(p.delivered))
	}
	// The push renderer unmarshals what the inbox stored; a divergence here
	// would make the two surfaces describe different events.
	if string(p.delivered[0].payload) != s.created[0].Payload {
		t.Errorf("pushed payload %q != stored payload %q", p.delivered[0].payload, s.created[0].Payload)
	}
	if got := p.delivered[0].recipients; len(got) != 1 || got[0] != "referrer" {
		t.Errorf("recipients = %v, want [referrer]", got)
	}
}

// Push being unconfigured is the default everywhere except production. It must
// be an absence, not a branch — a nil Pusher cannot panic any emit site.
func TestEmit_NilPusherIsSafe(t *testing.T) {
	s := &fakeStore{}
	if err := EmitLeagueCompleted(context.Background(), s, nil, "u", LeagueCompletedPayload{
		LeagueID: uuid.New(), PayoutUSDT: "0",
	}); err != nil {
		t.Fatalf("EmitLeagueCompleted with a nil Pusher: %v", err)
	}
	if len(s.created) != 1 {
		t.Fatalf("created %d rows, want 1", len(s.created))
	}
}

/* ---------------------------- league published ---------------------------- */

func TestEmitLeaguePublished_ExcludesTheCreator(t *testing.T) {
	creator := models.UserID("creator")
	s := &fakeStore{broadcastRecipients: []models.UserID{"a", "b"}}
	p := &fakePusher{}

	league := models.League{
		ID: uuid.New(), Name: "Degen Summer", EntryFee: 20, CreatorUserID: &creator,
	}
	sent, err := EmitLeaguePublished(context.Background(), s, p, league)
	if err != nil {
		t.Fatalf("EmitLeaguePublished: %v", err)
	}
	if sent != 2 {
		t.Errorf("sent = %d, want 2", sent)
	}
	// "A new league you can join" is false for the one person already in it.
	if len(s.broadcastExcluded) != 1 || s.broadcastExcluded[0] != creator {
		t.Errorf("excluded = %v, want [creator]", s.broadcastExcluded)
	}
}

func TestEmitLeaguePublished_ScheduledLeagueExcludesNobody(t *testing.T) {
	s := &fakeStore{broadcastRecipients: []models.UserID{"a"}}
	// A scheduled league has no creator — nobody is already in it.
	if _, err := EmitLeaguePublished(context.Background(), s, nil, models.League{
		ID: uuid.New(), Name: "Moonshot League",
	}); err != nil {
		t.Fatalf("EmitLeaguePublished: %v", err)
	}
	if len(s.broadcastExcluded) != 0 {
		t.Errorf("excluded = %v, want none", s.broadcastExcluded)
	}
}

// The push fan-out must address exactly the users the broadcast INSERT
// actually wrote a row for — not the intended audience.
func TestEmitLeaguePublished_PushesTheActualRecipients(t *testing.T) {
	s := &fakeStore{broadcastRecipients: []models.UserID{"a", "b", "c"}}
	p := &fakePusher{}

	league := models.League{ID: uuid.New(), Name: "Degen Summer"}
	if _, err := EmitLeaguePublished(context.Background(), s, p, league); err != nil {
		t.Fatalf("EmitLeaguePublished: %v", err)
	}
	if len(p.delivered) != 1 {
		t.Fatalf("delivered %d fan-outs, want 1", len(p.delivered))
	}
	if got := len(p.delivered[0].recipients); got != 3 {
		t.Errorf("pushed to %d users, want 3", got)
	}

	var payload LeaguePublishedPayload
	if err := json.Unmarshal(p.delivered[0].payload, &payload); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if payload.LeagueID != league.ID || payload.LeagueName != "Degen Summer" {
		t.Errorf("payload = %+v, want the league's id and name", payload)
	}
}

// An empty broadcast (no users, or everyone excluded) must not queue a push
// job addressed to nobody.
func TestEmitLeaguePublished_NoRecipientsPushesNothing(t *testing.T) {
	s := &fakeStore{}
	p := &fakePusher{}
	if _, err := EmitLeaguePublished(context.Background(), s, p, models.League{ID: uuid.New()}); err != nil {
		t.Fatalf("EmitLeaguePublished: %v", err)
	}
	if len(p.delivered) != 0 {
		t.Errorf("delivered %d fan-outs to nobody", len(p.delivered))
	}
}

/* --------------------------------- fakes ---------------------------------- */

type deliveredPush struct {
	t          models.NotificationType
	recipients []models.UserID
	payload    []byte
}

type fakePusher struct{ delivered []deliveredPush }

func (p *fakePusher) Deliver(t models.NotificationType, recipients []models.UserID, payload []byte) {
	p.delivered = append(p.delivered, deliveredPush{t: t, recipients: recipients, payload: payload})
}

// fakeStore implements only Notification(); every other repo panics, so a
// test that accidentally reaches one fails loudly rather than silently.
type fakeStore struct {
	store.Store
	created   []models.Notification
	createErr error

	broadcastRecipients []models.UserID
	broadcastExcluded   []models.UserID

	// For MaybeEmitBadgeTransitions: the row it reads, and whether it cleared.
	user         models.User
	badgeCleared bool
}

func (s *fakeStore) User() store.UserRepo { return &fakeUserRepo{s: s} }
func (s *fakeStore) League() store.LeagueRepo {
	return &fakeLeagueRepo{}
}
func (s *fakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &fakeParticipantRepo{}
}

type fakeUserRepo struct {
	store.UserRepo
	s *fakeStore
}

func (r *fakeUserRepo) GetByPrivyID(_ context.Context, _ models.UserID) (models.User, error) {
	return r.s.user, nil
}

func (r *fakeUserRepo) SetLastNotifiedStreak(_ context.Context, _ models.UserID, _ int) error {
	return nil
}

func (r *fakeUserRepo) ClearClaimedBadge(_ context.Context, _ models.UserID) (models.User, error) {
	r.s.badgeCleared = true
	return r.s.user, nil
}

// No joined waves and no waves at all, so ComputeStreak walks to 0 — the
// streak-collapse these tests are about, with no fixture scaffolding.
type fakeLeagueRepo struct{ store.LeagueRepo }

func (r *fakeLeagueRepo) ListWavesAfterEnrollmentStart(_ context.Context) ([]store.Wave, error) {
	return nil, nil
}

type fakeParticipantRepo struct{ store.LeagueParticipantRepo }

func (r *fakeParticipantRepo) ListConfirmedJoinedWaveIDs(_ context.Context, _ models.UserID) ([]uuid.UUID, error) {
	return nil, nil
}

func (s *fakeStore) Notification() store.NotificationRepo { return &fakeNotificationRepo{s: s} }

type fakeNotificationRepo struct {
	store.NotificationRepo
	s *fakeStore
}

func (r *fakeNotificationRepo) Create(_ context.Context, n models.Notification) (models.Notification, error) {
	if r.s.createErr != nil {
		return models.Notification{}, r.s.createErr
	}
	r.s.created = append(r.s.created, n)
	return n, nil
}

func (r *fakeNotificationRepo) CreateBroadcast(_ context.Context, t models.NotificationType, payload string, exclude []models.UserID) ([]models.UserID, error) {
	r.s.broadcastExcluded = exclude
	for _, id := range r.s.broadcastRecipients {
		r.s.created = append(r.s.created, models.Notification{UserID: id, Type: t, Payload: payload})
	}
	return r.s.broadcastRecipients, nil
}

/* ------------------------- paid-pro demotion guard ------------------------ */

// badgeTransitionUser is a PRO holder whose streak has just collapsed to 0 —
// the state that triggers the demotion path.
func badgeTransitionUser(proViaDev, proViaPurchase bool) models.User {
	pro := models.BadgeTierPro
	return models.User{
		PrivyUserID:        "did:privy:someone",
		ClaimedBadge:       &pro,
		LastNotifiedStreak: 3,
		ProViaDev:          proViaDev,
		ProViaPurchase:     proViaPurchase,
	}
}

// TestMaybeEmitBadgeTransitions_PurchasedProIsNotCleared covers the guard
// directly, which is the only way to cover it at all.
//
// The demotion SWEEP tests cannot: `demoteLapsedPros` iterates
// ListEagerDemotionCandidates, and that query now excludes purchased users — so
// the sweep returns before ever reaching this function and its assertions pass
// whether or not the guard exists. Delete the `!exempt` condition and this test
// fails while those stay green.
//
// The lazy path is also the one that matters in production: GET
// /users/self/streak and the post-apply hook both call straight into here,
// bypassing the candidate query entirely.
func TestMaybeEmitBadgeTransitions_PurchasedProIsNotCleared(t *testing.T) {
	s := &fakeStore{user: badgeTransitionUser(false, true)}

	if err := MaybeEmitBadgeTransitions(context.Background(), s, nil, "did:privy:someone", time.Now()); err != nil {
		t.Fatalf("MaybeEmitBadgeTransitions: %v", err)
	}

	if s.badgeCleared {
		t.Error("cleared a PRO badge that was paid for")
	}
}

// TestMaybeEmitBadgeTransitions_DevProIsNotCleared pins the other half of the
// same condition on the lazy path, where it is easy to lose.
func TestMaybeEmitBadgeTransitions_DevProIsNotCleared(t *testing.T) {
	s := &fakeStore{user: badgeTransitionUser(true, false)}

	if err := MaybeEmitBadgeTransitions(context.Background(), s, nil, "did:privy:someone", time.Now()); err != nil {
		t.Fatalf("MaybeEmitBadgeTransitions: %v", err)
	}

	if s.badgeCleared {
		t.Error("cleared a dev-granted PRO badge")
	}
}

// TestMaybeEmitBadgeTransitions_EarnedProIsStillCleared is the control: without
// it the two tests above would pass just as well against a function that never
// clears anything at all.
func TestMaybeEmitBadgeTransitions_EarnedProIsStillCleared(t *testing.T) {
	s := &fakeStore{user: badgeTransitionUser(false, false)}

	if err := MaybeEmitBadgeTransitions(context.Background(), s, nil, "did:privy:someone", time.Now()); err != nil {
		t.Fatalf("MaybeEmitBadgeTransitions: %v", err)
	}

	if !s.badgeCleared {
		t.Error("an EARNED pro whose streak collapsed kept its badge")
	}
}

// A claim that raced the demotion leaves an earned badge underwater at an
// unchanged baseline, and only the fast path sees that state.
func TestMaybeEmitBadgeTransitions_UnchangedStreakStillClearsAnUnderwaterEarnedBadge(t *testing.T) {
	user := badgeTransitionUser(false, false)
	user.LastNotifiedStreak = 0
	s := &fakeStore{user: user}

	if err := MaybeEmitBadgeTransitions(context.Background(), s, nil, "did:privy:someone", time.Now()); err != nil {
		t.Fatalf("MaybeEmitBadgeTransitions: %v", err)
	}

	if !s.badgeCleared {
		t.Error("an EARNED pro below its threshold survived an unchanged streak")
	}
}

// Purchased PRO is permanent (docs/DECISIONS.md), at an unchanged baseline too.
func TestMaybeEmitBadgeTransitions_UnchangedStreakKeepsPurchasedPro(t *testing.T) {
	user := badgeTransitionUser(false, true)
	user.LastNotifiedStreak = 0
	s := &fakeStore{user: user}

	if err := MaybeEmitBadgeTransitions(context.Background(), s, nil, "did:privy:someone", time.Now()); err != nil {
		t.Fatalf("MaybeEmitBadgeTransitions: %v", err)
	}

	if s.badgeCleared {
		t.Error("cleared a PRO badge that was paid for")
	}
}
