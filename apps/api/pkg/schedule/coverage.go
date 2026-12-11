package schedule

import (
	"sort"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// CoverageWarning reports where enrollment windows leave a hole or double up.
type CoverageWarning struct {
	Kind        string // "gap" or "overlap"
	From, Until time.Time
	Jobs        []string
}

const (
	coverageGap     = "gap"
	coverageOverlap = "overlap"
)

// AnalyzeCoverage reports where the schedule leaves nothing enrollable, or two
// leagues enrollable at once.
//
// The stagger model made both impossible by construction: it enforced
// league_duration == maxStaggerIndex * enrollment_duration, so the slots tiled.
// Per-league schedules give that up on purpose, so the engine names the cost
// rather than refusing it. Read a gap as a configuration choice, not as a
// missing guard. See docs/DECISIONS.md, 2026-09-09.
//
// It never returns an error for a gap. The error arm is for an expression it
// cannot parse at all.
//
// A ONE-SHOT job is not analysed. It fires once and retires itself on the
// claim, so projecting its interval across the horizon describes a recurrence
// that will never happen: an operator who opened a single league was told about
// "enrollment gaps" between that league and the next run of a job that has no
// next run, naming itself on both sides of the gap.
//
// Each deployment is its own calendar: a schedule belongs to one deployment
// (DECISIONS 2026-09-23 #11), so a Base job and its Solana twin enroll at the
// same time by design.
func AnalyzeCoverage(jobs []models.ScheduledJob, from time.Time, window time.Duration) ([]CoverageWarning, error) {
	byDeployment := map[string][]models.ScheduledJob{}
	var order []string
	for _, job := range jobs {
		if _, seen := byDeployment[job.DeploymentID]; !seen {
			order = append(order, job.DeploymentID)
		}
		byDeployment[job.DeploymentID] = append(byDeployment[job.DeploymentID], job)
	}
	var out []CoverageWarning
	for _, id := range order {
		warnings, err := analyzeCalendar(byDeployment[id], from, window)
		if err != nil {
			return nil, err
		}
		out = append(out, warnings...)
	}
	return out, nil
}

// analyzeCalendar reports the gaps and overlaps among one deployment's jobs.
func analyzeCalendar(jobs []models.ScheduledJob, from time.Time, window time.Duration) ([]CoverageWarning, error) {
	type span struct {
		start, end time.Time
		job        string
	}
	var spans []span
	until := from.Add(window)

	for _, job := range jobs {
		if !job.Enabled || job.OneShot {
			continue
		}
		cursor := from.Add(-time.Duration(job.EnrollmentDurationNs))
		for range 64 {
			next, ok, err := NextFire(job, cursor)
			if err != nil {
				return nil, err
			}
			if !ok || next.After(until) {
				break
			}
			spans = append(spans, span{
				start: next,
				end:   next.Add(time.Duration(job.EnrollmentDurationNs)),
				job:   job.DisplayName,
			})
			cursor = next
		}
	}
	if len(spans) < 2 {
		return nil, nil
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].start.Before(spans[j].start) })

	var out []CoverageWarning
	reach := spans[0].end
	prev := spans[0].job
	for _, s := range spans[1:] {
		switch {
		case s.start.After(reach):
			out = append(out, CoverageWarning{
				Kind: coverageGap, From: reach, Until: s.start, Jobs: []string{prev, s.job},
			})
		case s.start.Before(reach):
			out = append(out, CoverageWarning{
				Kind: coverageOverlap, From: s.start, Until: reach, Jobs: []string{prev, s.job},
			})
		}
		if s.end.After(reach) {
			reach = s.end
			prev = s.job
		}
	}
	return out, nil
}
