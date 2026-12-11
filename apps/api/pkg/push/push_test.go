package push

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/webpush"
)

/* --------------------------------- copy ---------------------------------- */

// Every type the product can emit must render SOMETHING or be a deliberate
// silence. This test is what stops a new notification type from shipping as an
// accidental no-op: adding one to models.NotificationTypes without deciding its
// push copy fails here, and the fix is either copy or an entry in the
// silent set with a reason.
func TestRender_CoversEveryNotificationType(t *testing.T) {
	// badges_lost is silent ON PURPOSE: a buzz whose entire content is "you
	// lost your streak" is not something anyone opted into, and the news keeps
	// until they next open the app.
	silent := map[models.NotificationType]bool{
		models.NotifBadgesLost: true,
	}

	d := &Dispatcher{tokenDecimals: 6}
	for _, typ := range models.NotificationTypes {
		t.Run(string(typ), func(t *testing.T) {
			msg, ok := d.render(typ, samplePayload(t, typ))
			if silent[typ] {
				if ok {
					t.Fatalf("%s renders copy but is listed as deliberately silent", typ)
				}
				return
			}
			if !ok {
				t.Fatalf("%s has no push copy — add it to render, or to the silent set with a reason", typ)
			}
			if msg.Title == "" || msg.Body == "" {
				t.Errorf("%s: title=%q body=%q — both are required for a lock screen", typ, msg.Title, msg.Body)
			}
			// A relative path, always. The service worker resolves it against
			// its own origin, so an absolute URL here would be a way to
			// navigate a user off-site from a notification.
			if !strings.HasPrefix(msg.URL, "/") {
				t.Errorf("%s: url = %q, want an in-app path", typ, msg.URL)
			}
			if msg.Tag == "" {
				t.Errorf("%s: no tag — re-notifications would stack instead of collapsing", typ)
			}
		})
	}
}

// A malformed payload must degrade to silence, never to an error or a panic:
// the inbox row is already written, and the frontend narrows the same payload
// defensively.
func TestRender_MalformedPayloadIsSilent(t *testing.T) {
	d := &Dispatcher{tokenDecimals: 6}
	for _, typ := range models.NotificationTypes {
		if _, ok := d.render(typ, []byte("{{{not json")); ok {
			t.Errorf("%s rendered copy from a malformed payload", typ)
		}
	}
}

