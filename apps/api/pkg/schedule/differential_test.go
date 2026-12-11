package schedule

import (
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// legacyWaveIsComplete is the algorithm issue #217 blames, copied here as a
// fixed oracle: render the display name and test it for exact equality
// (scheduler/leagues.go:204 before this refactor).
//
// It lives in the test so that deleting the production code does not delete the
// evidence. The point of this file is that the OLD way re-mints a renamed wave
// and the NEW way cannot.
func legacyWaveIsComplete(names []string, display string, wave int) bool {
	want := legacyName(display, wave)
	for _, n := range names {
		if n == want {
			return true
		}
	}
	return false
}

// The incident, reproduced. At the moment it happened the '26 rows existed and
// the renamed rows did not, so the old completeness check reported the whole
// wave missing and minted it again against the live Gateway.
func TestDifferential_TheOldCheckMissesARenamedWave(t *testing.T) {
	_, suffix := censusStore(t)
	all := scheduledNames(t, suffix)

	missing := 0
	for _, base := range []string{"Degen Summer", "Moonshot League", "Send It Season", "Free Money"} {
		display := base + suffix

		// The row that DID exist under the old name.
		if !legacyWaveIsComplete(all, display+legacySeasonToken, 93) {
			t.Fatalf("the fixture does not hold %q; it cannot reproduce the incident",
				display+legacySeasonToken+" - #93")
		}

		// The state the old engine saw: the renamed row not yet minted.
		before := make([]string, 0, len(all))
		for _, n := range all {
			if n != legacyName(display, 93) {
				before = append(before, n)
			}
		}
		if !legacyWaveIsComplete(before, display, 93) {
			missing++
		}
	}

	if missing != 4 {
		t.Fatalf("the old check reported %d of 4 leagues missing; issue #217 needs 4", missing)
	}
	// Four "missing" leagues in a wave whose enrollment is still open is exactly
	// the condition that made the old engine re-mint the whole wave.
}

// The same fire, under the new identity. A fire that is already recorded cannot
// be claimed again, whatever the league is called.
func TestDifferential_TheNewIdentityRefusesTheSecondMint(t *testing.T) {
	s, suffix := censusStore(t)
	job := persistCensusJob(t, s, suffix, "Degen Summer")

	// The #93 fire, as the fixture recorded it.
	fire := leagueByName(t, "Degen Summer"+suffix+legacySeasonToken+" - #93").EnrollmentStart

	first, _, _, err := s.ScheduledJob().ClaimFire(
		t.Context(), job.ID, job.LastFireAt, fire, models.FireMinted, "backfilled from history")
	if err != nil {
		t.Fatalf("record the historical fire: %v", err)
	}
	if first == nil || first.Status != models.FireMinted {
		t.Fatalf("first claim = %+v, want a minted row", first)
	}

	// A re-plan reaches the same fire. Under the old identity this is where the
	// second mint happened, because the rendered name did not match.
	again, index, _, err := s.ScheduledJob().ClaimFire(
		t.Context(), job.ID, &fire, fire, models.FireClaimed, "")
	if err != nil {
		t.Fatalf("second claim: %v", err)
	}
	if again == nil {
		t.Fatal("second claim returned nil; the caller cannot tell the fire is decided")
	}
	if again.Status != models.FireMinted {
		t.Fatalf("second claim status = %q, want minted so the caller sends nothing", again.Status)
	}
	if index != 0 {
		t.Errorf("second claim returned index %d, want 0: a refused claim must burn no number", index)
	}
}
