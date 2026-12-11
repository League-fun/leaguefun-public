package main

import (
	"context"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// coin_snapshots grows without bound: the snapshot tick writes a row per
// snapshotted coin every 10 minutes. Scoring reads snapshots only through
// GetClosestAtOrBefore at a league's StartTime, its rounds' match_times (all at
// or before EndTime) and its EndTime. Everything else feeds the live current
// strength view and is dead once no league's scoring window covers it.
// runSnapshotCleanup deletes those rows.
//
// See store.CoinSnapshotRepo.DeleteUnreferenced for the predicate and its proof.
const (
	// snapshotRetention is a recency floor: a row newer than (now - this) is
	// never deleted, whatever the league-window predicate says. It protects
	// in-flight snapshotting and the live current-strength view, and absorbs
	// clock skew. The league-window logic is what makes deletion correct. A
	// scheduled league's duration is its own schedule's column, 72h on the
	// longest one production runs, well inside this floor; anything longer
	// survives through the window predicate instead.
	snapshotRetention = 30 * 24 * time.Hour

	// snapshotBaselineMargin extends each league's protected window backward from
	// its StartTime, so the pre-start baseline row — the closest one at or before
	// StartTime, up to one 10-minute tick older — is never deleted. The margin
	// also absorbs scheduler downtime between ticks.
	snapshotBaselineMargin = 2 * time.Hour

	// snapshotCleanupInterval is how often the cleanup tick fires. The data grows
	// by one row per coin per 10 minutes and deletion is cheap.
	snapshotCleanupInterval = 1 * time.Hour
)

// snapshotCleanupCutoff returns the recency floor: a snapshot strictly older
// than this is a deletion candidate, subject to the store's league-window
// predicate. Pure, for deterministic testing.
func snapshotCleanupCutoff(now time.Time, retention time.Duration) time.Time {
	return now.Add(-retention)
}

// runSnapshotCleanup deletes coin_snapshots rows no league's scoring can read
// again and logs the deleted count.
func runSnapshotCleanup(s store.Store) {
	cutoff := snapshotCleanupCutoff(time.Now(), snapshotRetention)

	deleted, err := s.CoinSnapshot().DeleteUnreferenced(context.Background(), cutoff, snapshotBaselineMargin)
	if err != nil {
		logf("Snapshot cleanup: error deleting unreferenced snapshots: %v\n", err)
		return
	}

	if deleted > 0 {
		logf("Snapshot cleanup: deleted %d unreferenced coin_snapshots rows (older than %s, outside every league scoring window)\n", deleted, cutoff.Format(time.RFC3339))
	} else {
		logln("Snapshot cleanup: no unreferenced coin_snapshots rows to delete this tick")
	}
}
