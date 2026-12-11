package walletresolve

import "time"

// BackoffBase / BackoffCap implement the backoff: the next attempt is due at
// last_attempt_at + min(15m * 2^(attempts-1), 24h). NO path ever gives up
// permanently — there is no terminal bucket and no give-up flag, because
// no_embedded_wallet IS the provisioning-delay state and can become resolvable at
// any moment (a user may also link a wallet months later). The 24h cap makes a
// genuinely walletless user cost one Privy call per day.
//
// These two constants are the SINGLE source of truth for the formula. The
// scheduler passes them into store.ListUnresolvedDue so the SQL predicate and this
// Go arithmetic cannot drift apart.
const (
	BackoffBase = 15 * time.Minute
	BackoffCap  = 24 * time.Hour
)

// StuckAttempts is the attempt count at which the sweep warns and the admin page
// counts a user as stuck. The cap applies from the 8th attempt, about 32 hours
// in. So the 30th attempt is about 22 days past the cap (issue #362).
const StuckAttempts = 30

// NextAttemptDue returns the time at which the next resolution attempt becomes
// due: last_attempt_at + min(BackoffBase * 2^(attempts-1), BackoffCap).
// attempts <= 0 means "never attempted" — due immediately, i.e. lastAttemptAt
// itself. The exponent is guarded against integer overflow: once the shifted
// duration would exceed BackoffCap (or the shift amount itself is unreasonably
// large), the cap is used directly rather than computing a garbage duration.
func NextAttemptDue(lastAttemptAt time.Time, attempts int) time.Time {
	if attempts <= 0 {
		return lastAttemptAt
	}
	shift := attempts - 1
	var d time.Duration
	if shift >= 63 {
		d = BackoffCap
	} else {
		d = BackoffBase << shift
		if d <= 0 || d > BackoffCap {
			d = BackoffCap
		}
	}
	return lastAttemptAt.Add(d)
}

// IsDue reports whether a resolution attempt is due now, given the user's
// current attempt count and last-attempt timestamp. A nil lastAttemptAt means
// never attempted — always due.
func IsDue(attempts int, lastAttemptAt *time.Time, now time.Time) bool {
	if lastAttemptAt == nil {
		return true
	}
	return !now.Before(NextAttemptDue(*lastAttemptAt, attempts))
}
