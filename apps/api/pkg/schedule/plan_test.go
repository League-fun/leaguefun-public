package schedule

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func planJob(last *time.Time) models.ScheduledJob {
	j := intervalJob(time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC), 12*time.Hour)
	j.DisplayName = "Degen Summer"
	j.Enabled = true
	j.LastFireAt = last
	return j
}

func at(d, h int) time.Time { return time.Date(2026, 9, d, h, 0, 0, 0, time.UTC) }

func TestPlanFire_NoFireDueIsNoWork(t *testing.T) {
	last := at(9, 14)
	got, err := PlanFire(planJob(&last), at(9, 20))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil || got.Skip != nil || len(got.Superseded) != 0 {
		t.Fatalf("PlanFire returned work with nothing due: %+v", got)
	}
}

func TestPlanFire_WindowComesFromTheFireNotTheClock(t *testing.T) {
	last := at(9, 2)
	got, err := PlanFire(planJob(&last), at(9, 14).Add(37*time.Minute))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint == nil {
		t.Fatalf("PlanFire returned no mint: %+v", got)
	}
	m := *got.Mint
	if !m.FireAt.Equal(at(9, 14)) {
		t.Errorf("FireAt = %s, want 14:00, not the tick time", m.FireAt)
	}
	if !m.EnrollmentStart.Equal(at(9, 14)) {
		t.Errorf("EnrollmentStart = %s, want the fire time", m.EnrollmentStart)
	}
	if !m.EnrollmentEnd.Equal(at(10, 2)) {
		t.Errorf("EnrollmentEnd = %s, want fire + 12h", m.EnrollmentEnd)
	}
	if !m.StartTime.Equal(m.EnrollmentEnd) {
		t.Errorf("StartTime must equal EnrollmentEnd for leagues_check")
	}
	if !m.EndTime.Equal(at(11, 2)) {
		t.Errorf("EndTime = %s, want start + 24h", m.EndTime)
	}
}

// The owner's rule, 2026-09-09: after downtime mint the most recent missed fire
// only, at its own scheduled times.
func TestPlanFire_CatchUpTakesTheMostRecentMissedFire(t *testing.T) {
	last := at(8, 2)
	got, err := PlanFire(planJob(&last), at(9, 16))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint == nil || !got.Mint.FireAt.Equal(at(9, 14)) {
		t.Fatalf("Mint = %+v, want the 09-09 14:00 fire", got.Mint)
	}
	want := []time.Time{at(8, 14), at(9, 2)}
	if len(got.Superseded) != len(want) {
		t.Fatalf("Superseded = %v, want %v", got.Superseded, want)
	}
	for i := range want {
		if !got.Superseded[i].Equal(want[i]) {
			t.Errorf("Superseded[%d] = %s, want %s", i, got.Superseded[i], want[i])
		}
	}
}

// A one-shot that missed a whole period does not catch up to a later grid
// point: it skips its own fire, and the engine retires it on the skip.
func TestPlanFire_AOneShotNeverCatchesUp(t *testing.T) {
	last := at(8, 2)
	j := planJob(&last)
	j.OneShot = true
	j.AnchorAt = &last
	j.EnrollmentDurationNs = int64(6 * time.Hour)
	got, err := PlanFire(j, at(9, 16))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil {
		t.Fatalf("Mint = %+v, want no league at a time no operator chose", got.Mint)
	}
	if got.Skip == nil || !got.Skip.FireAt.Equal(at(8, 14)) {
		t.Fatalf("Skip = %+v, want the one-shot's own 09-08 14:00 fire", got.Skip)
	}
	if len(got.Superseded) != 0 {
		t.Errorf("Superseded = %v, want none", got.Superseded)
	}
}

// A one-shot whose fire is spent but that is still enabled, because its retire
// failed or an operator resumed it, plans nothing at its next grid point.
func TestPlanFire_ASpentOneShotPlansNothing(t *testing.T) {
	last := at(9, 2)
	j := planJob(&last)
	j.OneShot = true
	got, err := PlanFire(j, at(9, 15))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil || got.Skip != nil || len(got.Superseded) != 0 {
		t.Fatalf("a spent one-shot planned work: %+v", got)
	}
}

