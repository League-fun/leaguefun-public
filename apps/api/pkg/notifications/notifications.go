// Package notifications owns the typed payloads for the in-app notification
// system and the helpers that decide WHEN to emit one.
//
// Wire shape contract: packages/core mirrors these payloads as a
// discriminated union on `type`. A payload change here is a change there.
package notifications

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// ─── Typed payloads ─────────────────────────────────────────────────────────

// LeagueCompletedPayload is the body of a `league_completed` notification.
// FinalRank / TotalParticipants come from the league's leaderboard at
// distribution time; PayoutUSDT is the authoritative on-chain amount in
// atomic units (e.g. 6-decimal USDT) — frontend formats for display, matching
// how league_rewards' atomic field is rendered elsewhere. LpEarned is the
// per-league XP (lp_earned column on league_leaderboards).
type LeagueCompletedPayload struct {
	LeagueID          models.LeagueID `json:"league_id"`
	LeagueName        string          `json:"league_name"`
	FinalRank         int             `json:"final_rank"`
	TotalParticipants int             `json:"total_participants"`
	PayoutUSDT        string          `json:"payout_usdt"` // atomic units decimal string; "0" for non-winners
	LpEarned          float64         `json:"lp_earned"`
}

// ReferralSignupPayload — sent to the REFERRER when someone signs up using
// their code. AmountEarnedUSDT is the cumulative amount the referrer has
// earned from this referee so far; "0" at signup (no plays yet). The field
// is kept for forward-compatibility with frontend rendering.
type ReferralSignupPayload struct {
	RefereeUserID    models.UserID `json:"referee_user_id"`
	RefereeUsername  string        `json:"referee_username"`
	AmountEarnedUSDT string        `json:"amount_earned_usdt"`
}

// BadgePromotionPayload — one notification per newly-unlocked tier.
type BadgePromotionPayload struct {
	Tier models.BadgeTier `json:"tier"`
}

// BadgesLostPayload — empty by design (streak loss → ALL badges lost; no
// per-tier breakdown). The empty struct still encodes as `{}` so the client's
// discriminated union can rely on a payload object being present.
type BadgesLostPayload struct{}

// LeaguePublishedPayload — the only BROADCAST notification: one row per user
// the moment a league is confirmed on-chain and open to join.
//
// EntryFee is in payment-token MINOR units (the 2-decimal cents scale
// models.League.EntryFee uses), NOT the atomic units the payout fields carry.
// The two scales genuinely differ across the schema; carrying the field under
// the same name it has on the league row is what stops a reader assuming
// otherwise.
type LeaguePublishedPayload struct {
	LeagueID      models.LeagueID `json:"league_id"`
	LeagueName    string          `json:"league_name"`
	EntryFee      uint            `json:"entry_fee"`
	EnrollmentEnd time.Time       `json:"enrollment_end"`
}

// MatchResultPayload is the body of BOTH `match_won` and `match_lost` — the
// type is the discriminator, so the payload does not repeat it.
//
// A bye (the odd-participant automatic win, matchmaker.go) is a `match_won`
// with AutomaticWin true, no opponent and no opponent score. It is
// deliberately still a notification: from the player's side a round happened
// and their standing moved, and silence would read as the scheduler having
// missed them.
//
// A draw is reported as `match_lost` — see matchResultType. Both players score
// 0.5, neither "won", and the alternative is a third type whose only content
// would be "nothing happened".
//
// LeagueID, LeagueName, RoundNumber and Score are never actually missing:
// emitMatchResults (scheduler/matchmaker.go) fills every one of them at the
// same call that serializes this payload, so this is the one wire shape in
// the package where "unmarshals fine but a field was omitted" cannot
// currently happen in production. pkg/push's matchMessage still guards for it
// — see that function's doc — because the guard is cheap and because
// packages/core's `Notification.payload: unknown` renders this same shape
// back out of the DB for the life of the row, long after any one server
// version's guarantee about what it always sent.
type MatchResultPayload struct {
	LeagueID    models.LeagueID `json:"league_id"`
	LeagueName  string          `json:"league_name"`
	RoundNumber int             `json:"round_number"`
	// OpponentUsername is "" for a bye.
	OpponentUsername string  `json:"opponent_username"`
	Score            float64 `json:"score"`
	// OpponentScore is nil for a bye.
	OpponentScore *float64 `json:"opponent_score"`
	AutomaticWin  bool     `json:"automatic_win"`
}

