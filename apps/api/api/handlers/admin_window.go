package handlers

import (
	"fmt"
	"regexp"
	"strconv"
	"time"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// lastParamRe matches the `last` query param's <N><unit> shape: a positive
// integer (no leading zero, no sign) immediately followed by one of the
// accepted unit suffixes, with nothing else in the string.
var lastParamRe = regexp.MustCompile(`^([1-9][0-9]*)(h|d|w|mo|y)$`)

// resolveReferralWindow resolves the `since` and `last` query params accepted
// by GET /admin/referrals and GET /admin/referrals/summary into one optional
// absolute lower bound. `now` is caller-injected, so the function reads no
// clock and is deterministic.
//
// Contract:
//   - sinceParam, when non-empty, parses as RFC3339 and is returned directly
//     as an inclusive lower bound (created_at >= since).
//   - Both supplied means since wins and lastParam is not inspected. An
//     absolute bound is the more specific intent, so this is not a 400.
//   - lastParam parses as `<N><unit>` where N is a positive integer with no
//     leading zero and no sign, and unit is h (hours), d (days), w (weeks),
//     mo (months) or y (years), resolved against `now`.
//   - `mo` and `y` use calendar arithmetic, not fixed 30-day or 365-day
//     multiples, so "last 3 months" means 3 calendar months.
//   - `m` is rejected with 400 and is an alias for nothing. time.ParseDuration
//     reads a bare `m` as minutes while the frontend presets use it for
//     months, and this endpoint refuses to guess between them. Callers spell
//     months as `mo`.
//   - Neither supplied returns (nil, nil), meaning all-time. Callers rely on
//     nil rather than a zero-value time.Time for the no-window case.
//   - Anything malformed returns an error the caller renders as 400, never a
//     silent fallback to all-time.
func resolveReferralWindow(sinceParam, lastParam string, now time.Time) (*time.Time, error) {
	if sinceParam != "" {
		t, err := time.Parse(time.RFC3339, sinceParam)
		if err != nil {
			return nil, fmt.Errorf("invalid since %q: must be RFC3339 (e.g. 2026-07-01T00:00:00Z): %w", sinceParam, err)
		}
		return &t, nil
	}
	if lastParam == "" {
		return nil, nil
	}

	m := lastParamRe.FindStringSubmatch(lastParam)
	if m == nil {
		return nil, fmt.Errorf(
			"invalid last %q: must be <N><unit> with N a positive integer and unit one of h|d|w|mo|y "+
				"(months are \"mo\", not \"m\" — \"m\" is rejected as ambiguous with minutes)", lastParam)
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		// The regex makes this unreachable; handle it rather than panic.
		return nil, fmt.Errorf("invalid last %q: %w", lastParam, err)
	}

	var since time.Time
	switch m[2] {
	case "h":
		since = now.Add(-time.Duration(n) * time.Hour)
	case "d":
		since = now.AddDate(0, 0, -n)
	case "w":
		since = now.AddDate(0, 0, -7*n)
	case "mo":
		since = now.AddDate(0, -n, 0) // calendar months, not 30d*N
	case "y":
		since = now.AddDate(-n, 0, 0) // calendar years, not 365d*N
	}
	return &since, nil
}

// buildReferralAdminRows maps store.ReferrerStats rows into the JSON-facing
// apimodels.ReferralAdminRow shape.
//
// The tier ladder that produces current_split_bps and referrals_to_next_split
// must be fed r.RefereesCountTotal, the always-all-time count, never
// r.RefereesCount, which windows when the caller supplies since or last. The
// windowed count collapses the split tier: a referrer with 50 all-time referees
// and 1 in the last 7 days would compute a rookie-tier split. RefereesCount in
// the emitted JSON stays the possibly windowed display value; only the ladder
// inputs pin to the total.
//
// FeesAssigned comes straight from the store row. Deriving it here as
// FeesPending+FeesClaimed is wrong once a window applies, so the store owns the
// stock-versus-flow choice.
//
// Empty or nil input returns an empty non-nil slice so the handler serializes
// `[]`, never `null`.
func buildReferralAdminRows(rows []store.ReferrerStats, decimals uint8) []apimodels.ReferralAdminRow {
	out := make([]apimodels.ReferralAdminRow, 0, len(rows))
	for _, r := range rows {
		// Minimal User carrying the only column UserIsPro reads (ClaimedBadge).
		isPro := badges.UserIsPro(models.User{ClaimedBadge: r.ClaimedBadge})
		splitBps := referral.SplitBps(isPro, r.IsInfluencerReferrer, r.RefereesCountTotal)
		toNext := referral.ReferralsToNextSplit(isPro, r.IsInfluencerReferrer, r.RefereesCountTotal)

		genStr := strconv.FormatInt(r.FeesGenerated, 10)
		assignedStr := strconv.FormatInt(r.FeesAssigned, 10)
		pendingStr := strconv.FormatInt(r.FeesPending, 10)
		claimedStr := strconv.FormatInt(r.FeesClaimed, 10)

		out = append(out, apimodels.ReferralAdminRow{
			UserID:               r.PrivyUserID,
			Username:             r.Username,
			ReferralCode:         r.ReferralCode,
			IsInfluencer:         r.IsInfluencerReferrer,
			Note:                 r.Note,
			RefereesCount:        r.RefereesCount,
			FeesGenerated:        genStr,
			FeesGeneratedDecimal: formatAtomicAsDecimal(genStr, decimals),
			FeesAssigned:         assignedStr,
			FeesAssignedDecimal:  formatAtomicAsDecimal(assignedStr, decimals),
			FeesPending:          pendingStr,
			FeesPendingDecimal:   formatAtomicAsDecimal(pendingStr, decimals),
			FeesClaimed:          claimedStr,
			FeesClaimedDecimal:   formatAtomicAsDecimal(claimedStr, decimals),
			CurrentSplitBps:      int(splitBps),
			ReferralsToNextSplit: toNext,
		})
	}
	return out
}
