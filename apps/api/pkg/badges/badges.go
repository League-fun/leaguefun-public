// Package badges centralizes static facts about the user-badge ladder:
// tier↔multiplier and tier↔threshold mappings, ranking for the no-downgrade
// rule, the EarnedTiers helper for the streak endpoint, UserIsPro, and the
// pure WalkStreak walker.
//
// SQL fetching lives in streak.go. This file imports nothing beyond
// stdlib + uuid + pkg/models so it stays trivially testable.
package badges

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Per-tier LP→XP multipliers. Hardcoded — no admin override path.
const (
	MultiplierRookie = 1.2
	MultiplierExpert = 1.4
	MultiplierMaster = 1.6
	MultiplierPro    = 2.0
)

// Per-tier wave-streak thresholds.
const (
	ThresholdRookie = 2
	ThresholdExpert = 4
	ThresholdMaster = 8
	ThresholdPro    = 16
)

// LeagueMultiplier is the badge multiplier a finisher's LP converts to XP at.
// A badge claimed at or after the league's end does not count, and a free
// league pays at x1.0 (docs/DECISIONS.md, 2026-11-20). since comes from
// MultiplierSince. The scheduler pays with it, and the live leaderboard
// previews with it, so the two cannot disagree.
func LeagueMultiplier(league models.League, tier *models.BadgeTier, since *time.Time) float64 {
	if league.EntryFee == 0 || since == nil || !since.Before(league.EndTime) {
		return 1.0
	}
	return MultiplierFor(tier)
}

// MultiplierSince is the time LeagueMultiplier gates on: users.badge_since
// when a PRO grant kept an earlier badge's time, else claimed_at.
func MultiplierSince(badgeSince, claimedAt *time.Time) *time.Time {
	if badgeSince != nil {
		return badgeSince
	}
	return claimedAt
}

// MultiplierFor returns the LP→XP multiplier for tier, or 1.0 when tier is nil
// (no claimed badge → no multiplier). Panics on unknown enum values; callers
// MUST validate the tier string before constructing a *BadgeTier.
func MultiplierFor(tier *models.BadgeTier) float64 {
	if tier == nil {
		return 1.0
	}
	switch *tier {
	case models.BadgeTierRookie:
		return MultiplierRookie
	case models.BadgeTierExpert:
		return MultiplierExpert
	case models.BadgeTierMaster:
		return MultiplierMaster
	case models.BadgeTierPro:
		return MultiplierPro
	default:
		panic(fmt.Sprintf("MultiplierFor: unknown tier %q (programmer error)", *tier))
	}
}

// ThresholdFor returns the wave-streak threshold for tier.
// Panics on unknown enum values.
func ThresholdFor(tier models.BadgeTier) int {
	switch tier {
	case models.BadgeTierRookie:
		return ThresholdRookie
	case models.BadgeTierExpert:
		return ThresholdExpert
	case models.BadgeTierMaster:
		return ThresholdMaster
	case models.BadgeTierPro:
		return ThresholdPro
	default:
		panic(fmt.Sprintf("ThresholdFor: unknown tier %q (programmer error)", tier))
	}
}

// RankOf returns 1/2/3/4 for rookie/expert/master/pro so the no-downgrade
// rule reduces to RankOf(target) >= RankOf(current). Panics on unknown.
func RankOf(tier models.BadgeTier) int {
	switch tier {
	case models.BadgeTierRookie:
		return 1
	case models.BadgeTierExpert:
		return 2
	case models.BadgeTierMaster:
		return 3
	case models.BadgeTierPro:
		return 4
	default:
		panic(fmt.Sprintf("RankOf: unknown tier %q (programmer error)", tier))
	}
}

// EarnedTiers returns the ascending tier list whose threshold ≤ streak.
// Returns an empty (non-nil) slice for streak < 2 so JSON encodes as [], not null.
func EarnedTiers(streak int) []models.BadgeTier {
	out := make([]models.BadgeTier, 0, 4)
	if streak >= ThresholdRookie {
		out = append(out, models.BadgeTierRookie)
	}
	if streak >= ThresholdExpert {
		out = append(out, models.BadgeTierExpert)
	}
	if streak >= ThresholdMaster {
		out = append(out, models.BadgeTierMaster)
	}
	if streak >= ThresholdPro {
		out = append(out, models.BadgeTierPro)
	}
	return out
}

// ClaimSource distinguishes the streak-earned claim path from the paid-pro
// path. ClaimSourcePurchased skips the streak threshold check.
type ClaimSource string

const (
	ClaimSourceEarned    ClaimSource = "earned"
	ClaimSourcePurchased ClaimSource = "purchased"
)

// UserIsPro reports whether a user has a currently-claimed pro badge.
func UserIsPro(user models.User) bool {
	return user.ClaimedBadge != nil && *user.ClaimedBadge == models.BadgeTierPro
}

// UserReferralActive is the single centralized predicate for "this user's
// referral code currently FUNCTIONS". A non-influencer's code is
// active only while they currently hold pro; if they lose pro the code FREEZES
// (it stays bound — ClearClaimedBadge never clears referral_code — and
// reactivates when pro returns). Influencer codes always function regardless of
// pro.
//
// Pro is gated on claimed_badge == pro via UserIsPro. Paid-pro already sets
// claimed_badge == pro and loses it with the streak, so there is no separate
// paid-pro handling here.
//
// This predicate gates the SIGNUP path (api/handlers/auth.go): a registration
// using a frozen code is rejected so the link is never bound to an inactive
// referrer. It does NOT touch the SplitBps attribution path (scheduler/sync.go)
// — attribution freezing is handled independently by SplitBps returning 0 for
// non-pro non-influencers, and that logic stays as-is.
func UserReferralActive(user models.User) bool {
	return user.IsInfluencerReferrer || UserIsPro(user)
}

// WaveCloseGrace is how long a wave stays "open" for the walk after its last
// known league stops enrolling. The wave list holds only leagues that already
// exist, and a slot's league appears after the scheduler tick and the
// on-chain confirmation. Until then the previous slot's end looks like the end
// of the wave, and a player who has not joined yet loses the streak and the
// badge for the length of that gap.
const WaveCloseGrace = 2 * time.Hour

// Wave is the minimal projection WalkStreak operates on. ID is the wave_id;
// EnrollmentEnd discriminates "open wave" (skip) from "closed wave" (terminate
// walk if the user hadn't joined).
type Wave struct {
	ID            uuid.UUID
	EnrollmentEnd time.Time
}

// WalkStreak walks the wave list and returns the streak.
//
// Inputs:
//   - joined: set of wave_ids the user has CONFIRMED-joined (only league_participants,
//     NOT pending). Membership lookup; values are unused.
//   - wavesDescByEnrollmentStart: every wave whose enrollment_start ≤ now,
//     sorted DESC by max(enrollment_start). Caller is responsible for the sort.
//   - now: time.Now(); accepted as a parameter for testability.
//
// Walk semantics (D-05):
//   - joined wave → streak++, continue
//   - open-but-not-joined wave (EnrollmentEnd + WaveCloseGrace > now) → skip; continue
//   - closed-but-not-joined wave → terminate the walk; return streak
func WalkStreak(joined map[uuid.UUID]bool, wavesDescByEnrollmentStart []Wave, now time.Time) int {
	streak := 0
	for _, w := range wavesDescByEnrollmentStart {
		if joined[w.ID] {
			streak++
			continue
		}
		if w.EnrollmentEnd.Add(WaveCloseGrace).After(now) {
			continue
		}
		break
	}
	return streak
}
