package schedule

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
)

func slotJob(name string, periodHours int, waveKey string) models.ScheduledJob {
	anchor := time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC)
	interval := int64(periodHours) * int64(time.Hour)
	return models.ScheduledJob{
		ID: uuid.New(), DisplayName: name, Kind: models.KindInterval,
		// Running by default: the guard ignores a paused schedule, because one
		// that mints nothing cannot disagree about a wave number.
		Enabled:  true,
		AnchorAt: &anchor, IntervalNs: &interval,
		WaveKey: waveKey, WaveWindowNs: interval,
		// A free schedule writes no wave, so a family needs a fee.
		EntryFeeCents: 100,
	}
}

// Production's shape: three slots, one period, one key. Their anchors differ by
// design — that is the stagger — and that must not read as a conflict.
func TestWaveFamilyConflict_TheStaggeredSlotsAgree(t *testing.T) {
	a := slotJob("Degen Summer", 108, "default")
	b := slotJob("Moonshot League", 108, "default")
	c := slotJob("Send It Season", 108, "default")
	shifted := a.AnchorAt.Add(36 * time.Hour)
	b.AnchorAt = &shifted

	if got := WaveFamilyConflict(a, []models.ScheduledJob{a, b, c}); got != nil {
		t.Errorf("the staggered slots reported a conflict: %v", got)
	}
}

// The edit this exists to refuse: one job's period moved, so its fires
// re-bucket and it leaves the wave its siblings are still in.
func TestWaveFamilyConflict_ADifferentPeriodSplitsTheWave(t *testing.T) {
	a := slotJob("Degen Summer", 108, "default")
	b := slotJob("Moonshot League", 108, "default")
	edited := a
	newInterval := int64(72) * int64(time.Hour)
	edited.IntervalNs = &newInterval

	got := WaveFamilyConflict(edited, []models.ScheduledJob{a, b})
	if len(got) != 1 || got[0] != "Moonshot League" {
		t.Errorf("conflicts = %v, want exactly [Moonshot League]", got)
	}
}

// A different key is a different wave by definition, so a different period
// there is not a conflict — it is what Flash League is.
func TestWaveFamilyConflict_AnotherKeyIsNeverAConflict(t *testing.T) {
	a := slotJob("Degen Summer", 108, "default")
	flash := slotJob("Flash League", 24, "flash")

	if got := WaveFamilyConflict(flash, []models.ScheduledJob{a, flash}); got != nil {
		t.Errorf("a separate wave key reported a conflict: %v", got)
	}
}

func TestWaveFamilyConflict_AJobAloneUnderItsKeyIsSafe(t *testing.T) {
	only := slotJob("Solo", 24, "solo")
	if got := WaveFamilyConflict(only, []models.ScheduledJob{only}); got != nil {
		t.Errorf("a job alone under its key reported %v", got)
	}
}

// A cron job has no period; its bucket comes from wave_window_ns. The rule has
// to read that number instead, or a cron job could be edited into a split with
// nothing reporting it.
func TestWaveFamilyConflict_ACronJobIsJudgedOnItsWaveWindow(t *testing.T) {
	daily := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Daily", Kind: models.KindCron,
		EntryFeeCents: 100,
		WaveKey:       "cron", WaveWindowNs: int64(24 * time.Hour),
	}
	other := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Daily Twin", Kind: models.KindCron,
		Enabled: true, EntryFeeCents: 100,
		WaveKey: "cron", WaveWindowNs: int64(12 * time.Hour),
	}
	got := WaveFamilyConflict(daily, []models.ScheduledJob{daily, other})
	if len(got) != 1 || got[0] != "Daily Twin" {
		t.Errorf("conflicts = %v, want [Daily Twin]", got)
	}
}

// ── the anchor, which the first version of the rule called "free" ───────────

// The reachable split, and the one a period check cannot see: move an anchor by
// a whole period and every fire time is byte-identical. The job's nth fire is
// then the wave its siblings reach one period later, so the two are never in a
// wave together again.
func TestWaveFamilyConflict_AnAnchorMovedByAWholePeriodSplitsTheWave(t *testing.T) {
	a := slotJob("Degen Summer", 108, "default")
	b := slotJob("Moonshot League", 108, "default")

	edited := a
	moved := a.AnchorAt.Add(-108 * time.Hour)
	edited.AnchorAt = &moved

	got := WaveFamilyConflict(edited, []models.ScheduledJob{a, b})
	if len(got) != 1 || got[0] != "Moonshot League" {
		t.Errorf("conflicts = %v, want [Moonshot League]: the fires did not move, the wave did", got)
	}
}

