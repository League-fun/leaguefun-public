// Package push turns an emitted notification into a browser push.
//
// It sits between pkg/notifications (what happened) and pkg/webpush (how to
// encrypt and POST it), and owns the three things neither of those should:
//
//   - the WORDS. A lock screen gets a title and one line, with no icon, no
//     timestamp and no surrounding page to lean on — so the copy here is not
//     the inbox's copy, and it is not a translation of it either. The one
//     exception is match results: see matchMessage.
//   - the AUDIENCE. Preferences gate push and only push; the inbox row is
//     already written by the time anything here runs.
//   - the BACKPRESSURE. Emitting happens on request paths and inside chain-
//     event handlers, and one league_published can address the whole fleet.
//     Deliver returns immediately; a bounded pool does the HTTP.
package push

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/webpush"
	"github.com/google/uuid"
)

// Sender is pkg/webpush.Client, narrowed to what the dispatcher uses so tests
// can substitute a recorder without a TLS server.
type Sender interface {
	Send(ctx context.Context, sub webpush.Subscription, payload []byte, opts webpush.Options) error
}

// Message is what the service worker receives, verbatim, as the body of a
// `push` event. Deliberately flat and pre-rendered: apps/web/public/push-sw.js
// is a plain script outside the app bundle — it cannot import @leaguefun/core
// to derive copy, and giving it logic to derive would mean a second
// implementation of the wording rules that nothing type-checks against.
type Message struct {
	Title string `json:"title"`
	Body  string `json:"body"`
	// URL is the in-app path the notification opens. Always a path, never an
	// absolute URL: the worker resolves it against its own origin, so a
	// payload can never navigate a user off-site.
	URL string `json:"url"`
	// Tag collapses re-notifications on the same subject — a second push about
	// one league replaces the first on the lock screen rather than stacking.
	Tag string `json:"tag"`
}

// Config is the boot-time wiring.
type Config struct {
	Store  store.Store
	Sender Sender
	Log    *slog.Logger
	// Workers bounds concurrent HTTP calls to push services. Zero picks 8 —
	// enough that a fleet-wide broadcast drains promptly, low enough that it
	// cannot starve the API's own outbound connection budget.
	Workers int
	// Queue bounds the backlog. A FULL queue DROPS the push and logs it, which
	// is the right failure: the inbox row is already committed, and blocking a
	// chain-event handler behind a push backlog would stall indexing.
	Queue int
	// TokenDecimals renders atomic amounts for display. Comes from the same
	// on-chain PaymentToken() lookup the API's reward responses use, so a
	// notification and the page it links to never disagree about a number.
	TokenDecimals uint8
	// SendTimeout bounds one push service call.
	SendTimeout time.Duration
}

// Dispatcher implements notifications.Pusher.
type Dispatcher struct {
	store         store.Store
	sender        Sender
	log           *slog.Logger
	tokenDecimals uint8
	sendTimeout   time.Duration

	jobs chan job
	wg   sync.WaitGroup

	// closeOnce guards Close so a double shutdown (the API closes on SIGTERM,
	// and tests defer it) cannot panic on a closed channel.
	closeOnce sync.Once
	// mu and closed fence Deliver from Close. A scheduler runner that the
	// shutdown drain abandoned can still deliver after Close, and a send on
	// the closed jobs channel panics.
	mu     sync.RWMutex
	closed bool
}

type job struct {
	t          models.NotificationType
	recipients []models.UserID
	payload    []byte
}

const (
	defaultWorkers     = 8
	defaultQueue       = 512
	defaultSendTimeout = 10 * time.Second
)

