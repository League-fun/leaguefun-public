package schedule

import (
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
)

// waveNamespace scopes every derived wave id. It is fixed so a retry
// computes the same id, and it is unique to this use so no other
// uuidv5 value can collide with a wave.
var waveNamespace = uuid.MustParse("e23bc547-8666-47c8-aa47-7f551d16c99a")

// LeagueWave is the raw wave assigned to a league. A Discord-gated, unlisted,
// or excluded schedule mints leagues without one, so they count for no streak
// and send no streak reminder, even on a wave key that a public schedule
// shares (docs/DECISIONS.md 2026-10-25, row 11).
func LeagueWave(job models.ScheduledJob, waveID uuid.UUID) *uuid.UUID {
	if job.DiscordGuildID != nil || job.Unlisted || job.ExcludedFromWaves() {
		return nil
	}
	return &waveID
}

// WaveID groups fires that belong to one wave. Streaks count consecutive waves
// (docs/WHITEPAPER.md section 5.2), and with one schedule per league nothing
// else groups them.
//
// It is derived, not stored: leagues.wave_id has no table behind it, and its
// only readers are GROUP BY wave_id in ListWavesAfterEnrollmentStart and
// DISTINCT l.wave_id in ListConfirmedJoinedWaveIDs.
//
// Two jobs whose fires straddle a window boundary land in different waves. The
// operator owns WaveWindowNs and the admin list shows the computed wave for
// every job's next fire, so the straddle is visible before it matters.
func WaveID(job models.ScheduledJob, fireAt time.Time) uuid.UUID {
	return uuid.NewSHA1(waveNamespace,
		fmt.Appendf(nil, "%s:%d", job.WaveKey, waveBucket(job, fireAt)))
}

// waveBucket numbers the wave a fire belongs to.
//
// An interval job buckets on its own fire index, NOT on elapsed unix time. The
// imported stagger puts one slot per wave at T, T+36h, T+72h under a 108-hour
// window, and an epoch-aligned bucket groups those three only when
// (T - epoch) mod 108h < 36h. A live anchor anywhere in the other 72 hours
// splits every wave, and WalkStreak groups by wave_id, so joining one slot
// would stop counting as joining the wave.
func waveBucket(job models.ScheduledJob, fireAt time.Time) int64 {
	if job.Kind == models.KindInterval && job.AnchorAt != nil && job.IntervalNs != nil {
		// The import gives every slot the same period and its own anchor, so the
		// fire index IS the wave number and it matches across slots.
		return floorDiv(int64(fireAt.Sub(*job.AnchorAt)), *job.IntervalNs)
	}
	return floorDiv(fireAt.UnixNano(), job.WaveWindowNs)
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}
