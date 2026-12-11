package schedule

import (
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// WaveFamilyConflict reports the jobs `candidate` would stop sharing a wave
// with, if it were saved as given.
//
// A wave is `wave_key` plus a bucket number. For an interval job the bucket is
// `floor((fire_at - anchor_at) / interval_ns)`, which for that job's own fires
// is just their ordinal — so two interval jobs agree on a wave only when three
// things hold:
//
//   - the same KIND. A cron job buckets on elapsed time against the epoch and
//     an interval job on its own fire ordinal. The two numbering schemes are
//     incomparable, so equal divisors prove nothing about them.
//   - the same PERIOD. Change one job's and its fires re-bucket.
//   - anchors WITHIN ONE PERIOD of each other. This is the one the first
//     version of this function got wrong, and it is the reachable case:
//     production's slots sit at T, T+36h and T+72h under a 108-hour period, so
//     each one's nth fire is bucket n and the three are contemporaneous. Move
//     one anchor by a whole period and every fire time is byte-identical, the
//     period is unchanged — and that job's nth fire is now the wave its
//     siblings reach one period LATER. It leaves the wave with nothing to see.
//
// `Free Money` is that case out of the migration rather than out of an edit:
// 028 anchors each job on its own name's latest `enrollment_start`, and a name
// that stopped running is a whole wave behind. Re-enabling it — which the
// deploy's seed comment explicitly invites — puts it in a wave of its own.
//
// The cost of a silent split is the streak: `badges.WalkStreak` groups by
// `leagues.wave_id` and terminates on the first closed wave a player did not
// join, so one misplaced league truncates the streak of everyone who did not
// join that single league.
//
// Returns nil when the candidate is alone under its key, which is always safe:
// a key with one job cannot disagree with anybody.
func WaveFamilyConflict(candidate models.ScheduledJob, all []models.ScheduledJob) []string {
	// An excluded schedule writes no wave_id, so it cannot split a wave.
	if candidate.ExcludedFromWaves() {
		return nil
	}
	var conflicts []string
	for _, other := range all {
		if other.ID == candidate.ID {
			continue
		}
		// A paused schedule mints nothing, so it cannot disagree with anybody
		// about a wave number. Counting it made the guard refuse an edit to a
		// LIVE slot, naming schedules that were not going anywhere — and 028
		// leaves every lagged name paused, so that was every census box.
		//
		// Enabling one is exactly when it becomes a problem, and the enable
		// path runs this guard for that reason.
		if !other.Enabled {
			continue
		}
		// Excluded siblings also write no wave_id and belong to no family.
		if other.ExcludedFromWaves() {
			continue
		}
		// The candidate's key AND the stored row's, so a job cannot leave its
		// family by renaming the key. The refusal message offers exactly that
		// as the remedy, and it has to be a deliberate act rather than a way
		// around the guard.
		if other.WaveKey != candidate.WaveKey {
			continue
		}
		if !sameWaveFamily(candidate, other) {
			conflicts = append(conflicts, other.DisplayName)
		}
	}
	return conflicts
}

// WaveFamilyLeft reports the jobs the candidate ABANDONS by moving to a new
// wave key: the jobs that shared its stored key and no longer will.
//
// Leaving a family is not always wrong — a short format wants its own key, and
// `waveBucket` divides by the job's own period, so two periods under one key
// would collide on bucket numbers at unrelated times. But it is never something
// to do by accident, and the guard that refuses a period change would otherwise
// be bypassed by changing the key in the same edit.
func WaveFamilyLeft(stored, candidate models.ScheduledJob, all []models.ScheduledJob) []string {
	// An excluded stored row had no family to leave. An excluded candidate
	// deliberately leaves every family by writing no wave_id.
	if stored.ExcludedFromWaves() || candidate.ExcludedFromWaves() ||
		stored.WaveKey == candidate.WaveKey {
		return nil
	}
	var left []string
	for _, other := range all {
		if other.ID == candidate.ID || other.ExcludedFromWaves() ||
			other.WaveKey != stored.WaveKey {
			continue
		}
		left = append(left, other.DisplayName)
	}
	return left
}

// sameWaveFamily reports whether two jobs under one key bucket their fires the
// same way.
func sameWaveFamily(a, b models.ScheduledJob) bool {
	if a.Kind != b.Kind {
		return false
	}
	if wavePeriodOf(a) != wavePeriodOf(b) {
		return false
	}
	if a.Kind != models.KindInterval {
		// Cron buckets against the epoch, so an equal window is the whole rule.
		return true
	}
	if a.AnchorAt == nil || b.AnchorAt == nil {
		// An interval job with no anchor cannot be planned at all; refusing it
		// here would hide that behind a wave message.
		return true
	}
	period := wavePeriodOf(a)
	if period <= 0 {
		return true
	}
	delta := b.AnchorAt.Sub(*a.AnchorAt).Nanoseconds()
	if delta < 0 {
		delta = -delta
	}
	return delta < period
}

// wavePeriodOf is the number waveBucket divides by for this job.
func wavePeriodOf(job models.ScheduledJob) int64 {
	if job.Kind == models.KindInterval && job.IntervalNs != nil {
		return *job.IntervalNs
	}
	return job.WaveWindowNs
}