// New starts the worker pool. The returned Dispatcher must be Closed at
// shutdown so in-flight pushes drain rather than vanishing with the process.
func New(cfg Config) (*Dispatcher, error) {
	if cfg.Store == nil || cfg.Sender == nil {
		return nil, errors.New("push: Store and Sender are required")
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	if cfg.Workers <= 0 {
		cfg.Workers = defaultWorkers
	}
	if cfg.Queue <= 0 {
		cfg.Queue = defaultQueue
	}
	if cfg.SendTimeout <= 0 {
		cfg.SendTimeout = defaultSendTimeout
	}

	d := &Dispatcher{
		store:         cfg.Store,
		sender:        cfg.Sender,
		log:           cfg.Log,
		tokenDecimals: cfg.TokenDecimals,
		sendTimeout:   cfg.SendTimeout,
		jobs:          make(chan job, cfg.Queue),
	}
	for i := 0; i < cfg.Workers; i++ {
		d.wg.Add(1)
		go d.worker()
	}
	return d, nil
}

// Deliver enqueues a fan-out. Never blocks: a full queue drops the push and
// says so, because the caller is a request handler or a chain-event handler
// and the durable record already exists.
func (d *Dispatcher) Deliver(t models.NotificationType, recipients []models.UserID, payload []byte) {
	if d == nil || len(recipients) == 0 {
		return
	}
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.closed {
		d.log.Warn("push dispatcher closed, dropping notification",
			"type", t, "recipients", len(recipients))
		return
	}
	select {
	case d.jobs <- job{t: t, recipients: recipients, payload: payload}:
	default:
		d.log.Warn("push queue full, dropping notification",
			"type", t, "recipients", len(recipients))
	}
}

// Close stops accepting work and waits for the in-flight pushes to finish.
func (d *Dispatcher) Close() {
	if d == nil {
		return
	}
	d.closeOnce.Do(func() {
		d.mu.Lock()
		d.closed = true
		close(d.jobs)
		d.mu.Unlock()
		d.wg.Wait()
	})
}

func (d *Dispatcher) worker() {
	defer d.wg.Done()
	for j := range d.jobs {
		d.run(j)
	}
}

// run resolves the audience and sends.
//
// The context is created HERE rather than inherited from the emitting caller.
// That is the point of the queue: a push outlives the HTTP request that
// triggered it, and inheriting a request context would cancel every push the
// instant the user's connection closed.
func (d *Dispatcher) run(j job) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	msg, ok := d.render(j.t, j.payload)
	if !ok {
		// A type with no push copy is silent by design, not an error — see
		// render. Nothing to do and nothing to alarm about.
		return
	}
	body, err := json.Marshal(msg)
	if err != nil {
		d.log.Error("push: marshal message", "type", j.t, "err", err)
		return
	}

	subs, err := d.store.Push().SubscriptionsToNotify(ctx, j.t, j.recipients)
	if err != nil {
		d.log.Error("push: load subscriptions", "type", j.t, "err", err)
		return
	}

	var sent, gone, failed int
	for _, sub := range subs {
		sendCtx, sendCancel := context.WithTimeout(ctx, d.sendTimeout)
		err := d.sender.Send(sendCtx, webpush.Subscription{
			Endpoint: sub.Endpoint,
			P256dh:   sub.P256dh,
			Auth:     sub.Auth,
		}, body, webpush.Options{TTL: ttlFor(j.t), Urgency: urgencyFor(j.t)})
		sendCancel()

		switch {
		case err == nil:
			sent++
			// Liveness bookkeeping only; a failure here must not abort the
			// remaining sends.
			if err := d.store.Push().MarkSubscriptionSuccess(ctx, sub.ID); err != nil {
				d.log.Warn("push: mark success", "err", err)
			}
		case errors.Is(err, webpush.ErrSubscriptionGone):
			// The browser is permanently unreachable. Delete it now: left in
			// place it would be retried for every future notification, and
			// the failure count would grow without ever telling us anything
			// new.
			gone++
			if _, err := d.store.Push().DeleteSubscriptionByEndpoint(ctx, sub.Endpoint); err != nil {
				d.log.Warn("push: prune gone subscription", "err", err)
			}
		default:
			failed++
			d.log.Warn("push: send failed", "type", j.t, "err", err)
		}
	}

	if sent+gone+failed > 0 {
		d.log.Info("push delivered",
			"type", j.t, "recipients", len(j.recipients),
			"sent", sent, "pruned", gone, "failed", failed)
	}
}

// ttlFor is how long a push service should hold a message for a phone that is
// currently offline. It is a product decision per type, not a constant: a
// prize claim is worth waking someone up to a day later, whereas a league that
// closes enrollment in a few hours is worthless once it has closed.
func ttlFor(t models.NotificationType) time.Duration {
	switch t {
	case models.NotifLeaguePublished:
		return 6 * time.Hour
	case models.NotifStreakAtRisk:
		// Worthless the instant enrollment closes, and the whole window is one
		// hour wide — a push service holding this longer would deliver a
		// deadline that has already passed.
		return streakAtRiskTTL
	case models.NotifMatchWon, models.NotifMatchLost:
		return 12 * time.Hour
	default:
		return 24 * time.Hour
	}
}