// A lagged job out of the migration is the same case without an edit. 028
// anchors each name on its own latest enrollment_start, so a name that stopped
// running a wave ago arrives a whole period behind its siblings. Re-enabling it
// is what the deploy's seed comment invites, and it must be told.
func TestWaveFamilyConflict_AJobAWaveBehindIsNotInTheFamily(t *testing.T) {
	live := slotJob("Degen Summer", 108, "default")
	lagged := slotJob("Free Money", 108, "default")
	behind := live.AnchorAt.Add(-108 * time.Hour)
	lagged.AnchorAt = &behind

	if got := WaveFamilyConflict(lagged, []models.ScheduledJob{live, lagged}); len(got) != 1 {
		t.Errorf("conflicts = %v, want the live slot: Free Money is a whole wave behind", got)
	}
}

// The stagger itself must keep passing at every offset inside one period,
// including the boundary values.
func TestWaveFamilyConflict_AnyOffsetInsideOnePeriodIsTheStagger(t *testing.T) {
	base := slotJob("Degen Summer", 108, "default")
	for _, offset := range []time.Duration{
		0, time.Second, 36 * time.Hour, 72 * time.Hour,
		108*time.Hour - time.Nanosecond,
	} {
		other := slotJob("Moonshot League", 108, "default")
		at := base.AnchorAt.Add(offset)
		other.AnchorAt = &at
		if got := WaveFamilyConflict(base, []models.ScheduledJob{base, other}); got != nil {
			t.Errorf("offset %s reported a conflict: %v", offset, got)
		}
	}
	// And one nanosecond past a period is a different wave.
	other := slotJob("Moonshot League", 108, "default")
	at := base.AnchorAt.Add(108 * time.Hour)
	other.AnchorAt = &at
	if got := WaveFamilyConflict(base, []models.ScheduledJob{base, other}); len(got) != 1 {
		t.Errorf("a whole period apart reported %v, want a conflict", got)
	}
}

// The rule is symmetric: which of the two is the candidate cannot change the
// answer, or an operator could get the edit through by editing the other job.
func TestWaveFamilyConflict_TheRuleIsSymmetric(t *testing.T) {
	a := slotJob("Degen Summer", 108, "default")
	b := slotJob("Moonshot League", 108, "default")
	behind := a.AnchorAt.Add(-108 * time.Hour)
	b.AnchorAt = &behind

	all := []models.ScheduledJob{a, b}
	if len(WaveFamilyConflict(a, all)) != len(WaveFamilyConflict(b, all)) {
		t.Error("the conflict depends on which job is being edited")
	}
}

// A cron job and an interval job number their waves differently — one against
// the epoch, one against its own anchor — so an equal divisor proves nothing.
// Switching kind while keeping the number was the way past the old rule.
func TestWaveFamilyConflict_ACronJobNeverSharesAWaveWithAnIntervalJob(t *testing.T) {
	interval := slotJob("Degen Summer", 108, "default")
	cron := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Flash League", Kind: models.KindCron,
		Enabled: true, EntryFeeCents: 100,
		WaveKey: "default", WaveWindowNs: int64(108 * time.Hour),
	}

	if got := WaveFamilyConflict(cron, []models.ScheduledJob{interval, cron}); len(got) != 1 {
		t.Errorf("conflicts = %v, want the interval job: the two bucket differently", got)
	}
}

// ── leaving a family ────────────────────────────────────────────────────────

// Changing the key is how a job leaves its family, and the refusal message
// offers it as the remedy for a period change. It must therefore be reported
// too, or the guard is bypassed by making both edits at once.
func TestWaveFamilyLeft_RenamingTheKeyNamesWhoIsLeftBehind(t *testing.T) {
	stored := slotJob("Degen Summer", 108, "default")
	b := slotJob("Moonshot League", 108, "default")
	c := slotJob("Send It Season", 108, "default")

	candidate := stored
	candidate.WaveKey = "degen"

	got := WaveFamilyLeft(stored, candidate, []models.ScheduledJob{stored, b, c})
	if len(got) != 2 {
		t.Errorf("left = %v, want both siblings", got)
	}
}

func TestWaveFamilyLeft_KeepingTheKeyLeavesNobody(t *testing.T) {
	stored := slotJob("Degen Summer", 108, "default")
	b := slotJob("Moonshot League", 108, "default")
	if got := WaveFamilyLeft(stored, stored, []models.ScheduledJob{stored, b}); got != nil {
		t.Errorf("left = %v, want nil", got)
	}
}

