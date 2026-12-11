package schedule

import (
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// PlanFire decides what one job does now. It is pure, so every catch-up rule is
// testable without a database or a chain.
//
// Every window derives from the cron or interval's own fire time, never from a
// previously stored league. Chaining windows off the newest row is what let 25
// waves go missing after outages.

// maxFiresPerPlan bounds one planning pass. A clamped walk still yields a
// decision over the fires it reached, so a long pause advances instead of
// wedging.
const maxFiresPerPlan = 1000

// PlannedFire is one scheduled time with the league window derived from it.
type PlannedFire struct {
	FireAt          time.Time
	EnrollmentStart time.Time
	EnrollmentEnd   time.Time
	StartTime       time.Time
	EndTime         time.Time
}

// Decision is what one job does now: at most one mint or one skip, plus
// the earlier due fires the tick records as superseded.
type Decision struct {
	Mint       *PlannedFire
	Skip       *PlannedFire
	SkipReason string
	Superseded []time.Time
}

// WindowFor derives the league window from the fire time. Enrollment opens
// at the fire, the league starts the instant enrollment ends, and the league
// runs its full duration from there.
func WindowFor(job models.ScheduledJob, fireAt time.Time) PlannedFire {
	enrollmentEnd := fireAt.Add(time.Duration(job.EnrollmentDurationNs))
	start := enrollmentEnd
	return PlannedFire{
		FireAt:          fireAt,
		EnrollmentStart: fireAt,
		EnrollmentEnd:   enrollmentEnd,
		StartTime:       start,
		EndTime:         start.Add(time.Duration(job.LeagueDurationNs)),
	}
}

// PlanFire decides what one job does at now. It reads the job row and the
// clock, nothing else: no database, no chain, no stored league.
//
// A disabled job or a job with no cursor produces no work. A fresh job must
// not replay its expression backwards, and a paused job stays paused.
//
// Otherwise the most recent due fire wins. Earlier due fires are superseded:
// the tick records them as skipped so the cursor still advances past them.
// A most recent fire whose enrollment already closed is skipped with its
// reason instead of minting a league nobody can join.
//
// A job with an announce lead mints each fire that much before enrollment
// opens. The league row must exist to show as upcoming, and enrollment still
// opens at the fire.
//
// A one-shot has one fire, its first. A later point on its grid is a time no
// operator chose, so a one-shot that missed its window skips and never
// catches up. Its one fire is one period after its anchor, so a cursor at or
// past that fire means the fire is spent: a one-shot that stayed enabled,
// because its retire failed or an operator resumed it, plans nothing. The
// test is not "cursor past the anchor": a create reads the clock twice, so a
// new cursor can sit a second after its anchor.
func PlanFire(job models.ScheduledJob, now time.Time) (Decision, error) {
	if !job.Enabled || job.LastFireAt == nil {
		return Decision{}, nil
	}
	if job.OneShot && job.AnchorAt != nil && job.IntervalNs != nil &&
		!job.LastFireAt.Before(job.AnchorAt.Add(time.Duration(*job.IntervalNs))) {
		return Decision{}, nil
	}
	fires, _, err := FiresDue(job, *job.LastFireAt, now.Add(MintLead(job)), maxFiresPerPlan)
	if err != nil {
		return Decision{}, err
	}
	if len(fires) == 0 {
		return Decision{}, nil
	}
	// A fire inside the lead mints only when no earlier fire is due, so a
	// league still open for enrollment is never superseded by the next one.
	due := fires
	for len(due) > 0 && due[len(due)-1].After(now) {
		due = due[:len(due)-1]
	}
	if len(due) == 0 {
		due = fires[:1]
	}
	fire, superseded := due[len(due)-1], due[:len(due)-1]
	if job.OneShot {
		fire, superseded = fires[0], nil
	}
	window := WindowFor(job, fire)
	decision := Decision{Superseded: superseded}
	if !now.Before(window.EnrollmentEnd) {
		decision.Skip = &window
		decision.SkipReason = "window closed"
		return decision, nil
	}
	decision.Mint = &window
	return decision, nil
}

// MintLead is how far before a fire the planner mints it: the job's announce
// lead, or 0.
func MintLead(job models.ScheduledJob) time.Duration {
	if job.AnnounceLeadNs <= 0 {
		return 0
	}
	return time.Duration(job.AnnounceLeadNs)
}