// urgencyFor is RFC 8030 §5.3. Only money gets "high" — the level that asks a
// device to wake for it on a metered connection.
func urgencyFor(t models.NotificationType) string {
	switch t {
	case models.NotifLeagueCompleted:
		return "high"
	case models.NotifStreakAtRisk:
		// The only non-money notification that earns "high": it is the one with
		// a hard deadline, and a device that defers it past enrollment closing
		// has not delayed the message, it has destroyed it.
		return "high"
	default:
		return "normal"
	}
}

// streakAtRiskTTL matches the reminder's lead time — see the scheduler's
// streakReminderLead. A named constant so the two read as one decision rather
// than two coincidental hours.
const streakAtRiskTTL = time.Hour

/* --------------------------------- copy ---------------------------------- */

// render turns a stored payload into lock-screen copy.
//
// Returning ok=false means "this type is not worth a push" — the inbox still
// has it. `badges_lost` is the case that matters: a buzz that says only "you
// lost your streak" is a notification nobody would have opted into, and the
// news keeps perfectly well until the user next opens the app.
//
// A payload that fails to unmarshal also lands here as ok=false rather than as
// an error. The inbox row is already written and the frontend narrows the same
// payload defensively; a malformed one must not turn into an alert.
func (d *Dispatcher) render(t models.NotificationType, raw []byte) (Message, bool) {
	switch t {
	case models.NotifLeaguePublished:
		var p notifications.LeaguePublishedPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		// Title is the fixed headline; the body carries the one thing that
		// varies per league, the name.
		return Message{
			Title: "A new league is joinable",
			Body:  p.LeagueName,
			URL:   "/leagues/" + p.LeagueID.String(),
			Tag:   "league_published:" + p.LeagueID.String(),
		}, true

	case models.NotifStreakAtRisk:
		var p notifications.StreakAtRiskPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		// Title is the fixed call to action (owner, 2026-09-03) — the streak
		// count doesn't change what to do (URL is always "/leagues", never a
		// specific fee tier: see below), only how much is at stake, so it
		// moves to the Body rather than disappearing. Same shape as
		// league_published's render case just above: a fixed headline, the
		// one thing that varies carried in the Body.
		//
		// "within the hour" rather than "in an hour": the tick fires anywhere in
		// the final 60 minutes, and after a scheduler restart the first pass
		// might be at T-10. The vaguer phrase is the one that is always true.
		streak := "your streak"
		if p.Streak > 1 {
			streak = fmt.Sprintf("your %d-league streak", p.Streak)
		}
		return Message{
			Title: "Join a league to avoid losing your streak",
			Body:  "Enrollment closes within the hour — sitting out would end " + streak + ".",
			// The whole wave is on the dashboard; deep-linking to one of its fee
			// tiers would pick a price for the player.
			URL: "/leagues",
			Tag: "streak_at_risk:" + p.WaveID.String(),
		}, true

	case models.NotifMatchWon, models.NotifMatchLost:
		var p notifications.MatchResultPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		return matchMessage(t, p, scorePresent(raw)), true

	case models.NotifLeagueCompleted:
		var p notifications.LeagueCompletedPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		return Message{
			Title: p.LeagueName + " has finished",
			Body:  leagueCompletedBody(p, d.tokenDecimals),
			URL:   "/leagues/" + p.LeagueID.String(),
			Tag:   "league_completed:" + p.LeagueID.String(),
		}, true

	case models.NotifReferralSignup:
		var p notifications.ReferralSignupPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		who := p.RefereeUsername
		if who == "" {
			who = "Someone"
		}
		return Message{
			Title: who + " used your referral code",
			Body:  "You earn a share of everything they play.",
			URL:   "/referral",
			Tag:   "referral_signup",
		}, true

	case models.NotifBadgePromotion:
		var p notifications.BadgePromotionPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		return Message{
			Title: "You've been promoted",
			Body:  "You're " + tierLabel(p.Tier) + " now — your XP multiplier just went up.",
			URL:   "/profile",
			Tag:   "badge_promotion",
		}, true

	case models.NotifXPAwarded:
		var p models.XPAwardedPayload
		if json.Unmarshal(raw, &p) != nil {
			return Message{}, false
		}
		return Message{
			Title: "You earned " + strconv.FormatFloat(p.XP, 'f', -1, 64) + " XP",
			Body:  xpAwardedBody(p),
			URL:   "/reward-hub",
			Tag:   "xp_awarded",
		}, true

	default:
		// models.NotifBadgesLost lands here deliberately, as does any type
		// added after this file was written. Silent on the lock screen, present
		// in the inbox.
		return Message{}, false
	}
}