// A create reads the clock twice, so a new one-shot's cursor can sit a second
// after its anchor. That one-shot has not fired, and it must still mint.
func TestPlanFire_AFreshOneShotWithALaterCursorStillMints(t *testing.T) {
	anchor := at(9, 2)
	last := anchor.Add(time.Second)
	j := planJob(&last)
	j.OneShot = true
	j.AnchorAt = &anchor
	got, err := PlanFire(j, at(9, 14).Add(time.Minute))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint == nil || !got.Mint.FireAt.Equal(at(9, 14)) {
		t.Fatalf("Mint = %+v, want the one-shot's 09-09 14:00 fire", got.Mint)
	}
}

// Enrollment must be SHORTER than the period for this branch to be reachable at
// all. When the two are equal a fire's window closes exactly as the next fire
// opens, so the most recent missed fire is always still open. Production is 36h
// enrollment on a 108h period, so the branch is live there.
func TestPlanFire_SkipsAFireWhoseWindowHasClosed(t *testing.T) {
	job := planJob(nil)
	job.EnrollmentDurationNs = int64(6 * time.Hour)
	last := at(8, 2)
	job.LastFireAt = &last

	// Fires land 02:00 and 14:00. The most recent missed one is 09-10 02:00 and
	// its window closed at 08:00, an hour before now.
	got, err := PlanFire(job, at(10, 9))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil {
		t.Fatalf("PlanFire minted a league nobody can join: %+v", got.Mint)
	}
	if got.Skip == nil || got.SkipReason == "" {
		t.Fatalf("Skip = %+v, reason %q, want a recorded skip", got.Skip, got.SkipReason)
	}
	if !got.Skip.FireAt.Equal(at(10, 2)) {
		t.Errorf("skipped fire = %s, want the most recent missed one 09-10 02:00", got.Skip.FireAt)
	}
}

func TestPlanFire_ADisabledJobDoesNothing(t *testing.T) {
	last := at(8, 2)
	job := planJob(&last)
	job.Enabled = false
	got, err := PlanFire(job, at(9, 16))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil || got.Skip != nil {
		t.Fatalf("a disabled job produced work: %+v", got)
	}
}

// Creating a job must not replay its expression backwards.
func TestPlanFire_NoCursorProducesNoWork(t *testing.T) {
	got, err := PlanFire(planJob(nil), at(9, 16))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil || got.Skip != nil {
		t.Fatalf("a job with no cursor produced work: %+v", got)
	}
}

// ── the other half of the design: cron ──────────────────────────────────────
//
// The design carries TWO schedule kinds, and until these tests only `interval`
// was driven past NextFire. The migration produces interval jobs, so every
// fixture built from it is interval, and cron reached production unexercised by
// anything above cronx.

func plannableCronJob(expr string) models.ScheduledJob {
	tz := "UTC"
	cursor := time.Date(2026, 9, 10, 0, 0, 0, 0, time.UTC)
	return models.ScheduledJob{
		DisplayName: "Daily Cron", Enabled: true, Kind: models.KindCron,
		CronExpr: &expr, Timezone: &tz,
		WaveKey: "cron", WaveWindowNs: int64(24 * time.Hour), NextIndex: 1,
		EnrollmentDurationNs: int64(6 * time.Hour),
		LeagueDurationNs:     int64(24 * time.Hour),
		RoundDurationNs:      int64(6 * time.Hour),
		LastFireAt:           &cursor,
	}
}

// 02:00 every day, in the Quartz dialect the admin form accepts.
func TestPlanFire_ACronJobMintsAtItsExpression(t *testing.T) {
	job := plannableCronJob("0 0 2 * * ?")
	now := time.Date(2026, 9, 10, 3, 0, 0, 0, time.UTC)

	decision, err := PlanFire(job, now)
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if decision.Mint == nil {
		t.Fatal("a cron job with a due fire minted nothing")
	}
	want := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	if !decision.Mint.FireAt.Equal(want) {
		t.Errorf("fired at %s, want %s", decision.Mint.FireAt, want)
	}
	// The window derives from the fire exactly as it does for an interval job.
	if !decision.Mint.EnrollmentEnd.Equal(want.Add(6 * time.Hour)) {
		t.Errorf("enrollment ends %s, want the fire plus 6h", decision.Mint.EnrollmentEnd)
	}
}