// StreakAtRiskPayload — the last-chance reminder, sent about a WAVE rather
// than a league.
//
// Wave-scoped because the streak is: badges.WalkStreak walks waves, and a wave
// mints several leagues (one per fee tier). One notification per league would
// be five buzzes about a single decision.
//
// Streak is what the player stands to lose — the value badges.WalkStreak
// returns right now, before the deadline turns this wave from "open, skipped"
// into "closed, not joined" and resets it to zero.
type StreakAtRiskPayload struct {
	WaveID uuid.UUID `json:"wave_id"`
	Streak int       `json:"streak"`
	// EnrollmentEnd is MAX(enrollment_end) across the wave's known leagues: the
	// last instant a player can join, before WaveCloseGrace delays streak loss.
	// It is also the leagues' start_time: a DB CHECK pins enrollment_end =
	// start_time, so "an hour before start" is "an hour left to join".
	EnrollmentEnd time.Time `json:"enrollment_end"`
}

// ─── Push fan-out ───────────────────────────────────────────────────────────

// Pusher is the out-of-app delivery channel — pkg/push.Dispatcher in
// production, a fake in tests, and nil wherever push is not configured.
//
// The interface lives HERE, and carries the payload as raw JSON, so that
// pkg/notifications never imports pkg/push: this package owns what happened,
// pkg/push owns how we interrupt someone about it (including the wording,
// which is not the inbox's wording — a lock screen gets one line and no
// surrounding context). Match results are the one exception: see
// MatchResultPayload's doc above and matchMessage's doc in pkg/push.
//
// Deliver must NOT block. Emitting a notification is on a request path or a
// chain-event handler; neither can afford an HTTP round-trip per device, and
// a push that fails is a push that is missed, not a write that is lost — the
// inbox row is already committed by the time Deliver is called.
type Pusher interface {
	Deliver(t models.NotificationType, recipients []models.UserID, payload []byte)
}

// deliver is the nil-safe call. Push being unconfigured (no VAPID keys — the
// default in dev and in every test) must be an absence, not a branch at each
// of the seven emit sites.
func deliver(p Pusher, t models.NotificationType, recipients []models.UserID, payload []byte) {
	if p == nil || len(recipients) == 0 {
		return
	}
	p.Deliver(t, recipients, payload)
}

// Deliver pushes a notification whose row a caller already committed, such as
// the one the paid-league bar writes in its award transaction.
func Deliver(p Pusher, n models.Notification) {
	deliver(p, n.Type, []models.UserID{n.UserID}, []byte(n.Payload))
}

// DeliverTo pushes one committed notification that many users got with the
// same payload, such as an operator's XP grant to every player.
func DeliverTo(p Pusher, t models.NotificationType, recipients []models.UserID, payload []byte) {
	deliver(p, t, recipients, payload)
}

// ─── Emit primitives ────────────────────────────────────────────────────────

// emit persists one notification and hands it to the push channel. JSON-
// marshals the typed payload; any marshal error (impossible for the
// well-typed structs above, but checked defensively) propagates as a
// transport error.
//
// Order matters: the row is committed BEFORE the push is queued. The inbox is
// the durable record and the push is a best-effort interruption, so a push
// that never goes out costs a user a buzz; a row that never lands costs them
// the notification entirely.
func emit(ctx context.Context, s store.Store, p Pusher, userID models.UserID, t models.NotificationType, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("notifications: marshal %s payload: %w", t, err)
	}
	if _, err := s.Notification().Create(ctx, models.Notification{
		UserID:  userID,
		Type:    t,
		Payload: string(b),
	}); err != nil {
		return err
	}
	deliver(p, t, []models.UserID{userID}, b)
	return nil
}