// matchMessage is the one exception to this file's "push copy is not the
// inbox's copy" rule: it renders the SAME sentence as the notification panel,
// describeMatchResult in packages/core/src/notifications.ts. A player reads
// the lock screen and the card for one round minutes apart, so two wordings
// of one result read as two results (CerveFi, 2026-09-18, in
// docs/DECISIONS.md). Two documented exceptions to "same sentence": the
// decimal-tie skew in formatScore's own doc, and a wrong-TYPE payload field
// (a "score" that isn't a JSON number, say) — that fails json.Unmarshal
// before reaching this function at all, so it is silent here and generic in
// the panel, the same "malformed payload degrades to silence" contract every
// other type in this file already has (render's own doc).
//
// The two functions are still two implementations, not one — the service
// worker that shows a push cannot import packages/core (see Message's own
// doc), so there is no way to share the code, only the words. What is shared
// is the test: packages/core/src/notifications.matchCopy.json is one list of
// cases, and matchcopy_conformance_test.go renders every one of them through
// THIS function while notifications.matchCopy.test.ts renders the same list
// through describeNotification, so a wording change on either side that
// isn't mirrored on the other fails that side's own suite. Money's
// OWNER_FEE_BPS mirrors (apps/api/CLAUDE.md) are pinned the same way, for the
// same reason: a value duplicated across languages cannot be pinned by the
// type system, only by a test that recomputes it.
//
// roundLabel, leagueRoute, leagueLabel and scorePresent each mirror a
// fallback describeMatchResult applies when a payload field is missing on
// the wire; matchTag folds the same "was this field present" signal into a
// push-service dedup key, so a missing field cannot format a tag that
// coincidentally collides with an unrelated round's. formatScore is a
// different kind of helper — see its own doc — it mirrors number formatting,
// not field presence. MatchResultPayload's own fields are never actually
// missing in production (the scheduler always populates them at
// scheduler/matchmaker.go:627, in the same call that serializes this exact
// payload), but the fixture exercises every fallback anyway, because a
// payload this function cannot yet foresee is exactly the case a fallback is
// for.
func matchMessage(t models.NotificationType, p notifications.MatchResultPayload, scorePresent bool) Message {
	round := roundLabel(p)
	msg := Message{
		URL: leagueRoute(p) + "#match-history",
		Tag: matchTag(p),
	}
	// Ordered the way describeMatchResult is: bye, then draw, then the
	// scoreline by type. `t` already carries the server's win/loss verdict
	// (matchResultType), so a draw can only be reached under match_lost in
	// practice — the explicit `scorePresent && equal` guard here, ahead of
	// the type switch, is what stops a payload with no score of its own
	// (Score's Go zero value, 0) from reading as a false "draw" against a
	// real opponent score that happens to be 0 too.
	switch {
	case p.AutomaticWin || p.OpponentScore == nil:
		msg.Title = round + " won"
		msg.Body = "You had no opponent this round — the points are yours. " + leagueLabel(p) + "."
	case scorePresent && p.Score == *p.OpponentScore:
		// The draw. Called out rather than reported as a loss, even though it
		// arrives under match_lost — see notifications.matchResultType.
		msg.Title = round + " drawn"
		msg.Body = fmt.Sprintf("You and %s tied on %s. %s.",
			opponentLabel(p), formatScore(p.Score), leagueLabel(p))
	case t == models.NotifMatchWon:
		msg.Title = round + " won"
		if scorePresent {
			msg.Body = fmt.Sprintf("You beat %s, %s to %s. %s.",
				opponentLabel(p), formatScore(p.Score), formatScore(*p.OpponentScore), leagueLabel(p))
		} else {
			msg.Body = fmt.Sprintf("You beat %s. %s.", opponentLabel(p), leagueLabel(p))
		}
	default:
		msg.Title = round + " lost"
		if scorePresent {
			msg.Body = fmt.Sprintf("%s beat you, %s to %s. %s.",
				opponentLabel(p), formatScore(*p.OpponentScore), formatScore(p.Score), leagueLabel(p))
		} else {
			msg.Body = fmt.Sprintf("%s beat you. %s.", opponentLabel(p), leagueLabel(p))
		}
	}
	return msg
}

