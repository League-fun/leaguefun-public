package schedule

import (
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// ManualFire builds the window for a wave an operator mints by hand after an
// outage swallowed it. See docs/DECISIONS.md, 2026-09-10.
//
// Two rules separate it from the tick, and both are the point rather than an
// oversight:
//
//   - It does NOT apply the closed-window skip. A closed window is the input
//     here: catch-up skips exactly the fire an operator then has to mint.
//   - The enrollment window opens at `now`, not at the fire. The original
//     window has closed by definition, so reusing it would mint a league nobody
//     can join, which does not answer the outage. FireAt keeps the original
//     scheduled time, so the record still says which fire this answers, and the
//     job's own grid is untouched because last_fire_at moved past it already.
//
// It refuses a time the job's own schedule never produces. The operator types
// that value, so a typo is the realistic failure.
func ManualFire(job models.ScheduledJob, fireAt, now time.Time) (PlannedFire, error) {
	if !IsScheduledFire(job, fireAt) {
		return PlannedFire{}, fmt.Errorf(
			"schedule: %s never fires at %s", job.DisplayName, fireAt.Format(time.RFC3339))
	}
	enrollmentEnd := now.Add(time.Duration(job.EnrollmentDurationNs))
	return PlannedFire{
		FireAt:          fireAt,
		EnrollmentStart: now,
		EnrollmentEnd:   enrollmentEnd,
		StartTime:       enrollmentEnd,
		EndTime:         enrollmentEnd.Add(time.Duration(job.LeagueDurationNs)),
	}, nil
}

// IsScheduledFire reports whether the job's own schedule produces this instant.
func IsScheduledFire(job models.ScheduledJob, at time.Time) bool {
	if job.Kind == models.KindInterval {
		if job.AnchorAt == nil || job.IntervalNs == nil || *job.IntervalNs <= 0 {
			return false
		}
		delta := at.Sub(*job.AnchorAt)
		return delta >= 0 && delta%time.Duration(*job.IntervalNs) == 0
	}
	// A cron job has no closed form, so step back one instant and ask.
	next, ok, err := NextFire(job, at.Add(-time.Nanosecond))
	return err == nil && ok && next.Equal(at)
}
