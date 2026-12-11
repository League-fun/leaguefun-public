package schedule

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func intervalJob(anchor time.Time, every time.Duration) models.ScheduledJob {
	ns := int64(every)
	return models.ScheduledJob{
		Kind: models.KindInterval, AnchorAt: &anchor, IntervalNs: &ns,
		EnrollmentDurationNs: int64(12 * time.Hour),
		LeagueDurationNs:     int64(24 * time.Hour),
	}
}

func cronJob(expr string) models.ScheduledJob {
	tz := "UTC"
	return models.ScheduledJob{
		Kind: models.KindCron, CronExpr: &expr, Timezone: &tz,
		EnrollmentDurationNs: int64(12 * time.Hour),
		LeagueDurationNs:     int64(24 * time.Hour),
	}
}

// Production runs a 108-hour wave cadence. No cron expression can say that, so
// the interval kind exists to keep the live calendar exactly where it is.
func TestNextFire_IntervalReproducesA108HourCadence(t *testing.T) {
	anchor := time.Date(2026, 9, 9, 2, 31, 55, 0, time.UTC)
	job := intervalJob(anchor, 108*time.Hour)

	got, ok, err := NextFire(job, anchor)
	if err != nil || !ok {
		t.Fatalf("NextFire = (_, %v, %v)", ok, err)
	}
	if want := anchor.Add(108 * time.Hour); !got.Equal(want) {
		t.Fatalf("NextFire = %s, want %s", got, want)
	}
}

func TestNextFire_IntervalIsExactAfterManyPeriods(t *testing.T) {
	anchor := time.Date(2026, 1, 1, 2, 31, 55, 0, time.UTC)
	job := intervalJob(anchor, 108*time.Hour)
	after := anchor.Add(50 * 108 * time.Hour).Add(time.Minute)

	got, _, err := NextFire(job, after)
	if err != nil {
		t.Fatalf("NextFire: %v", err)
	}
	if want := anchor.Add(51 * 108 * time.Hour); !got.Equal(want) {
		t.Fatalf("NextFire = %s, want %s: the calendar drifted", got, want)
	}
}

func TestNextFire_IntervalOnAnExactBoundaryReturnsTheNextOne(t *testing.T) {
	anchor := time.Date(2026, 9, 9, 0, 0, 0, 0, time.UTC)
	job := intervalJob(anchor, 24*time.Hour)
	got, _, err := NextFire(job, anchor.Add(24*time.Hour))
	if err != nil {
		t.Fatalf("NextFire: %v", err)
	}
	if want := anchor.Add(48 * time.Hour); !got.Equal(want) {
		t.Fatalf("NextFire = %s, want %s: a fire must be strictly after", got, want)
	}
}

func TestNextFire_Cron(t *testing.T) {
	got, ok, err := NextFire(cronJob("0 0 2,14 * * ?"),
		time.Date(2026, 9, 9, 3, 0, 0, 0, time.UTC))
	if err != nil || !ok {
		t.Fatalf("NextFire = (_, %v, %v)", ok, err)
	}
	if want := time.Date(2026, 9, 9, 14, 0, 0, 0, time.UTC); !got.Equal(want) {
		t.Fatalf("NextFire = %s, want %s", got, want)
	}
}

// A job paused for months has thousands of due fires. Returning an error would
// leave the cursor parked and wedge the job permanently, so the walk clamps and
// reports that it did.
func TestFiresDue_ClampsInsteadOfFailing(t *testing.T) {
	anchor := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	job := intervalJob(anchor, time.Hour)
	now := anchor.Add(5000 * time.Hour)

	fires, clamped, err := FiresDue(job, anchor, now, 100)
	if err != nil {
		t.Fatalf("FiresDue: %v", err)
	}
	if !clamped {
		t.Fatal("FiresDue did not report the clamp")
	}
	if len(fires) == 0 {
		t.Fatal("FiresDue clamped to nothing, so the cursor cannot advance")
	}
	if last := fires[len(fires)-1]; last.After(now) {
		t.Fatalf("clamped walk returned a future fire %s", last)
	}
}