// EmitLeagueCompleted is called from handlePrizeDistributed's per-participant
// loop (scheduler/sync.go). One notification per participant — winners get a
// non-zero payout; non-winners get "0" payout but still a notification so they
// see the league in their feed.
func EmitLeagueCompleted(ctx context.Context, s store.Store, p Pusher, userID models.UserID, payload LeagueCompletedPayload) error {
	return emit(ctx, s, p, userID, models.NotifLeagueCompleted, payload)
}

// EmitReferralSignup is called from HandleRegister after the referrer link
// has been established (i.e. UserRepo.Create succeeded with a non-nil
// referrerID). Sent to the REFERRER, not the new signup.
func EmitReferralSignup(ctx context.Context, s store.Store, p Pusher, referrerID models.UserID, payload ReferralSignupPayload) error {
	return emit(ctx, s, p, referrerID, models.NotifReferralSignup, payload)
}

// EmitLeaguePublished announces a newly-confirmed league to the whole fleet.
// Called from confirmPendingLeague (scheduler/leaguecreated.go) — the moment
// the on-chain LeagueCreated event has been reconciled with our pending row,
// which is exactly when the league becomes joinable.
//
// TWO audiences are deliberately excluded:
//
//   - PRIVATE leagues (entry_code set) are not announced at all. The code IS
//     the invitation; broadcasting the league to everyone would defeat it.
//     The caller enforces this — see confirmPendingLeague.
//   - the CREATOR of a custom league, who is already in it. "A new league you
//     can join" is false for the one person who just made it.
//
// Returns the number of recipients so the caller can log the fan-out.
func EmitLeaguePublished(ctx context.Context, s store.Store, p Pusher, league models.League) (int, error) {
	payload := LeaguePublishedPayload{
		LeagueID:      league.ID,
		LeagueName:    league.Name,
		EntryFee:      league.EntryFee,
		EnrollmentEnd: league.EnrollmentEnd,
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return 0, fmt.Errorf("notifications: marshal league_published payload: %w", err)
	}

	var exclude []models.UserID
	if league.CreatorUserID != nil {
		exclude = append(exclude, *league.CreatorUserID)
	}

	recipients, err := s.Notification().CreateBroadcast(ctx, models.NotifLeaguePublished, string(b), exclude)
	if err != nil {
		return 0, err
	}
	deliver(p, models.NotifLeaguePublished, recipients, b)
	return len(recipients), nil
}

// EmitStreakAtRisk warns one player that skipping the closing wave costs them
// their streak. Called from the streak-reminder tick (scheduler/streakreminder.go).
//
// AT MOST ONCE per (user, wave), enforced by the database rather than by the
// caller: the tick re-evaluates the same condition every few minutes for the
// whole final hour, so "have we already told them?" has to be answered
// somewhere that concurrent ticks and restarts cannot disagree about. The push
// is gated on the same answer, so a repeat tick sends nothing at all.
//
// Returns whether this call was the one that created the row.
func EmitStreakAtRisk(ctx context.Context, s store.Store, p Pusher, userID models.UserID, payload StreakAtRiskPayload) (bool, error) {
	b, err := json.Marshal(payload)
	if err != nil {
		return false, fmt.Errorf("notifications: marshal streak_at_risk payload: %w", err)
	}
	created, err := s.Notification().CreateOnce(ctx, models.Notification{
		UserID:  userID,
		Type:    models.NotifStreakAtRisk,
		Payload: string(b),
	})
	if err != nil || !created {
		return false, err
	}
	deliver(p, models.NotifStreakAtRisk, []models.UserID{userID}, b)
	return true, nil
}