// ── the migration's own rows must pass the guard ────────────────────────────

// 028 anchors each name on its own latest enrollment_start, so a name that
// stopped running sits a whole period behind the live slots. If every derived
// job also lands on one wave key, the guard is right to call that a split — and
// an operator then cannot edit a LIVE slot at all, because the refusal names
// jobs that are not going anywhere.
//
// Nothing asserted this, and the anchor rule that makes it bite was added in
// the same change as the guard.
func TestWaveFamily_TheMigrationsOwnRowsDoNotConflict(t *testing.T) {
	db, _ := migrationDB(t)
	runMigration(t, db)

	var jobs []models.ScheduledJob
	if err := db.Order("display_name").Find(&jobs).Error; err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs) < 2 {
		t.Fatalf("the census derived %d jobs, want several", len(jobs))
	}

	for _, job := range jobs {
		if conflicts := WaveFamilyConflict(job, jobs); len(conflicts) > 0 {
			t.Errorf("editing %s is refused against %v, straight out of the migration",
				job.DisplayName, conflicts)
		}
	}
}

// A paused schedule is in no wave: it mints nothing, so it cannot disagree with
// anybody about a wave number. Counting it makes the guard fire on schedules
// that are not going anywhere.
func TestWaveFamilyConflict_APausedJobIsNotInTheFamily(t *testing.T) {
	live := slotJob("Degen Summer", 108, "default")
	live.Enabled = true
	paused := slotJob("Free Money", 108, "default")
	paused.Enabled = false
	behind := live.AnchorAt.Add(-108 * time.Hour)
	paused.AnchorAt = &behind

	if got := WaveFamilyConflict(live, []models.ScheduledJob{live, paused}); got != nil {
		t.Errorf("conflicts = %v; a paused schedule mints nothing and is in no wave", got)
	}

	// Turning it on is exactly when it becomes a problem, and the guard has to
	// say so then.
	paused.Enabled = true
	if got := WaveFamilyConflict(paused, []models.ScheduledJob{live, paused}); len(got) != 1 {
		t.Errorf("conflicts = %v, want the live slot: enabling a lagged schedule splits the wave", got)
	}
}

func TestWaveFamilyConflict_AnExcludedCandidateIsNotInTheFamily(t *testing.T) {
	candidate := slotJob("XP Gate", 72, "default")
	candidate.ExcludeFromWaves = true
	sibling := slotJob("Degen Summer", 108, "default")

	if got := WaveFamilyConflict(candidate, []models.ScheduledJob{candidate, sibling}); got != nil {
		t.Errorf("conflicts = %v; an excluded candidate creates no wave", got)
	}
}

func TestWaveFamilyConflict_AnExcludedSiblingIsNotInTheFamily(t *testing.T) {
	candidate := slotJob("Degen Summer", 72, "default")
	sibling := slotJob("XP Gate", 108, "default")
	sibling.ExcludeFromWaves = true

	if got := WaveFamilyConflict(candidate, []models.ScheduledJob{candidate, sibling}); got != nil {
		t.Errorf("conflicts = %v; an excluded sibling creates no wave", got)
	}
}

func TestWaveFamilyLeft_AnExcludedCandidateLeavesNoFamily(t *testing.T) {
	stored := slotJob("XP Gate", 108, "default")
	candidate := stored
	candidate.WaveKey = "xp-gate"
	candidate.ExcludeFromWaves = true
	sibling := slotJob("Degen Summer", 108, "default")

	if got := WaveFamilyLeft(stored, candidate, []models.ScheduledJob{stored, sibling}); got != nil {
		t.Errorf("left = %v; an excluded candidate belongs to no wave family", got)
	}
}

func TestWaveFamilyLeft_DoesNotNameAnExcludedSibling(t *testing.T) {
	stored := slotJob("Degen Summer", 108, "default")
	candidate := stored
	candidate.WaveKey = "degen"
	excluded := slotJob("XP Gate", 108, "default")
	excluded.ExcludeFromWaves = true
	live := slotJob("Moonshot League", 108, "default")

	got := WaveFamilyLeft(stored, candidate, []models.ScheduledJob{stored, excluded, live})
	if len(got) != 1 || got[0] != "Moonshot League" {
		t.Errorf("left = %v, want exactly [Moonshot League]", got)
	}
}