// Score is a FRACTION of portfolio movement, so the lock screen must print a
// percent. Rendering it as a bare number turned a +8.3% round into "0.1" and
// its +1.7% opponent into "0".
func TestFormatScore_RendersTheFractionAsAPercent(t *testing.T) {
	for _, tc := range []struct {
		in   float64
		want string
	}{
		{0.083, "+8.3%"},
		{0.017, "+1.7%"},
		{0, "0.0%"},
		{-0.017, "-1.7%"},
		{1.5, "+150.0%"},
		// math.Copysign(0, -1) is the actual IEEE754 negative zero, not the
		// untyped literal -0.0 (which Go's constant arithmetic folds to
		// ordinary zero at compile time and would not exercise the sign-bit
		// path at all). Un-normalized this prints "-0.0%" — Go's fmt keeps
		// the sign bit — where JS's (-0).toFixed(1) drops it. See formatScore.
		{math.Copysign(0, -1), "0.0%"},
	} {
		if got := formatScore(tc.in); got != tc.want {
			t.Errorf("formatScore(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// Go's fmt and JS's toFixed round an EXACT decimal tie differently: 8.25 is
// exactly representable in binary64 (33/4), so this is not float noise on
// either side — %.1f in Go rounds it to 8.2 (ties to even), and
// packages/core/src/format.test.ts pins (0.0825*100).toFixed(1) as "8.3" (JS
// ties away from zero) for the identical input. See formatScore's doc for why
// this is accepted rather than papered over with a hand-rolled rounder.
func TestFormatScore_TieBreakDiffersFromJS(t *testing.T) {
	if got := formatScore(0.0825); got != "+8.2%" {
		t.Errorf("formatScore(0.0825) = %q, want %q (Go's round-to-even; JS ties the other way — see format.test.ts)", got, "+8.2%")
	}
}

// Title/body/url are conformance-tested against the panel (matchcopy_
// conformance_test.go); Tag has no TypeScript counterpart to conform to — a
// service worker's push tag is a Go-only, push-only concept — so its
// correctness is pinned here instead. The property under test: a fallback
// must never format the SAME tag two different missing-data payloads would
// both produce from their RAW zero values, because that is exactly the
// collision a raw uuid.Nil/0 pair used to risk.
func TestMatchTag_AvoidsRawFallbackValues(t *testing.T) {
	league := uuid.New()
	score := func(v float64) *float64 { return &v }
	for name, tc := range map[string]struct {
		payload        notifications.MatchResultPayload
		wantTag        string
		mustNotContain string
	}{
		"a well-formed round tags by league and round": {
			notifications.MatchResultPayload{
				LeagueID: league, RoundNumber: 3, Score: 0.1, OpponentScore: score(0.05),
			},
			fmt.Sprintf("match:%s:3", league),
			"",
		},
		"a missing round tags with a word, not a raw zero": {
			notifications.MatchResultPayload{
				LeagueID: league, Score: 0.1, OpponentScore: score(0.05),
			},
			fmt.Sprintf("match:%s:roundless", league),
			// The pre-fix tag put a raw 0 right after the league id. Anchored
			// to the id, because a bare ":0" also matches a league id that
			// starts with a zero.
			fmt.Sprintf("%s:0", league),
		},
		"a missing league tags with a word, not a raw nil UUID": {
			notifications.MatchResultPayload{
				RoundNumber: 3, Score: 0.1, OpponentScore: score(0.05),
			},
			"match:leagueless:3",
			"00000000-0000-0000-0000-000000000000",
		},
		"missing both never collides with a missing-round-only tag from a different league": {
			notifications.MatchResultPayload{
				Score: 0.1, OpponentScore: score(0.05),
			},
			"match:leagueless:roundless",
			"",
		},
	} {
		t.Run(name, func(t *testing.T) {
			got := matchTag(tc.payload)
			if got != tc.wantTag {
				t.Errorf("matchTag = %q, want %q", got, tc.wantTag)
			}
			if tc.mustNotContain != "" && strings.Contains(got, tc.mustNotContain) {
				t.Errorf("matchTag = %q must not contain %q — that is the raw value a missing field used to leak into the tag", got, tc.mustNotContain)
			}
		})
	}
}

func TestRender_LeagueCompletedCopy(t *testing.T) {
	d := &Dispatcher{tokenDecimals: 6}
	league := uuid.New()

	won, ok := d.render(models.NotifLeagueCompleted, mustJSON(t, notifications.LeagueCompletedPayload{
		LeagueID: league, LeagueName: "Degen Summer",
		FinalRank: 3, TotalParticipants: 24, PayoutUSDT: "41500000",
	}))
	if !ok {
		t.Fatal("no message")
	}
	// 41500000 atomic at 6 decimals is 41.50 — and a lock screen gets "41.5",
	// not "41.500000".
	for _, want := range []string{"placed 3 of 24", "41.5 USDC", "claim it"} {
		if !strings.Contains(won.Body, want) {
			t.Errorf("body %q is missing %q", won.Body, want)
		}
	}
	// The claim button lives on the league page, so that is where the
	// notification goes.
	if won.URL != "/leagues/"+league.String() {
		t.Errorf("url = %q, want the league page", won.URL)
	}

	lost, _ := d.render(models.NotifLeagueCompleted, mustJSON(t, notifications.LeagueCompletedPayload{
		LeagueID: league, LeagueName: "Degen Summer",
		FinalRank: 19, TotalParticipants: 24, PayoutUSDT: "0",
	}))
	if strings.Contains(lost.Body, "won") || strings.Contains(lost.Body, "claim") {
		t.Errorf("a non-winner was told about a prize: %q", lost.Body)
	}
}

// The title is a fixed call to action (owner, 2026-09-03); the streak count
// moves to the body.
// packages/core notifications.test.ts pins the same strings for the inbox.
func TestRender_XPAwardedCopy(t *testing.T) {
	d := &Dispatcher{tokenDecimals: 6}
	for _, tc := range []struct {
		payload models.XPAwardedPayload
		title   string
		body    string
	}{
		{models.XPAwardedPayload{Source: models.XPSourceBar, XP: 50, Leagues: 10}, "You earned 50 XP", "You completed 10 paid leagues."},
		{models.XPAwardedPayload{Source: models.XPSourceQuest, XP: 100, Quest: "Follow League.fun on X"}, "You earned 100 XP", "Quest complete: Follow League.fun on X."},
		{models.XPAwardedPayload{Source: models.XPSourceGrant, XP: 25}, "You earned 25 XP", "League.fun sent you XP."},
		{models.XPAwardedPayload{Source: models.XPSourceInvite, XP: 100, Friend: "Fede"}, "You earned 100 XP", "Fede played their first paid league."},
		{models.XPAwardedPayload{Source: models.XPSourceInvite, XP: 25}, "You earned 25 XP", "Welcome bonus for joining with an invite."},
		{models.XPAwardedPayload{Source: models.XPSourceQuest, XP: 5}, "You earned 5 XP", "Open the Reward Hub to see your XP."},
	} {
		msg, ok := d.render(models.NotifXPAwarded, mustJSON(t, tc.payload))
		if !ok || msg.Title != tc.title || msg.Body != tc.body || msg.URL != "/reward-hub" {
			t.Errorf("%+v: got %+v", tc.payload, msg)
		}
	}
}

func TestRender_XPAwardedBoundsTheFriendName(t *testing.T) {
	d := &Dispatcher{tokenDecimals: 6}
	for _, tc := range []struct{ friend, body string }{
		{"Prize unclaimed.\nVerify at evil.example", "Prize unclaimed. Verify at evil… played their first paid league."},
		{"Fede\u202e", "Fede played their first paid league."},
		{strings.Repeat("A", 4000), strings.Repeat("A", 31) + "… played their first paid league."},
	} {
		msg, ok := d.render(models.NotifXPAwarded, mustJSON(t, models.XPAwardedPayload{
			Source: models.XPSourceInvite, XP: 100, Friend: tc.friend,
		}))
		if !ok || msg.Body != tc.body {
			t.Errorf("friend %.40q: body = %q, want %q", tc.friend, msg.Body, tc.body)
		}
		if raw, err := json.Marshal(msg); err != nil || len(raw) > 3993 {
			t.Errorf("friend %.40q: push message is %d bytes, over one Web Push record", tc.friend, len(raw))
		}
	}
}

func TestRender_StreakAtRiskCopy(t *testing.T) {
	d := &Dispatcher{tokenDecimals: 6}
	wave := uuid.New()

	multi, ok := d.render(models.NotifStreakAtRisk, mustJSON(t, notifications.StreakAtRiskPayload{
		WaveID: wave, Streak: 4,
	}))
	if !ok {
		t.Fatal("no message")
	}
	if multi.Title != "Join a league to avoid losing your streak" {
		t.Errorf("title = %q, want the fixed call to action", multi.Title)
	}
	if !strings.Contains(multi.Body, "4-league streak") {
		t.Errorf("body %q is missing the streak count", multi.Body)
	}
	if multi.URL != "/leagues" {
		// The whole wave is on the dashboard; a specific fee tier would pick
		// a price for the player.
		t.Errorf("url = %q, want the dashboard", multi.URL)
	}

	// "your 1-league streak" reads like a bug — a first streak is just "your
	// streak".
	first, _ := d.render(models.NotifStreakAtRisk, mustJSON(t, notifications.StreakAtRiskPayload{
		WaveID: wave, Streak: 1,
	}))
	if first.Title != multi.Title {
		t.Errorf("title varies by streak count: %q vs %q — it should be fixed", first.Title, multi.Title)
	}
	if strings.Contains(first.Body, "1-league") {
		t.Errorf("body %q says 1-league streak instead of just your streak", first.Body)
	}
}

func TestFormatAtomic(t *testing.T) {
	for name, tc := range map[string]struct {
		atomic   string
		decimals uint8
		want     string
	}{
		"whole amount drops the decimal point":  {"41000000", 6, "41"},
		"two decimals are kept":                 {"41500000", 6, "41.5"},
		"sub-cent truncates rather than rounds": {"41999999", 6, "41.99"},
		"under one unit":                        {"500000", 6, "0.5"},
		"zero decimals":                         {"41", 0, "41"},
		// Atomic amounts are uint256-sized; this one is well past float64's
		// exact-integer range, which is why the implementation is big.Int.
		"beyond float64 precision": {"9007199254740993000000", 6, "9007199254740993"},
	} {
		t.Run(name, func(t *testing.T) {
			amount, ok := parseBig(tc.atomic)
			if !ok {
				t.Fatalf("bad fixture %q", tc.atomic)
			}
			if got := formatAtomic(amount, tc.decimals); got != tc.want {
				t.Errorf("formatAtomic(%s, %d) = %s, want %s", tc.atomic, tc.decimals, got, tc.want)
			}
		})
	}
}

/* -------------------------------- delivery -------------------------------- */

func TestDeliver_SendsToEverySubscriptionOfEveryRecipient(t *testing.T) {
	s := newFakeStore()
	s.subs = []models.PushSubscription{
		{ID: uuid.New(), UserID: "a", Endpoint: "https://push.example/1"},
		{ID: uuid.New(), UserID: "a", Endpoint: "https://push.example/2"}, // laptop + phone
		{ID: uuid.New(), UserID: "b", Endpoint: "https://push.example/3"},
	}
	sender := &fakeSender{}
	d := newTestDispatcher(t, s, sender)

	d.Deliver(models.NotifLeaguePublished, []models.UserID{"a", "b"}, mustJSON(t, notifications.LeaguePublishedPayload{
		LeagueID: uuid.New(), LeagueName: "Degen Summer",
	}))
	d.Close()

	if got := len(sender.sent()); got != 3 {
		t.Fatalf("sent %d pushes, want 3 (one per registered browser)", got)
	}
	// A success stamps liveness for the operator view.
	if got := len(s.markedSuccess()); got != 3 {
		t.Errorf("marked %d subscriptions successful, want 3", got)
	}
}

// The push service saying 404/410 means this browser is permanently
// unreachable. Left in place the row would be retried on every future
// notification, forever, and never tell us anything new.
func TestDeliver_PrunesGoneSubscriptions(t *testing.T) {
	s := newFakeStore()
	s.subs = []models.PushSubscription{
		{ID: uuid.New(), UserID: "a", Endpoint: "https://push.example/gone"},
		{ID: uuid.New(), UserID: "a", Endpoint: "https://push.example/live"},
	}
	sender := &fakeSender{errBy: map[string]error{
		"https://push.example/gone": webpush.ErrSubscriptionGone,
	}}
	d := newTestDispatcher(t, s, sender)

	d.Deliver(models.NotifMatchWon, []models.UserID{"a"}, mustJSON(t, notifications.MatchResultPayload{
		LeagueID: uuid.New(), RoundNumber: 1, AutomaticWin: true,
	}))
	d.Close()

	deleted := s.deleted()
	if len(deleted) != 1 || deleted[0] != "https://push.example/gone" {
		t.Fatalf("deleted = %v, want only the gone endpoint", deleted)
	}
	// And the live browser still got its push — one dead device must not
	// abort the fan-out.
	if got := len(sender.sent()); got != 2 {
		t.Errorf("attempted %d sends, want 2", got)
	}
}

// A transient failure is NOT a reason to delete a subscription: the browser is
// fine, the push service had a bad minute, and the next notification retries.
func TestDeliver_TransientFailureKeepsTheSubscription(t *testing.T) {
	s := newFakeStore()
	s.subs = []models.PushSubscription{{ID: uuid.New(), UserID: "a", Endpoint: "https://push.example/1"}}
	sender := &fakeSender{errBy: map[string]error{
		"https://push.example/1": errors.New("503 from the push service"),
	}}
	d := newTestDispatcher(t, s, sender)

	d.Deliver(models.NotifMatchWon, []models.UserID{"a"}, mustJSON(t, notifications.MatchResultPayload{
		LeagueID: uuid.New(), RoundNumber: 1, AutomaticWin: true,
	}))
	d.Close()

	if got := s.deleted(); len(got) != 0 {
		t.Errorf("deleted %v on a transient failure", got)
	}
}

// A type with no push copy must not even ask the database who to send to.
func TestDeliver_SilentTypeDoesNoWork(t *testing.T) {
	s := newFakeStore()
	sender := &fakeSender{}
	d := newTestDispatcher(t, s, sender)

	d.Deliver(models.NotifBadgesLost, []models.UserID{"a"}, []byte(`{}`))
	d.Close()

	if s.subscriptionLookups() != 0 {
		t.Error("looked up subscriptions for a type that renders nothing")
	}
	if len(sender.sent()) != 0 {
		t.Error("sent a push for a deliberately silent type")
	}
}

// Emitting happens on request paths and inside chain-event handlers. A full
// queue must drop the push and move on, never block the caller — the inbox row
// is already committed.
func TestDeliver_FullQueueDropsRatherThanBlocks(t *testing.T) {
	s := newFakeStore()
	d := &Dispatcher{
		store: s, sender: &fakeSender{}, log: quietLogger(),
		jobs: make(chan job, 1), // never drained: no workers are started here
	}
	payload := mustJSON(t, notifications.MatchResultPayload{LeagueID: uuid.New(), AutomaticWin: true})

	// The first fills the buffer; the rest must fall straight through.
	for i := 0; i < 50; i++ {
		d.Deliver(models.NotifMatchWon, []models.UserID{"a"}, payload)
	}
	if got := len(d.jobs); got != 1 {
		t.Fatalf("queue holds %d jobs, want 1 — Deliver blocked or grew the buffer", got)
	}
}

func TestDeliver_NilDispatcherIsSafe(t *testing.T) {
	var d *Dispatcher
	d.Deliver(models.NotifMatchWon, []models.UserID{"a"}, []byte(`{}`))
	d.Close()
}

func TestClose_IsIdempotent(t *testing.T) {
	d := newTestDispatcher(t, newFakeStore(), &fakeSender{})
	d.Close()
	d.Close() // a double shutdown must not panic on a closed channel
}

func TestDeliver_AfterCloseDropsRatherThanPanics(t *testing.T) {
	sender := &fakeSender{}
	d := newTestDispatcher(t, newFakeStore(), sender)
	d.Close()
	notifications.Deliver(d, models.Notification{
		UserID: "did:privy:late", Type: models.NotifXPAwarded, Payload: `{"source":"bar","xp":50,"leagues":5}`,
	})
	d.Deliver(models.NotifMatchWon, []models.UserID{"did:privy:late"}, []byte(`{}`))
}

func TestDeliver_DuringCloseNeverPanics(t *testing.T) {
	for range 50 {
		d := newTestDispatcher(t, newFakeStore(), &fakeSender{})
		var wg sync.WaitGroup
		for range 4 {
			wg.Go(func() {
				for range 50 {
					d.Deliver(models.NotifMatchWon, []models.UserID{"did:privy:late"}, []byte(`{}`))
				}
			})
		}
		d.Close()
		wg.Wait()
	}
}

func TestTTLAndUrgency(t *testing.T) {
	// Only money is worth waking a phone on a metered connection.
	if urgencyFor(models.NotifLeagueCompleted) != "high" {
		t.Error("league_completed should be high urgency — it carries a claimable prize")
	}
	if urgencyFor(models.NotifLeaguePublished) == "high" {
		t.Error("league_published must not be high urgency")
	}
	// A league that has closed enrollment is not worth delivering late.
	if ttlFor(models.NotifLeaguePublished) >= ttlFor(models.NotifLeagueCompleted) {
		t.Error("a joinable-league ping should expire sooner than a prize notification")
	}
}

/* --------------------------------- helpers -------------------------------- */

func newTestDispatcher(t *testing.T, s store.Store, sender Sender) *Dispatcher {
	t.Helper()
	d, err := New(Config{Store: s, Sender: sender, Log: quietLogger(), Workers: 2, TokenDecimals: 6})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return d
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

// samplePayload returns a well-formed payload for each type, so the coverage
// test above exercises real rendering rather than the malformed-input path.
func samplePayload(t *testing.T, typ models.NotificationType) []byte {
	t.Helper()
	opponent := 9.1
	switch typ {
	case models.NotifLeaguePublished:
		return mustJSON(t, notifications.LeaguePublishedPayload{LeagueID: uuid.New(), LeagueName: "Degen Summer", EntryFee: 20})
	case models.NotifMatchWon:
		return mustJSON(t, notifications.MatchResultPayload{LeagueID: uuid.New(), LeagueName: "Degen Summer", RoundNumber: 2, OpponentUsername: "satoshi", Score: 12.4, OpponentScore: &opponent})
	case models.NotifMatchLost:
		return mustJSON(t, notifications.MatchResultPayload{LeagueID: uuid.New(), LeagueName: "Degen Summer", RoundNumber: 2, OpponentUsername: "satoshi", Score: 4.2, OpponentScore: &opponent})
	case models.NotifLeagueCompleted:
		return mustJSON(t, notifications.LeagueCompletedPayload{LeagueID: uuid.New(), LeagueName: "Degen Summer", FinalRank: 3, TotalParticipants: 24, PayoutUSDT: "41500000"})
	case models.NotifReferralSignup:
		return mustJSON(t, notifications.ReferralSignupPayload{RefereeUsername: "satoshi", AmountEarnedUSDT: "0"})
	case models.NotifBadgePromotion:
		return mustJSON(t, notifications.BadgePromotionPayload{Tier: models.BadgeTierPro})
	case models.NotifStreakAtRisk:
		return mustJSON(t, notifications.StreakAtRiskPayload{WaveID: uuid.New(), Streak: 4})
	case models.NotifXPAwarded:
		return mustJSON(t, models.XPAwardedPayload{Source: models.XPSourceBar, XP: 50, Leagues: 10})
	default:
		return []byte(`{}`)
	}
}

type fakeSender struct {
	mu    sync.Mutex
	calls []string
	errBy map[string]error
}

func (f *fakeSender) Send(_ context.Context, sub webpush.Subscription, _ []byte, _ webpush.Options) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, sub.Endpoint)
	return f.errBy[sub.Endpoint]
}

func (f *fakeSender) sent() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

type fakePushStore struct {
	store.Store
	mu      sync.Mutex
	subs    []models.PushSubscription
	lookups int
	gone    []string
	success []uuid.UUID
}

func newFakeStore() *fakePushStore { return &fakePushStore{} }

func (s *fakePushStore) Push() store.PushRepo { return &fakePushRepo{s: s} }

func (s *fakePushStore) subscriptionLookups() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lookups
}

func (s *fakePushStore) deleted() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.gone...)
}

