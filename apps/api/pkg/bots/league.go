package bots

import (
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Refusal codes: why a league cannot take a bot join. The admin API returns
// them as its error, and apps/admin names each one.
const (
	RefusalNotXPOnly        = "not_xp_only"
	RefusalNotLive          = "not_live"
	RefusalHidden           = "hidden"
	RefusalCancelled        = "cancelled"
	RefusalDiscordGated     = "discord_gated"
	RefusalEnrollmentClosed = "enrollment_closed"
	RefusalTooFewCoins      = "too_few_coins"
	// RefusalEnrollmentClosing refuses new bots, not due joins: too little of
	// the window is left for the join tick to write a join.
	RefusalEnrollmentClosing = "enrollment_closing"
)

// MinJoinWindow is the least enrollment time a new bot needs. The join tick
// runs each minute, so a shorter window can close before the join is written.
const MinJoinWindow = 2 * time.Minute

// IsXPOnly reports whether a league pays XP only: free, public, with no
// sponsor and an empty prize pool. It is the rule of isXpOnlyLeague in
// packages/core/src/leagues.ts. Bots go only into these leagues, so no bot
// ever stands between a real player and money.
func IsXPOnly(league models.League) bool {
	return league.EntryFee == 0 &&
		league.EntryCode == nil &&
		league.SponsorAmountUSDT == 0 &&
		league.SponsorRequestedUSDT == 0 &&
		(league.PrizePool == "" || league.PrizePool == "0")
}

// LeagueRefusal returns why a league cannot take a bot join at now, or "" when
// it can. A league whose enrollment has not opened yet can take a planned
// join: the bot waits for the window.
func LeagueRefusal(league models.League, now time.Time) string {
	switch {
	case !IsXPOnly(league):
		return RefusalNotXPOnly
	case league.ContractLeagueID == nil && len(league.NativeLeagueReference) == 0:
		return RefusalNotLive
	case league.Hidden:
		return RefusalHidden
	case league.CancelledAt != nil:
		return RefusalCancelled
	case league.DiscordGuildID != nil:
		// A real player needs the Discord role. A bot cannot hold one, and a
		// bot in a gated league is a player nobody could have been.
		return RefusalDiscordGated
	case !now.Before(league.EnrollmentEnd):
		return RefusalEnrollmentClosed
	case len(uniqueCoins(league.SupportedCoins)) < TeamSize:
		// No bot can pick a team. The tick drops the entries, so they do not
		// hold the batch that other leagues' joins wait in.
		return RefusalTooFewCoins
	}
	return ""
}

// AddRefusal returns why the operator cannot add bots to a league at now, or
// "" when they can.
func AddRefusal(league models.League, now time.Time) string {
	if refusal := LeagueRefusal(league, now); refusal != "" {
		return refusal
	}
	start := now
	if league.EnrollmentStart.After(start) {
		start = league.EnrollmentStart
	}
	if league.EnrollmentEnd.Sub(start) < MinJoinWindow {
		return RefusalEnrollmentClosing
	}
	return ""
}
