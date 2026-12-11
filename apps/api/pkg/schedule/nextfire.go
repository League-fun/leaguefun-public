package schedule

import (
	"errors"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule/cronx"
)

// NextFire returns the first fire strictly after the given time. ok is false
// when the job has no further fire.
func NextFire(job models.ScheduledJob, after time.Time) (time.Time, bool, error) {
	switch job.Kind {
	case models.KindInterval:
		if job.AnchorAt == nil || job.IntervalNs == nil || *job.IntervalNs <= 0 {
			return time.Time{}, false, fmt.Errorf("schedule: interval job %q is incomplete", job.DisplayName)
		}
		period := time.Duration(*job.IntervalNs)
		elapsed := after.Sub(*job.AnchorAt)
		if elapsed < 0 {
			return *job.AnchorAt, true, nil
		}
		// Strictly after: a fire exactly on the boundary yields the next one.
		n := elapsed/period + 1
		return job.AnchorAt.Add(n * period), true, nil
	case models.KindCron:
		if job.CronExpr == nil || *job.CronExpr == "" {
			return time.Time{}, false, fmt.Errorf("schedule: cron job %q has no expression", job.DisplayName)
		}
		// Stack 1 schedules in UTC only. An empty zone means UTC, and
		// cronx refuses anything else rather than scheduling it wrong.
		tz := "UTC"
		if job.Timezone != nil && *job.Timezone != "" {
			tz = *job.Timezone
		}
		s, err := cronx.Parse(*job.CronExpr, tz)
		if err != nil {
			return time.Time{}, false, err
		}
		return s.Next(after)
	default:
		return time.Time{}, false, fmt.Errorf("schedule: job %q has unknown kind %q", job.DisplayName, job.Kind)
	}
}

// FiresDue walks NextFire from after to now and returns every fire in
// between. A job paused past the walk limit still advances: the walk stops
// at limit fires and reports clamped instead of failing, which would park
// the cursor and wedge the job. A non-positive limit is a caller bug.
func FiresDue(job models.ScheduledJob, after, now time.Time, limit int) ([]time.Time, bool, error) {
	if limit <= 0 {
		return nil, false, errors.New("schedule: FiresDue needs a positive limit")
	}
	var fires []time.Time
	cursor := after
	for len(fires) < limit {
		next, ok, err := NextFire(job, cursor)
		if err != nil {
			return nil, false, err
		}
		if !ok || next.After(now) {
			return fires, false, nil
		}
		fires = append(fires, next)
		cursor = next
	}
	// The walk filled the limit. One more step decides whether work
	// remains, so the caller knows the answer is partial.
	next, ok, err := NextFire(job, cursor)
	if err != nil {
		return nil, false, err
	}
	if !ok || next.After(now) {
		return fires, false, nil
	}
	return fires, true, nil
}

// NextFires returns the next count fires after `after`, for a preview.
//
// FiresDue is bounded by a time; this is bounded by a count, which is what an
// operator reading "the next runs are" wants. It stops early on a schedule that
// runs out, and it shares NextFire with the tick so the preview cannot promise
// a calendar the engine will not keep.
func NextFires(job models.ScheduledJob, after time.Time, count int) ([]time.Time, error) {
	if count <= 0 {
		return nil, errors.New("schedule: NextFires needs a positive count")
	}
	fires := make([]time.Time, 0, count)
	cursor := after
	for len(fires) < count {
		next, ok, err := NextFire(job, cursor)
		if err != nil {
			return nil, err
		}
		if !ok {
			break
		}
		fires = append(fires, next)
		cursor = next
	}
	return fires, nil
}

// ValidateCron reports whether the engine can read this expression, so a form
// can refuse it while an operator is still looking at the field.
//
// Without this the expression is first parsed by the tick, which runs once an
// hour: a typo would pause that league until somebody read a container log and
// worked out why no league appeared.
func ValidateCron(expr, tz string) (*cronx.Schedule, error) {
	return cronx.Parse(expr, tz)
}