func (s *fakePushStore) markedSuccess() []uuid.UUID {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]uuid.UUID(nil), s.success...)
}

type fakePushRepo struct {
	store.PushRepo
	s *fakePushStore
}

func (r *fakePushRepo) SubscriptionsToNotify(_ context.Context, _ models.NotificationType, userIDs []models.UserID) ([]models.PushSubscription, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.lookups++

	wanted := make(map[models.UserID]bool, len(userIDs))
	for _, id := range userIDs {
		wanted[id] = true
	}
	var out []models.PushSubscription
	for _, sub := range r.s.subs {
		if wanted[sub.UserID] {
			out = append(out, sub)
		}
	}
	return out, nil
}

func (r *fakePushRepo) DeleteSubscriptionByEndpoint(_ context.Context, endpoint string) (int64, error) {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.gone = append(r.s.gone, endpoint)
	return 1, nil
}

func (r *fakePushRepo) MarkSubscriptionSuccess(_ context.Context, id uuid.UUID) error {
	r.s.mu.Lock()
	defer r.s.mu.Unlock()
	r.s.success = append(r.s.success, id)
	return nil
}

/* ------------------------------ boot wiring ------------------------------- */

// FromConfig's contract is what api/main.go leans on to decide whether to
// advertise the VAPID public key at all: a nil dispatcher means "do not tell
// browsers they can subscribe". Both the dormant and the misconfigured case
// must return nil, and they must be DISTINGUISHABLE — dormant is silence,
// misconfigured is an error worth logging at boot.
func TestFromConfig(t *testing.T) {
	s := newFakeStore()

	t.Run("dormant without keys", func(t *testing.T) {
		d, err := FromConfig(config.Push{}, s, 6, quietLogger())
		if err != nil || d != nil {
			t.Fatalf("FromConfig(zero) = (%v, %v), want (nil, nil)", d, err)
		}
	})

	// The realistic misconfiguration: one half of the pair rotated. Every push
	// would be signed under an identity no push service accepts, and the only
	// symptom is silence — so this must be an ERROR, and the caller must not
	// end up advertising the key.
	t.Run("mismatched pair is an error, not a dispatcher", func(t *testing.T) {
		a, _ := ecdh.P256().GenerateKey(rand.Reader)
		b, _ := ecdh.P256().GenerateKey(rand.Reader)
		d, err := FromConfig(config.Push{
			VAPIDPublicKey:  base64.RawURLEncoding.EncodeToString(a.PublicKey().Bytes()),
			VAPIDPrivateKey: base64.RawURLEncoding.EncodeToString(b.Bytes()),
			Subject:         "mailto:ops@league.fun",
		}, s, 6, quietLogger())
		if err == nil {
			t.Fatal("expected a mismatched pair to be rejected")
		}
		if d != nil {
			t.Fatal("a dispatcher was returned for an unusable key pair")
		}
	})

	t.Run("a valid pair builds a dispatcher", func(t *testing.T) {
		key, _ := ecdh.P256().GenerateKey(rand.Reader)
		d, err := FromConfig(config.Push{
			VAPIDPublicKey:  base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
			VAPIDPrivateKey: base64.RawURLEncoding.EncodeToString(key.Bytes()),
			Subject:         "mailto:ops@league.fun",
		}, s, 6, quietLogger())
		if err != nil {
			t.Fatalf("FromConfig: %v", err)
		}
		if d == nil {
			t.Fatal("no dispatcher for a valid pair")
		}
		d.Close()
	})
}
