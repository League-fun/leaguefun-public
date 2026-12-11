package schedule

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func coverJob(name string, anchor time.Time, period, enrollment time.Duration) models.ScheduledJob {
	a := anchor
	iv := int64(period)
	return models.ScheduledJob{
		DisplayName: name, Enabled: true, Kind: models.KindInterval,
		AnchorAt: &a, IntervalNs: &iv,
		EnrollmentDurationNs: int64(enrollment),
		LeagueDurationNs:     int64(24 * time.Hour),
		WaveKey:              "default", WaveWindowNs: int64(period),
	}
}

// Two six-hour windows twelve hours apart leave twelve hours with nothing open.
func TestAnalyzeCoverage_ReportsAGap(t *testing.T) {
	base := at(10, 0)
	got, err := AnalyzeCoverage([]models.ScheduledJob{
		coverJob("A", base, 24*time.Hour, 6*time.Hour),
		coverJob("B", base.Add(12*time.Hour), 24*time.Hour, 6*time.Hour),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) == 0 {
		t.Fatal("AnalyzeCoverage reported nothing; the schedule leaves 12h uncovered")
	}
	if got[0].Kind != coverageGap {
		t.Fatalf("first warning = %q, want a gap", got[0].Kind)
	}
}

func TestAnalyzeCoverage_ReportsAnOverlap(t *testing.T) {
	base := at(10, 0)
	got, err := AnalyzeCoverage([]models.ScheduledJob{
		coverJob("A", base, 24*time.Hour, 18*time.Hour),
		coverJob("B", base.Add(12*time.Hour), 24*time.Hour, 18*time.Hour),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) == 0 || got[0].Kind != coverageOverlap {
		t.Fatalf("AnalyzeCoverage = %+v, want an overlap", got)
	}
}

// A job and its twin on another chain enroll together by design. The same pair
// on one chain still overlaps.
func TestAnalyzeCoverage_ChainsAreSeparateCalendars(t *testing.T) {
	base := at(10, 0)
	onChain := func(name, deployment string) models.ScheduledJob {
		job := coverJob(name, base, 24*time.Hour, 18*time.Hour)
		job.DeploymentID = deployment
		return job
	}
	got, err := AnalyzeCoverage([]models.ScheduledJob{
		onChain("Send It Season", "base"),
		onChain("Send It Season (Solana)", "solana"),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	for _, w := range got {
		if w.Kind == coverageOverlap {
			t.Fatalf("twins on two chains reported an overlap: %+v", w)
		}
	}
	got, err = AnalyzeCoverage([]models.ScheduledJob{
		onChain("Send It Season", "base"),
		onChain("Send It Season again", "base"),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) == 0 || got[0].Kind != coverageOverlap {
		t.Fatalf("the same pair on one chain = %+v, want an overlap", got)
	}
}

// The shape the stagger used to guarantee: slots that tile exactly.
func TestAnalyzeCoverage_ATilingScheduleIsClean(t *testing.T) {
	base := at(10, 0)
	got, err := AnalyzeCoverage([]models.ScheduledJob{
		coverJob("A", base, 24*time.Hour, 12*time.Hour),
		coverJob("B", base.Add(12*time.Hour), 24*time.Hour, 12*time.Hour),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("a tiling schedule reported %+v, want nothing", got)
	}
}

// A disabled job covers nothing, so it must not fill a gap on paper.
func TestAnalyzeCoverage_IgnoresADisabledJob(t *testing.T) {
	base := at(10, 0)
	filler := coverJob("B", base.Add(6*time.Hour), 24*time.Hour, 18*time.Hour)
	filler.Enabled = false

	got, err := AnalyzeCoverage([]models.ScheduledJob{
		coverJob("A", base, 24*time.Hour, 6*time.Hour),
		filler,
		coverJob("C", base.Add(18*time.Hour), 24*time.Hour, 6*time.Hour),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) == 0 || got[0].Kind != coverageGap {
		t.Fatalf("AnalyzeCoverage = %+v, want the gap a disabled job cannot fill", got)
	}
}

// A one-shot job is not a recurrence, so it has no gaps to report.
//
// It fires once and retires itself on the claim. Projecting its interval across
// the horizon invents runs that will never happen, and the warning names the
// job on BOTH sides of a gap between it and itself — which is what an operator
// saw after opening a single league:
//
//	WARN: enrollment gap between 2026-09-12T21:46:47Z and 2026-09-13T21:46:47Z
//	      ([Test Oneshot Test Oneshot]), and 3 more times in the next 7 days
func TestAnalyzeCoverage_AOneShotJobIsNotARecurrence(t *testing.T) {
	base := at(10, 0)
	oneShot := coverJob("Test Oneshot", base, 36*time.Hour, 12*time.Hour)
	oneShot.OneShot = true

	got, err := AnalyzeCoverage([]models.ScheduledJob{oneShot}, base, 7*24*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("AnalyzeCoverage = %+v, want nothing: a job that fires once covers nothing and leaves no gap", got)
	}
}

// The one-shot is skipped, not treated as covering the horizon: a real gap
// between the recurring jobs beside it is still reported.
func TestAnalyzeCoverage_AOneShotDoesNotMaskARealGap(t *testing.T) {
	base := at(10, 0)
	oneShot := coverJob("One Off", base, 24*time.Hour, 18*time.Hour)
	oneShot.OneShot = true

	got, err := AnalyzeCoverage([]models.ScheduledJob{
		coverJob("A", base, 24*time.Hour, 6*time.Hour),
		oneShot,
		coverJob("C", base.Add(18*time.Hour), 24*time.Hour, 6*time.Hour),
	}, base, 48*time.Hour)
	if err != nil {
		t.Fatalf("AnalyzeCoverage: %v", err)
	}
	if len(got) == 0 || got[0].Kind != coverageGap {
		t.Fatalf("AnalyzeCoverage = %+v, want the gap a one-shot cannot fill", got)
	}
}