// scorePresent answers, for Score, the same question roundLabel and
// leagueRoute answer for RoundNumber and LeagueID: was the key on the wire,
// or did it unmarshal to Go's zero value because it was absent? Score can't
// answer that itself — it is a non-pointer float64, so a missing "score" and
// an explicit "score": 0 are indistinguishable once MatchResultPayload has
// been built. Widening the field to a pointer would touch matchResultType
// and scheduler/matchmaker.go, both outside this file; a second, narrow
// unmarshal of the SAME bytes into a pointer answers the question without
// touching either. raw has already unmarshalled once into MatchResultPayload
// by the time this runs (render's caller), so this second pass cannot itself
// fail differently — it can only learn that the key was absent.
func scorePresent(raw []byte) bool {
	var probe struct {
		Score *float64 `json:"score"`
	}
	return json.Unmarshal(raw, &probe) == nil && probe.Score != nil
}

// roundLabel mirrors describeMatchResult's roundLabel: a round number the
// scheduler never legitimately sends (rounds are 1-indexed — see
// apps/api/CLAUDE.md's "the round cadence is per job") means the field was
// absent from the payload, the same signal the panel reads off a missing
// round_number key.
func roundLabel(p notifications.MatchResultPayload) string {
	if p.RoundNumber <= 0 {
		return "Your round"
	}
	return fmt.Sprintf("Round %d", p.RoundNumber)
}

// leagueRoute mirrors leagueRoute in packages/core/src/notifications.ts: a
// zero league id — the JSON key was absent, since a real league_id never
// unmarshals to uuid.Nil — routes to the leagues list rather than to a
// broken per-league link. `#match-history` is appended unconditionally by
// the caller, on both surfaces, even onto this fallback; a round result with
// no league to open is still worth landing on the leagues list for.
func leagueRoute(p notifications.MatchResultPayload) string {
	if p.LeagueID == uuid.Nil {
		return "/leagues"
	}
	return "/leagues/" + p.LeagueID.String()
}

// matchTag identifies a round for the push service's own dedup: a replayed
// resolution of the SAME (league, round) replaces its earlier buzz on the
// lock screen rather than stacking a second one. It reads the same "was this
// field present" signal roundLabel and leagueRoute apply to the title and
// the URL, spelled out as words rather than the raw zero values — a missing
// league_id and a missing round_number each get their own token, so two
// payloads that are missing DIFFERENT information can never format the same
// tag as two that are missing the SAME information, the way a raw
// uuid.Nil/0 pair would have.
func matchTag(p notifications.MatchResultPayload) string {
	league := "leagueless"
	if p.LeagueID != uuid.Nil {
		league = p.LeagueID.String()
	}
	round := "roundless"
	if p.RoundNumber > 0 {
		round = fmt.Sprintf("%d", p.RoundNumber)
	}
	return fmt.Sprintf("match:%s:%s", league, round)
}

func opponentLabel(p notifications.MatchResultPayload) string {
	if p.OpponentUsername == "" {
		return "your opponent"
	}
	return p.OpponentUsername
}

// leagueLabel's fallback is capitalized because every caller places it at the
// START of a sentence, straight after a period — "...to +9.0%. Your league."
// A lowercase fallback there is a punctuation error, not a style choice.
// packages/core/src/notifications.ts's describeMatchResult applies the same
// rule to the same fallback, for the same reason.
func leagueLabel(p notifications.MatchResultPayload) string {
	if p.LeagueName == "" {
		return "Your league"
	}
	return p.LeagueName
}

// formatScore renders a score the way every other surface does: Score is a
// FRACTION of portfolio movement, not points, so 0.083 is +8.3%. Mirrors
// formatPercentChange in packages/core/src/format.ts, down to the sign, which
// a bare number has no room to carry — with two accepted differences from it:
//
//   - Go's `%.1f` and JS's `toFixed` round an EXACT decimal tie differently
//     (round-to-even vs round-away-from-zero — e.g. a score of 0.0825 prints
//     "+8.2%" here and "+8.3%" in the panel), pinned by
//     TestFormatScore_TieBreakDiffersFromJS. Reimplementing toFixed's
//     tie-break in Go to chase this would trade a well-understood, rare
//     divergence for a hand-rolled rounding function that could newly
//     disagree with the panel somewhere else. A real portfolio score is a
//     float64 division result, not a value anyone typed by hand, so landing
//     on an exact decimal tie is a synthetic edge case, not a live one — the
//     same trade this repo already makes for OWNER_FEE_BPS's mirrors: verify
//     independently rather than force one implementation into the other's
//     shape.
//   - -0 normalizes to 0 below, to match JS's (-0).toFixed(1); pinned by
//     TestFormatScore_RendersTheFractionAsAPercent's negative-zero case.
//
// JSON has no NaN or Inf literal, so an unmarshalled Score is always finite —
// the "—" the web fallback prints for a non-finite score is unreachable here.
func formatScore(v float64) string {
	percent := v * 100
	if percent == 0 {
		// Normalize -0 to +0. Go's fmt preserves the IEEE754 sign bit and would
		// print "-0.0%" for a score that nets to exactly negative zero; JS's
		// (-0).toFixed(1) special-cases exact negative zero to "0.0" with no
		// sign. Only the LITERAL zero needs this — a tiny non-zero negative
		// score that rounds to zero at one decimal already prints "-0.0%" on
		// both sides, and that agreement is left alone.
		percent = 0
	}
	sign := ""
	if percent > 0 {
		sign = "+"
	}
	return fmt.Sprintf("%s%.1f%%", sign, percent)
}

