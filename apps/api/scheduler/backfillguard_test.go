package main

import (
	"context"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The claim that issue #217's whole design rests on: what refuses a replay is
// the unique index over `(job_id, fire_at)`, NOT the cursor.
//
// The distinction is not academic, and it is the reason the backfill exists.
// A cursor is a convention — one operator edit, one restored backup, one
// hand-written UPDATE and it walks backwards over live leagues. The design's
// §5.5 argues that stamping history with `minted` fire rows is what makes the
// database enforce the property instead of the process.
//
// Every other test of this reads row state AFTER a replay, which passes whether
// the cursor or the index did the refusing. These count what reached the chain,
// against fire rows written the way the MIGRATION writes them: `minted`, with
// no claim behind them and no cursor that ever passed over them.

func TestBackfill_ARewoundCursorReachesTheChainZeroTimes(t *testing.T) {
	s, db, job, due := engineFixture(t)

	// History, as the migration leaves it: the fire this job already ran,
	// recorded `minted` with nothing having claimed it in this process.
	past := []time.Time{
		due.Add(-3 * time.Duration(*job.IntervalNs)),
		due.Add(-2 * time.Duration(*job.IntervalNs)),
		due.Add(-1 * time.Duration(*job.IntervalNs)),
	}
	for _, at := range past {
		if err := db.Create(&models.ScheduledJobFire{
			JobID: job.ID, FireAt: at, Status: models.FireMinted,
			Reason: "backfilled by 028",
		}).Error; err != nil {
			t.Fatalf("seed backfilled fire %s: %v", at, err)
		}
	}

	// The cursor rewound to before every one of those fires — a restored
	// backup, or an operator's UPDATE.
	rewound := past[0].Add(-time.Duration(*job.IntervalNs))
	if err := db.Model(&models.ScheduledJob{}).Where("id = ?", job.ID).
		Update("last_fire_at", rewound).Error; err != nil {
		t.Fatalf("rewind cursor: %v", err)
	}

	// Tick at a moment when every backfilled fire's enrollment window has long
	// closed, so nothing about them is mintable except through a replay.
	var sent []plannedMint
	deps := engineFor(s, past[2].Add(time.Duration(job.EnrollmentDurationNs)+time.Hour), &sent)
	if err := runScheduleEngine(context.Background(), deps); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}

	// Zero chain calls for any fire history already holds.
	for _, m := range sent {
		for _, at := range past {
			if m.fire.FireAt.Equal(at) {
				t.Errorf("the engine sent a mint for %s, which the backfill records as minted",
					at.Format(time.RFC3339))
			}
		}
	}

	// And every backfilled row is untouched: still minted, still carrying the
	// migration's reason rather than a fresh claim's.
	for _, at := range past {
		var f models.ScheduledJobFire
		if err := db.First(&f, "job_id = ? AND fire_at = ?", job.ID, at).Error; err != nil {
			t.Fatalf("read fire %s: %v", at, err)
		}
		if f.Status != models.FireMinted {
			t.Errorf("fire %s is %q; the replay rewrote history", at.Format(time.RFC3339), f.Status)
		}
		if f.Reason != "backfilled by 028" {
			t.Errorf("fire %s reason = %q; the replay claimed it", at.Format(time.RFC3339), f.Reason)
		}
	}
}

