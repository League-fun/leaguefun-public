package chaindashboarddata

import (
	"testing"
	"time"
)

func TestSponsoredLeagueIsOpenEndsAtEnrollmentEnd(t *testing.T) {
	now := time.Date(2026, 11, 5, 0, 30, 0, 0, time.UTC)
	league := SponsoredLeague{EnrollmentEnd: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour)}
	if !league.IsOpen(now) {
		t.Fatal("league before enrollment end is not open for sponsorship")
	}
	league.EnrollmentEnd = now
	if league.IsOpen(now) {
		t.Fatal("league at enrollment end is open for sponsorship")
	}
	league.EnrollmentEnd = now.Add(time.Hour)
	cancelled := now.Add(-time.Minute)
	league.CancelledAt = &cancelled
	if league.IsOpen(now) {
		t.Fatal("cancelled league is open")
	}
}
