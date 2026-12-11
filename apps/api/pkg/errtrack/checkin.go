package errtrack

import (
	"sync"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

// MonitorRun wraps one execution of a periodic job in a Sentry cron check-in.
//
// # Why this exists
//
// It covers the one failure mode this package's error reporting structurally
// cannot see: the scheduler does not crash, it simply STOPS ticking. A dropped
// ticker, a goroutine wedged on a database call that never returns, a container
// that was never restarted after a deploy — in every one of those no error is
// raised, so no event is sent, and Sentry stays green while prize distribution
// quietly stops happening. Errors report things that HAPPENED; a cron monitor
// reports something that DIDN'T.
//
// # How it reports
//
//	in_progress   before the work starts — this is the signal whose ABSENCE
//	              trips the monitor's missed-check-in alert.
//	ok            work returned normally, with the wall-clock duration.
//	error         work panicked. The panic is re-raised afterwards, unchanged.
//
// # Throttle
//
// A successful run sends its pair at most once per checkInWindow per slug. A
// failed run always sends an error check-in, and the next run after a failure
// sends a pair at once. See checkInWindow for the reason.
//
// # Dormancy
//
// A no-op when tracking is dormant: work() is called directly, with no check-in,
// no allocation and no wrapper frame. Same contract as NewSlogHandler, and it is
// what keeps local dev and CI — which have no DSN — running the scheduler
// exactly as they did before this file existed.
//
// # The re-panic
//
// A panicking job must still crash the process the way it always did. This
// function reports the failed check-in and then re-panics with the original
// value, so compose's `restart: unless-stopped` semantics are untouched. It must
// never be the thing that converts a crash into a silent swallow — the same rule
// RecoverRepanic follows, for the same reason.
//
// The slug must match a monitor provisioned in Sentry (see
// deploy/sentry/provision.sh, which creates one per scheduler job). A check-in
// for an unknown slug is accepted and creates the monitor implicitly, which is
// forgiving but means a TYPO shows up as a brand-new always-green monitor rather
// than as an error — so the slugs are derived from the job name at the single
// call site in scheduler/main.go rather than written out twice.
func MonitorRun(slug string, work func()) {
	_ = MonitorRunErr(slug, func() error {
		work()
		return nil
	})
}

// MonitorRunErr is MonitorRun for a job that reports failure by RETURNING an
// error rather than by panicking, and it is the real implementation of both.
//
// The distinction matters because a job that returns an error has not crashed —
// the process survives, the next tick will run — but the run still failed, and a
// monitor that recorded it as "ok" would be worse than no monitor at all. It
// returns work's error unchanged so the caller's own handling (logging, skipping
// a heartbeat) is untouched.
func MonitorRunErr(slug string, work func() error) error {
	if !Enabled() {
		return work()
	}

	var id *sentry.EventID
	opened := claimCheckIn(slug)
	if opened {
		id = sentry.CaptureCheckIn(&sentry.CheckIn{
			MonitorSlug: slug,
			Status:      sentry.CheckInStatusInProgress,
		}, nil)
	}

	start := time.Now()
	done := false

	defer func() {
		if done {
			return
		}
		// Only reached when work() panicked: report the failure, flush briefly
		// so it has a real chance to leave before the process dies, then let
		// the panic continue unwinding.
		reportFailure(slug, opened, id, time.Since(start))
		Flush(2 * time.Second)
	}()

	err := work()
	done = true

	if err != nil {
		reportFailure(slug, opened, id, time.Since(start))
		return err
	}
	recordCheckInResult(slug, false)
	if opened {
		finishCheckIn(id, slug, sentry.CheckInStatusOK, time.Since(start))
	}
	return nil
}

// checkInWindow is the shortest gap between two successful check-in pairs of
// one slug. Sentry accepts 6 check-ins a minute per monitor environment and
// drops the rest as rate-limited (docs/DECISIONS.md, 2026-11-16, cron monitors, #1). The Solana
// loops run every 10 s, so one pair per run sends 12 a minute. The monitors
// in deploy/sentry/provision.sh have a 1-minute interval, so one ok check-in a
// minute keeps them green.
const checkInWindow = time.Minute

// now is the clock of the throttle. Tests replace it.
var now = time.Now

type checkInState struct {
	openedAt time.Time
	failed   bool
}

var (
	checkInMu     sync.Mutex
	checkInStates = map[string]*checkInState{}
)

// claimCheckIn reports whether this run opens a check-in pair. It claims the
// window under the lock, so two concurrent runs of one slug open one pair.
func claimCheckIn(slug string) bool {
	checkInMu.Lock()
	defer checkInMu.Unlock()
	t := now()
	st, ok := checkInStates[slug]
	if !ok {
		st = &checkInState{}
		checkInStates[slug] = st
	} else if !st.failed && t.Sub(st.openedAt) < checkInWindow {
		return false
	}
	st.openedAt = t
	return true
}

// recordCheckInResult stores the outcome of a run. A failed run makes the next
// run open a pair, so the monitor recovers on the first good run.
func recordCheckInResult(slug string, failed bool) {
	checkInMu.Lock()
	defer checkInMu.Unlock()
	if st, ok := checkInStates[slug]; ok {
		st.failed = failed
	}
}

// reportFailure sends the error check-in of a failed run. A run inside the
// window, or a run whose in_progress check-in was dropped, has no open
// check-in. It sends one terminal check-in with no ID. Sentry accepts a
// terminal check-in with no prior in_progress.
func reportFailure(slug string, opened bool, id *sentry.EventID, d time.Duration) {
	recordCheckInResult(slug, true)
	if opened && id != nil {
		finishCheckIn(id, slug, sentry.CheckInStatusError, d)
		return
	}
	sentry.CaptureCheckIn(&sentry.CheckIn{
		MonitorSlug: slug,
		Status:      sentry.CheckInStatusError,
		Duration:    d,
	}, nil)
}

// finishCheckIn closes out a check-in started by MonitorRun.
//
// A nil id means the SDK did not capture the opening check-in (it returns nil
// when the client is disabled, or when an event processor dropped the check-in).
// The ok check-in is then dropped too: the monitor sees no check-in for this
// run, which is honest. A failed run does not depend on this guard, because
// reportFailure sends a terminal error check-in of its own.
func finishCheckIn(id *sentry.EventID, slug string, status sentry.CheckInStatus, d time.Duration) {
	if id == nil {
		return
	}
	sentry.CaptureCheckIn(&sentry.CheckIn{
		ID:          *id,
		MonitorSlug: slug,
		Status:      status,
		Duration:    d,
	}, nil)
}