// The same rewind, with the cursor's own guard removed from the picture: the
// index refuses even when the cursor says the fire is due.
//
// This is the test that distinguishes the two mechanisms. It walks the engine
// onto a single backfilled fire, so the cursor is no help at all, and asserts
// the counter does not move — a burned "#N" would mean the claim went through
// and only the name saved us.
func TestBackfill_TheIndexRefusesAndTheCounterDoesNotMove(t *testing.T) {
	s, db, job, due := engineFixture(t)

	// One backfilled fire, exactly where this job's next fire lands.
	if err := db.Create(&models.ScheduledJobFire{
		JobID: job.ID, FireAt: due, Status: models.FireMinted,
		Reason: "backfilled by 028",
	}).Error; err != nil {
		t.Fatalf("seed backfilled fire: %v", err)
	}

	var before models.ScheduledJob
	if err := db.First(&before, "id = ?", job.ID).Error; err != nil {
		t.Fatalf("read job: %v", err)
	}

	var sent []plannedMint
	if err := runScheduleEngine(context.Background(),
		engineFor(s, due.Add(time.Minute), &sent)); err != nil {
		t.Fatalf("runScheduleEngine: %v", err)
	}

	if len(sent) != 0 {
		t.Errorf("the engine sent %d mint(s) for a fire the backfill already recorded", len(sent))
	}

	var after models.ScheduledJob
	if err := db.First(&after, "id = ?", job.ID).Error; err != nil {
		t.Fatalf("read job: %v", err)
	}
	if after.NextIndex != before.NextIndex {
		t.Errorf("next_index moved %d -> %d; the claim went through and only the name refused it",
			before.NextIndex, after.NextIndex)
	}
	// The cursor still advances, because a refused fire is a decided fire and
	// parking the cursor is what wedged revision 1.
	if after.LastFireAt == nil || !after.LastFireAt.Equal(due) {
		t.Errorf("cursor = %v, want %s: a decided fire must advance it", after.LastFireAt, due)
	}
}

// A mint whose WaitMined timed out leaves its fire `claimed`, deliberately: the
// transaction may still mine and no other outcome is honest at that moment.
//
// The hole was that nothing settled it when the transaction DID mine.
// `claimed` is the one status with no way out — retryFailedFires steps past it
// and ClaimForManualMint refuses it as on-the-wire — so the fire stayed claimed
// forever and the league could not even be minted by hand.
func TestConfirm_SettlesAFireLeftClaimedByAnIndeterminateMint(t *testing.T) {
	s, db, job, due := engineFixture(t)

	// The row createOneTier leaves behind when WaitMined times out.
	if err := db.Create(&models.ScheduledJobFire{
		JobID: job.ID, FireAt: due, Status: models.FireClaimed,
		Reason: "mint in flight",
	}).Error; err != nil {
		t.Fatalf("seed claimed fire: %v", err)
	}

	// The transaction mined after all, and the league confirmed.
	league := models.League{
		Name:            "Degen Summer - #1",
		EnrollmentStart: due,
		EnrollmentEnd:   due.Add(time.Duration(job.EnrollmentDurationNs)),
		StartTime:       due.Add(time.Duration(job.EnrollmentDurationNs)),
		EndTime:         due.Add(time.Duration(job.EnrollmentDurationNs + job.LeagueDurationNs)),
		EntryFee:        500,
		SupportedCoins:  []string{"bitcoin", "ethereum", "solana"},
		LeagueType:      "scheduled",
		PrizePool:       "0",
		ScheduleJobID:   &job.ID,
		ScheduledFireAt: &due,
		DeploymentID:    reviewedLocalDeployment,
	}
	if err := db.Create(&league).Error; err != nil {
		t.Fatalf("seed league: %v", err)
	}

	settleFireForLeague(context.Background(), s, league)

	if got := fireStatus(t, db, job.ID, due); got != models.FireMinted {
		t.Errorf("fire status = %q, want minted: a claimed row has no other way out", got)
	}

	// Idempotent: the live subscription and the catch-up scan both reach the
	// confirmation path for one league.
	settleFireForLeague(context.Background(), s, league)
	if got := fireStatus(t, db, job.ID, due); got != models.FireMinted {
		t.Errorf("second settle left %q", got)
	}
}

// A league with no schedule identity — every custom league, and everything the
// wave planner minted — has no fire to settle, and must not blow up here.
func TestConfirm_ALeagueWithNoScheduleIdentitySettlesNothing(t *testing.T) {
	s, _, _, _ := engineFixture(t)
	settleFireForLeague(context.Background(), s, models.League{Name: "a custom league"})
}

// ── the soak must not cost the flip a calendar slot ─────────────────────────
