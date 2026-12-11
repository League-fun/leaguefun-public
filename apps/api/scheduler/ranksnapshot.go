package main

import (
	"context"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// The global rank snapshot (docs/DECISIONS.md #61 C1) decides what the
// leaderboard's rank-change arrow
// means: "since yesterday".
//
// The period is a day, not an hour, because `users.xp` changes mostly when a
// league resolves: FinalizeLeague and the paid-league bar that follows it. An
// hourly arrow would sit at zero for hours and then jump. A day contains a
// wave's worth of finalizations and still describes something recent.
//
// This is not a rank history. It captures one previous value per user; see
// models.User.PreviousGlobalRank for why a per-period table was rejected.

// rankSnapshotPeriod is what "previously" means to a player: the arrow compares
// now against the last snapshot, and that snapshot is at most this old.
const rankSnapshotPeriod = 24 * time.Hour

// rankSnapshotTick is how often the scheduler asks whether a snapshot is due,
// far shorter than the period itself.
//
// A ticker cannot measure a day, because it resets on every deploy: a 24-hour
// ticker on a service that restarts twice a day fires at the wrong moment, and
// one that fired on every restart would shrink the period to "since the last
// deploy". Asking hourly and letting SnapshotGlobalRanks compare against
// MAX(rank_snapshot_at) makes the period survive restarts, at the cost of one
// aggregate per hour when the answer is no.
const rankSnapshotTick = time.Hour

// runGlobalRankSnapshot captures every user's current global rank as their
// previous rank, if the last capture is older than rankSnapshotPeriod.
//
// Best-effort: a failure is logged and the next tick retries. A missed run makes
// the arrow describe a slightly longer period than a day.
func runGlobalRankSnapshot(s store.Store) {
	ctx := context.Background()

	written, err := s.User().SnapshotGlobalRanks(ctx, time.Now(), rankSnapshotPeriod)
	if err != nil {
		logErrorf("Global rank snapshot failed: %v\n", err)
		return
	}
	if written == 0 {
		// Asked, not due — the common outcome, 23 times a day. Not logged.
		return
	}
	logf("Global rank snapshot: captured %d ranks\n", written)
}
