package schedule

import (
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The calendar must not move by a second.
//
// The design names this as the reason the `interval` kind exists at all: with
// an anchor and a period, parity against the old cadence is a subtraction
// rather than a hand-written model of code that is being deleted. Every other
// migration test proves one derived VALUE; this one proves the DATES those
// values produce, over a horizon long enough to catch a drift of one period.
//
// The oracle is the census's own history, not the new code: each imported job's
// fires must land on `its own latest enrollment_start + k * the newest observed
// wave gap`. A bug that reads an averaged period, an oldest-first anchor, or a
// wave-wide anchor instead of a per-name one moves at least one of these dates.

const parityHorizon = 30 * 24 * time.Hour

// firesOver is the job's fires from its cursor across `window`.
func firesOver(t *testing.T, job models.ScheduledJob, window time.Duration) []time.Time {
	t.Helper()
	if job.LastFireAt == nil {
		t.Fatalf("%s has no cursor to walk from", job.DisplayName)
	}
	deadline := job.LastFireAt.Add(window)
	fires, _, err := FiresDue(job, *job.LastFireAt, deadline, maxFiresPerPlan)
	if err != nil {
		t.Fatalf("%s: FiresDue: %v", job.DisplayName, err)
	}
	return fires
}

// latestEnrollmentStart is what the old engine's next wave was anchored on for
// this name, read straight out of the census.
func latestEnrollmentStart(t *testing.T, db *gorm.DB, prefix string) time.Time {
	t.Helper()
	var at time.Time
	err := db.Raw(`SELECT max(enrollment_start) FROM leagues
	                WHERE league_type = 'scheduled'
	                  AND (name LIKE ? OR name LIKE ?)`,
		prefix+" - #%", prefix+" '26 - #%").Scan(&at).Error
	if err != nil {
		t.Fatalf("latest enrollment_start for %q: %v", prefix, err)
	}
	return at.UTC()
}

// Every imported job fires exactly where the old cadence arithmetic puts it,
// for 30 days.
func TestParity_ImportedJobsFireWhereTheOldCadenceDid(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	var jobs []models.ScheduledJob
	if err := db.Order("display_name").Find(&jobs).Error; err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs) == 0 {
		t.Fatal("the migration derived no jobs from the census")
	}

	for _, job := range jobs {
		anchor := latestEnrollmentStart(t, db, job.DisplayName)
		period := time.Duration(*job.IntervalNs)

		fires := firesOver(t, job, parityHorizon)
		if len(fires) == 0 {
			t.Errorf("%s produced no fire in %s", job.DisplayName, parityHorizon)
			continue
		}
		// 30 days at a 36-hour cadence is 20 fires. The count itself is part of
		// the claim: a period read half or double as long lands the same first
		// date and a different number of them.
		wantCount := int(parityHorizon / period)
		if len(fires) != wantCount {
			t.Errorf("%s produced %d fires in %s, want %d at a %s cadence",
				job.DisplayName, len(fires), parityHorizon, wantCount, period)
		}
		for k, at := range fires {
			want := anchor.Add(time.Duration(k+1) * period)
			if !at.Equal(want) {
				t.Errorf("%s fire %d = %s, want %s — the calendar moved",
					job.DisplayName, k+1, at.Format(time.RFC3339), want.Format(time.RFC3339))
				break
			}
		}
	}
}

// The slots of one wave keep their spacing, which is the other half of "the
// calendar does not move": the dates can each be right while the stagger that
// makes them one wave has collapsed.
func TestParity_TheStaggerBetweenSlotsSurvives(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	type slot struct {
		name  string
		first time.Time
	}
	var jobs []models.ScheduledJob
	if err := db.Order("display_name").Find(&jobs).Error; err != nil {
		t.Fatalf("list jobs: %v", err)
	}

	var slots []slot
	for _, job := range jobs {
		fires := firesOver(t, job, parityHorizon)
		if len(fires) == 0 {
			continue
		}
		// One period, or the jobs are not comparable as slots of one wave.
		if time.Duration(*job.IntervalNs) != censusPeriod {
			continue
		}
		slots = append(slots, slot{job.DisplayName, fires[0]})
	}
	if len(slots) < 2 {
		t.Fatalf("found %d comparable slots in the census, want at least 2", len(slots))
	}

	// Read the same spacing out of the census directly, so the assertion is
	// against the data rather than against the code that produced the jobs.
	for _, s := range slots {
		want := latestEnrollmentStart(t, db, s.name).Add(censusPeriod)
		if !s.first.Equal(want) {
			t.Errorf("%s opens at %s, want %s", s.name,
				s.first.Format(time.RFC3339), want.Format(time.RFC3339))
		}
	}
}

// A job whose history stops early still lands on its own calendar, not on the
// newest wave's. Telegram Smoke Test tops out at #92 while the census's newest
// wave is #95, so a wave-wide anchor would move it forward by whole periods.
func TestParity_ALaggedNameKeepsItsOwnCalendar(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	job := jobByName(t, db, "Telegram Smoke Test")
	anchor := latestEnrollmentStart(t, db, "Telegram Smoke Test")
	if job.AnchorAt == nil || !job.AnchorAt.Equal(anchor) {
		t.Fatalf("anchor = %v, want this name's own latest enrollment_start %s",
			job.AnchorAt, anchor.Format(time.RFC3339))
	}

	fires := firesOver(t, job, parityHorizon)
	if len(fires) == 0 {
		t.Fatal("the lagged job produced no fire")
	}
	if want := anchor.Add(time.Duration(*job.IntervalNs)); !fires[0].Equal(want) {
		t.Errorf("first fire = %s, want %s", fires[0].Format(time.RFC3339), want.Format(time.RFC3339))
	}
}