// EmitMatchResult sends one player the outcome of one round. Called from
// resolveRound (scheduler/matchmaker.go) once the round's scores are written.
//
// The type is derived from the payload rather than chosen by the caller, so
// "which of these two notifications is this?" has exactly one answer in the
// codebase — see matchResultType.
func EmitMatchResult(ctx context.Context, s store.Store, p Pusher, userID models.UserID, payload MatchResultPayload) error {
	return emit(ctx, s, p, userID, matchResultType(payload), payload)
}

// matchResultType maps a resolved round to `match_won` or `match_lost`.
//
// It mirrors matchmaker.matchPoints exactly — a win is a STRICTLY higher score
// — with one addition it cannot express: a bye is a win. Any drift between the
// two would tell a player they lost a round the standings credit them with
// winning, so notifications_test.go asserts the mapping directly.
func matchResultType(p MatchResultPayload) models.NotificationType {
	if p.AutomaticWin || p.OpponentScore == nil {
		return models.NotifMatchWon
	}
	if p.Score > *p.OpponentScore {
		return models.NotifMatchWon
	}
	// A draw lands here on purpose: matchPoints awards 0.5 to each side, so
	// neither player won, and "you didn't win this round" is the honest thing
	// to say with the two types that exist.
	return models.NotifMatchLost
}

// ─── Badge-transition detection ─────────────────────────────────────────────

