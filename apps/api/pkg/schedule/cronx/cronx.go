// Package cronx parses Quartz-dialect cron expressions and answers when they
// fire. It is the only package that imports go-quartz, so the engine and any
// preview surface cannot disagree about a dialect.
package cronx

import (
	"errors"
	"fmt"
	"time"

	"github.com/reugn/go-quartz/quartz"
)

// ErrNonUTC rejects a location this package will not schedule in. go-quartz
// resolves a DST-ambiguous local time with a second pass, and returns a hard
// error when neither pass yields a later time. A 02:00 expression on a
// spring-forward day therefore errors rather than skipping, which would wedge
// the job that owns it.
var ErrNonUTC = errors.New("cronx: only UTC is supported")

// Schedule is a parsed expression.
type Schedule struct {
	expr    string
	trigger *quartz.CronTrigger
}

// Expr returns the expression this Schedule was parsed from.
func (s *Schedule) Expr() string { return s.expr }

// Parse builds a Schedule. tz must be "UTC".
func Parse(expr string, tz string) (*Schedule, error) {
	if tz != "UTC" {
		return nil, ErrNonUTC
	}
	trigger, err := quartz.NewCronTriggerWithLoc(expr, time.UTC)
	if err != nil {
		return nil, fmt.Errorf("cronx: bad expression %q: %w", expr, err)
	}
	return &Schedule{expr: expr, trigger: trigger}, nil
}

// Next returns the first fire strictly after the given time. ok is false when
// the expression has no further fire, which is a normal answer for a
// year-pinned expression and not a failure.
func (s *Schedule) Next(after time.Time) (time.Time, bool, error) {
	next, err := s.trigger.NextFireTime(after.UnixNano())
	if errors.Is(err, quartz.ErrTriggerExpired) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, fmt.Errorf("cronx: next fire for %q: %w", s.expr, err)
	}
	return time.Unix(0, next).UTC(), true, nil
}
