package schedule

import (
	"testing"
	"time"
)

// The operator types the fire time, so a typo is the realistic failure.
func TestManualFire_RefusesATimeTheScheduleNeverProduces(t *testing.T) {
	job := planJob(nil)
	if _, err := ManualFire(job, at(9, 14).Add(7*time.Minute), at(10, 9)); err == nil {
		t.Fatal("ManualFire accepted a time this job never fires at")
	}
}

// The whole point of the command: catch-up skipped this fire because its window
// had closed, and the operator mints it anyway.
func TestManualFire_AcceptsAFireWhoseWindowHasClosed(t *testing.T) {
	job := planJob(nil)
	fire := at(9, 14)
	now := at(10, 9) // long past this fire's own 12-hour window

	got, err := ManualFire(job, fire, now)
	if err != nil {
		t.Fatalf("ManualFire refused the fire it exists to mint: %v", err)
	}
	if !got.FireAt.Equal(fire) {
		t.Errorf("FireAt = %s, want the original scheduled time %s", got.FireAt, fire)
	}
}

// A league nobody can join does not answer an outage, so enrollment opens now.
// FireAt keeps the original time, so the record says which fire this answers.
func TestManualFire_OpensAFreshEnrollmentWindowFromNow(t *testing.T) {
	job := planJob(nil)
	fire := at(9, 14)
	now := at(10, 9)

	got, err := ManualFire(job, fire, now)
	if err != nil {
		t.Fatalf("ManualFire: %v", err)
	}
	if !got.EnrollmentStart.Equal(now) {
		t.Errorf("EnrollmentStart = %s, want now (%s)", got.EnrollmentStart, now)
	}
	if !got.EnrollmentEnd.Equal(now.Add(12 * time.Hour)) {
		t.Errorf("EnrollmentEnd = %s, want now + the job's enrollment", got.EnrollmentEnd)
	}
	if !got.StartTime.Equal(got.EnrollmentEnd) {
		t.Error("StartTime must equal EnrollmentEnd; leagues_check enforces it")
	}
	if !got.EndTime.Equal(got.StartTime.Add(24 * time.Hour)) {
		t.Errorf("EndTime = %s, want start + the job's league duration", got.EndTime)
	}
}

func TestIsScheduledFire(t *testing.T) {
	job := planJob(nil)
	if !IsScheduledFire(job, at(9, 14)) {
		t.Error("a real fire was rejected")
	}
	if IsScheduledFire(job, at(9, 14).Add(time.Minute)) {
		t.Error("a time one minute off the grid was accepted")
	}
	if IsScheduledFire(job, job.AnchorAt.Add(-time.Hour)) {
		t.Error("a time before the anchor was accepted")
	}
}