// MaybeEmitBadgeTransitions diffs EarnedTiers(user.last_notified_streak)
// against EarnedTiers(currentStreak) and emits:
//
//   - one `badge_promotion` per tier that became earned since last emission
//   - one `badges_lost` (no payload) IFF any tier that was earned is no longer
//     earned (streak loss is all-or-nothing — losing one tier means losing
//     the streak means losing every tier)
//
// On a demotion it ALSO clears the user's claimed badge: the lost
// streak must reset claimed_badge/claimed_at, otherwise the /streak response
// keeps reporting the stale tier and its LP multiplier keeps applying. EXCEPT
// when the held badge is exempt (user.ProViaDev or user.ProViaPurchase, e.g. a
// badge someone paid real money for via scheduler/probought.go) — that badge
// is never cleared by a streak loss; migration 027 is where the exemption
// columns live. The badges_lost notification for a genuine earned-tier loss
// still fires either way, since it reports on the streak ladder, not on the
// claimed badge.
//
// Then writes back users.last_notified_streak = currentStreak so the next call
// diffs from the fresh baseline. Idempotent: a follow-up call with no further
// streak change emits nothing and writes nothing.
//
// Call sites:
//   - scheduler/sync.go handlePlayerApplied — covers promotions when a join is
//     confirmed (the only path that can extend a streak).
//   - badges.ComputeStreak — covers demotions lazily on the next streak read
//     by the user (avoids a new "wave-close" scheduler tick). Trade-off: the
//     `badges_lost` notification lands when the user next opens their profile
//     rather than the moment the wave closes.
//
// The function is safe to call from either site concurrently; the worst case
// is a duplicate `badges_lost` race, which is acceptable.
func MaybeEmitBadgeTransitions(ctx context.Context, s store.Store, p Pusher, userID models.UserID, now time.Time) error {
	user, err := s.User().GetByPrivyID(ctx, userID)
	if err != nil {
		return err
	}

	currentStreak, err := badges.ComputeStreak(ctx, s, userID, now)
	if err != nil {
		return err
	}

	// Exempt claimed badges (migration 027): a badge granted via the dev
	// shortcut (ProViaDev) or a genuine purchase (ProViaPurchase) is never
	// reset by a streak loss — only a badge actually
	// EARNED via the wave streak is. claimedBelowThreshold below exists purely
	// to catch an underwater EARNED badge, so it must never fire for an exempt
	// one; without this guard a bought pro would be flagged "demoted" the very
	// first time its streak dipped, even though ClearClaimedBadge must not
	// touch it.
	exempt := user.ProViaDev || user.ProViaPurchase

	if currentStreak == user.LastNotifiedStreak {
		// An earned badge below its threshold at an unchanged baseline is one a
		// stale claim restored after the demotion ran; nothing else would clear it.
		if !exempt && user.ClaimedBadge != nil && badges.ThresholdFor(*user.ClaimedBadge) > currentStreak {
			_, err := s.User().ClearClaimedBadge(ctx, userID)
			return err
		}
		return nil // fast path — no change, no work.
	}

	// Underwater-badge guard. A claimed badge whose threshold now exceeds the live
	// streak is "underwater" — the user holds a tier their current streak no longer
	// earns. This is the bought/dev-pro case: awardPro (and the dev becomePro path)
	// sets claimed_badge=pro without advancing last_notified_streak, so the pre-
	// grant baseline never crossed pro's boundary and the EarnedTiers diff below
	// loses no tier on its own. Only relevant for a NON-exempt (genuinely earned)
	// badge — an exempt one is permanently held regardless of streak. We act on it
	// ONLY when the streak actually DROPPED (currentStreak < last_notified_streak):
	// the equal-streak fast-path above already returned for an unchanged streak,
	// and a user who earns a tier at a low streak and then maintains or GROWS it
	// must keep the badge — they lose it only at the moment their streak falls
	// below the badge's threshold.
	claimedBelowThreshold := !exempt && user.ClaimedBadge != nil &&
		badges.ThresholdFor(*user.ClaimedBadge) > currentStreak
	streakDropped := currentStreak < user.LastNotifiedStreak

	oldTiers := badges.EarnedTiers(user.LastNotifiedStreak)
	newTiers := badges.EarnedTiers(currentStreak)

	oldSet := make(map[models.BadgeTier]bool, len(oldTiers))
	for _, t := range oldTiers {
		oldSet[t] = true
	}
	newSet := make(map[models.BadgeTier]bool, len(newTiers))
	for _, t := range newTiers {
		newSet[t] = true
	}

	// Demotion check first: if any previously-earned tier is gone, the issue's
	// "all badges lost" semantics fire exactly once. Also fire when a dropped
	// streak leaves the held claimed badge underwater (bought-pro stale-baseline
	// case, where the EarnedTiers diff alone loses no tier).
	demoted := false
	for t := range oldSet {
		if !newSet[t] {
			demoted = true
			break
		}
	}
	if streakDropped && claimedBelowThreshold {
		demoted = true
	}
	if demoted {
		// A lost streak must also reset the user's CLAIMED badge, not just emit
		// a notification. Without this, a user who claimed (e.g.)
		// pro keeps claimed_badge=pro after their streak resets to 0 — the
		// /streak response then reports badge=pro with streak=0, and (worse) the
		// stale badge keeps applying its LP multiplier on future leagues
		// (scheduler/leaderboard.go). The "badges_lost" payload is empty by
		// design because streak loss is all-or-nothing, so the matching reset is
		// to clear the claimed badge entirely; the user re-claims whatever tier
		// they still qualify for via POST /users/self/badge/claim.
		//
		// EXCEPT for an exempt badge (dev-granted or bought, migration 027):
		// that claimed badge is never reset by a streak loss, so the WRITE is
		// skipped. The notification still fires — it reports the earned-tier
		// ladder dropping, which is real regardless of whether the user's paid
		// PRO status is retained.
		if !exempt {
			if _, err := s.User().ClearClaimedBadge(ctx, userID); err != nil {
				return err
			}
		}
		if err := emit(ctx, s, p, userID, models.NotifBadgesLost, BadgesLostPayload{}); err != nil {
			return err
		}
	}

	// Promotions in tier order so the feed shows rookie → expert → master → pro.
	for _, t := range newTiers {
		if !oldSet[t] {
			if err := emit(ctx, s, p, userID, models.NotifBadgePromotion, BadgePromotionPayload{Tier: t}); err != nil {
				return err
			}
		}
	}

	return s.User().SetLastNotifiedStreak(ctx, userID, currentStreak)
}