func leagueCompletedBody(p notifications.LeagueCompletedPayload, decimals uint8) string {
	placement := ""
	if p.FinalRank > 0 && p.TotalParticipants > 0 {
		placement = fmt.Sprintf("You placed %d of %d. ", p.FinalRank, p.TotalParticipants)
	}
	if amount, ok := parseBig(p.PayoutUSDT); ok && amount.Sign() > 0 {
		return placement + "You won " + formatAtomic(amount, decimals) + " USDC — claim it on the league page."
	}
	return placement + "See the final standings."
}

// formatAtomic renders an atomic amount with at most two decimal places.
//
// *big.Int throughout, never float: atomic amounts are uint256-sized and
// float64 loses precision above 2^53 (the same rule as handlers'
// formatAtomicAsDecimal, which renders FULL precision for the API response —
// this one is display-only truncation for one line of push copy, which is why
// it is a separate function rather than a shared one).
func formatAtomic(amount *big.Int, decimals uint8) string {
	if decimals == 0 {
		return amount.String()
	}
	divisor := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	whole, rem := new(big.Int).QuoRem(amount, divisor, new(big.Int))

	frac := rem.String()
	for len(frac) < int(decimals) {
		frac = "0" + frac
	}
	if len(frac) > 2 {
		frac = frac[:2]
	}
	frac = strings.TrimRight(frac, "0")
	if frac == "" {
		return whole.String()
	}
	return whole.String() + "." + frac
}

// parseBig is the one place an atomic amount string becomes a number. Exposed
// to the package (rather than inlined at its single call site) so the
// formatting tests can build their fixtures through the same parse the
// renderer uses.
func parseBig(atomic string) (*big.Int, bool) {
	return new(big.Int).SetString(atomic, 10)
}

func tierLabel(tier models.BadgeTier) string {
	switch tier {
	case models.BadgeTierRookie:
		return "Rookie"
	case models.BadgeTierExpert:
		return "Expert"
	case models.BadgeTierMaster:
		return "Master"
	case models.BadgeTierPro:
		return "PRO"
	default:
		return string(tier)
	}
}

// maxPushNameRunes bounds a player-chosen name in another player's push. A
// username has no length limit, and a Web Push record holds 3993 bytes.
const maxPushNameRunes = 32

// pushName makes a player-chosen name safe for another player's push. Control
// and bidirectional-format characters become spaces, so the name cannot add a
// line or reorder the copy. formatPushName in packages/core notifications.ts
// applies the same rule.
func pushName(name string) string {
	clean := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) {
			return ' '
		}
		return r
	}, name)
	runes := []rune(strings.Join(strings.Fields(clean), " "))
	if len(runes) > maxPushNameRunes {
		return string(runes[:maxPushNameRunes-1]) + "…"
	}
	return string(runes)
}

// xpAwardedBody names what paid the XP. describeNotification in
// packages/core notifications.ts writes the same copy.
func xpAwardedBody(p models.XPAwardedPayload) string {
	switch {
	case p.Source == models.XPSourceBar && p.Leagues > 0:
		return "You completed " + strconv.Itoa(p.Leagues) + " paid leagues."
	case p.Source == models.XPSourceQuest && p.Quest != "":
		return "Quest complete: " + p.Quest + "."
	case p.Source == models.XPSourceGrant:
		return "League.fun sent you XP."
	case p.Source == models.XPSourceInvite && p.Friend != "":
		return pushName(p.Friend) + " played their first paid league."
	case p.Source == models.XPSourceInvite:
		return "Welcome bonus for joining with an invite."
	}
	return "Open the Reward Hub to see your XP."
}