// A cron job whose most recent fire has closed is skipped, not minted late —
// the same rule the interval kind gets, reached through a different Next.
func TestPlanFire_AClosedCronWindowSkips(t *testing.T) {
	job := plannableCronJob("0 0 2 * * ?")
	now := time.Date(2026, 9, 10, 23, 0, 0, 0, time.UTC)

	decision, err := PlanFire(job, now)
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if decision.Mint != nil {
		t.Errorf("minted a league nobody can join, at %s", decision.Mint.FireAt)
	}
	if decision.Skip == nil {
		t.Fatal("a closed cron window recorded no skip")
	}
}

// A cron job has no period, so waveBucket reads wave_window_ns against the
// epoch. Two fires a day apart under a 24-hour window are two waves, and a
// player's streak counts them as two.
func TestWaveID_ACronJobBucketsOnItsWindow(t *testing.T) {
	job := plannableCronJob("0 0 2 * * ?")
	day1 := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	day2 := day1.Add(24 * time.Hour)

	if WaveID(job, day1) == WaveID(job, day2) {
		t.Error("two days shared one wave id under a 24-hour window")
	}
	// And two fires inside one window are one wave, which is what makes a
	// multi-slot cron schedule group the way the interval one does.
	if WaveID(job, day1) != WaveID(job, day1.Add(3*time.Hour)) {
		t.Error("two fires inside one window split into different waves")
	}
}

// An expression the engine cannot read is an error the tick reports, not a
// panic and not a silent no-op.
func TestPlanFire_AnUnreadableCronExpressionIsAnError(t *testing.T) {
	job := plannableCronJob("not a cron expression")
	if _, err := PlanFire(job, time.Date(2026, 9, 10, 3, 0, 0, 0, time.UTC)); err == nil {
		t.Fatal("PlanFire accepted an expression cronx cannot parse")
	}
}

func leadJob(last time.Time, lead time.Duration) models.ScheduledJob {
	j := planJob(&last)
	j.AnnounceLeadNs = int64(lead)
	return j
}

// An announce lead is only visible if the league row exists before
// enrollment opens, because the upcoming list reads league rows.
func TestPlanFire_AnAnnounceLeadMintsBeforeEnrollmentOpens(t *testing.T) {
	got, err := PlanFire(leadJob(at(9, 2), 12*time.Hour), at(9, 3))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint == nil || !got.Mint.FireAt.Equal(at(9, 14)) {
		t.Fatalf("Mint = %+v, want the 14:00 fire 11h early", got.Mint)
	}
	if !got.Mint.EnrollmentStart.Equal(at(9, 14)) {
		t.Errorf("EnrollmentStart = %s, want the fire, not the mint time", got.Mint.EnrollmentStart)
	}
	if len(got.Superseded) != 0 {
		t.Errorf("Superseded = %v, want none", got.Superseded)
	}
}

func TestPlanFire_AnAnnounceLeadDoesNotMintBeforeTheLead(t *testing.T) {
	got, err := PlanFire(leadJob(at(9, 2), 6*time.Hour), at(9, 3))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint != nil || got.Skip != nil || len(got.Superseded) != 0 {
		t.Fatalf("PlanFire returned work 11h before a 6h lead: %+v", got)
	}
}

// After an outage the fire that is open now mints first. The early fire waits
// for the next tick rather than superseding a league players can still join.
func TestPlanFire_AnAnnounceLeadNeverSupersedesAnOpenFire(t *testing.T) {
	job := leadJob(at(8, 14), 12*time.Hour)
	got, err := PlanFire(job, at(9, 3))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint == nil || !got.Mint.FireAt.Equal(at(9, 2)) {
		t.Fatalf("Mint = %+v, want the open 02:00 fire", got.Mint)
	}
	if len(got.Superseded) != 0 {
		t.Errorf("Superseded = %v, want none", got.Superseded)
	}

	next := at(9, 2)
	job.LastFireAt = &next
	got, err = PlanFire(job, at(9, 4))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if got.Mint == nil || !got.Mint.FireAt.Equal(at(9, 14)) {
		t.Fatalf("next tick Mint = %+v, want the 14:00 fire early", got.Mint)
	}
}
