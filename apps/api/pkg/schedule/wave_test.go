package schedule

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func waveJob(key string, window time.Duration) models.ScheduledJob {
	return models.ScheduledJob{WaveKey: key, WaveWindowNs: int64(window), EntryFeeCents: 100}
}

// staggerJob builds one imported slot exactly as Import does: the slot's own
// anchor, and the whole wave period as its interval. Slot N fires once per wave,
// N * step after slot 0.
func staggerJob(key string, origin time.Time, period time.Duration, slot int, step time.Duration) models.ScheduledJob {
	anchor := origin.Add(time.Duration(slot) * step)
	interval := int64(period)
	return models.ScheduledJob{
		Kind: models.KindInterval, AnchorAt: &anchor, IntervalNs: &interval,
		WaveKey: key, WaveWindowNs: int64(period),
	}
}

// Streaks count consecutive waves, not consecutive leagues, so two jobs firing
// at different hours of the same day must share one wave id.
func TestWaveID_TwoJobsInOneWindowShareAWave(t *testing.T) {
	a := WaveID(waveJob("daily", 24*time.Hour), time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC))
	b := WaveID(waveJob("daily", 24*time.Hour), time.Date(2026, 9, 10, 14, 0, 0, 0, time.UTC))
	if a != b {
		t.Fatalf("same key and window gave two waves: %s and %s", a, b)
	}
}

func TestWaveID_TheNextWindowIsANewWave(t *testing.T) {
	a := WaveID(waveJob("daily", 24*time.Hour), time.Date(2026, 9, 10, 14, 0, 0, 0, time.UTC))
	b := WaveID(waveJob("daily", 24*time.Hour), time.Date(2026, 9, 11, 2, 0, 0, 0, time.UTC))
	if a == b {
		t.Fatal("the next window reused the previous wave id")
	}
}

func TestWaveID_DifferentKeysNeverCollide(t *testing.T) {
	at := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	if WaveID(waveJob("daily", 24*time.Hour), at) == WaveID(waveJob("flash", 24*time.Hour), at) {
		t.Fatal("two wave keys produced one wave id")
	}
}

// The origin that breaks an epoch-aligned bucket. Three staggered slots at T,
// T+36h and T+72h under a 108-hour window must be one wave whatever T is.
func TestWaveID_AStaggeredWaveGroupsAtAnyOrigin(t *testing.T) {
	for _, origin := range []time.Time{
		time.Date(2026, 8, 5, 2, 0, 0, 0, time.UTC),
		time.Date(2026, 9, 9, 2, 31, 55, 0, time.UTC),
		time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
	} {
		slot0 := staggerJob("daily", origin, 108*time.Hour, 0, 36*time.Hour)
		slot1 := staggerJob("daily", origin, 108*time.Hour, 1, 36*time.Hour)
		slot2 := staggerJob("daily", origin, 108*time.Hour, 2, 36*time.Hour)

		a := WaveID(slot0, origin)
		b := WaveID(slot1, origin.Add(36*time.Hour))
		c := WaveID(slot2, origin.Add(72*time.Hour))
		if a != b || b != c {
			t.Errorf("origin %s split one wave into %s, %s, %s", origin, a, b, c)
		}

		// The next wave is a different wave, at every origin.
		if WaveID(slot0, origin.Add(108*time.Hour)) == a {
			t.Errorf("origin %s reused the wave id one period later", origin)
		}
	}
}

func TestWaveID_IsDeterministic(t *testing.T) {
	at := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	// Two separately built jobs, so this measures the derivation rather than one
	// value compared with itself.
	first := WaveID(waveJob("daily", 24*time.Hour), at)
	second := WaveID(waveJob("daily", 24*time.Hour), at)
	if first != second {
		t.Fatalf("WaveID gave %s then %s; a retry would split a wave", first, second)
	}
}

func TestLeagueWave_GatedAndUnlistedJobsHaveNoWave(t *testing.T) {
	at := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	public := waveJob("default", 24*time.Hour)
	raw := WaveID(public, at)
	if got := LeagueWave(public, raw); got == nil || *got != raw {
		t.Fatalf("public job wave = %v, want %s", got, raw)
	}

	guild := "123456789012345678"
	gated := public
	gated.DiscordGuildID = &guild
	if got := LeagueWave(gated, WaveID(gated, at)); got != nil {
		t.Fatalf("gated job on a shared key has wave %s, want nil", *got)
	}

	unlisted := public
	unlisted.Unlisted = true
	if got := LeagueWave(unlisted, WaveID(unlisted, at)); got != nil {
		t.Fatalf("unlisted job on a shared key has wave %s, want nil", *got)
	}
}

func TestLeagueWave_ExcludedJobHasNoWave(t *testing.T) {
	job := waveJob("daily", 24*time.Hour)
	at := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	raw := WaveID(job, at)
	if got := LeagueWave(job, raw); got == nil || *got != raw {
		t.Fatalf("included job wave = %v, want %s", got, WaveID(job, at))
	}

	job.ExcludeFromWaves = true
	if got := LeagueWave(job, raw); got != nil {
		t.Fatalf("excluded job wave = %s, want nil", *got)
	}
}

// A free league counts for no streak (docs/DECISIONS.md, 2026-11-20), so a
// free schedule writes no wave even when the operator did not exclude it.
func TestLeagueWave_FreeJobHasNoWave(t *testing.T) {
	job := waveJob("daily", 24*time.Hour)
	job.EntryFeeCents = 0
	at := time.Date(2026, 9, 10, 2, 0, 0, 0, time.UTC)
	if got := LeagueWave(job, WaveID(job, at)); got != nil {
		t.Fatalf("free job wave = %s, want nil", *got)
	}
	if got := WaveFamilyConflict(job, []models.ScheduledJob{job, waveJob("daily", 48*time.Hour)}); got != nil {
		t.Fatalf("free job conflicts = %v, want none: it is in no family", got)
	}
}
