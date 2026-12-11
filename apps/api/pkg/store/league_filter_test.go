package store

import "testing"

// TestValidEnrollmentStatus pins the accepted lifecycle-filter set. The HTTP
// handler validates query params through ValidEnrollmentStatus while the SQL
// switch (gorm.league.applyFilter) dispatches on the same constants; this guards
// the single-source-of-truth contract so the two layers can't drift — e.g. a new
// status added to the SQL switch but not accepted by the validator (silent 400)
// or vice-versa (a value that validates but matches no WHERE clause).
func TestValidEnrollmentStatus(t *testing.T) {
	valid := []EnrollmentStatus{
		EnrollmentAny,
		EnrollmentEnrolling,
		EnrollmentUpcoming,
		EnrollmentInProgress,
		EnrollmentEnded,
	}
	for _, s := range valid {
		if !ValidEnrollmentStatus(string(s)) {
			t.Errorf("ValidEnrollmentStatus(%q) = false; want true (known status)", s)
		}
	}

	invalid := []string{"active", "pending", "completed", "IN_PROGRESS", "ended ", "unknown"}
	for _, s := range invalid {
		if ValidEnrollmentStatus(s) {
			t.Errorf("ValidEnrollmentStatus(%q) = true; want false (not a known status)", s)
		}
	}
}
