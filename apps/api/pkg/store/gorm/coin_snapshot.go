package gormstore

import (
	"context"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormCoinSnapshotRepo struct {
	db *gorm.DB
}

func (r *gormCoinSnapshotRepo) CreateBulk(ctx context.Context, snapshots []models.CoinSnapshot) error {
	return r.db.
		WithContext(ctx).
		Create(snapshots).
		Error
}

func (r *gormCoinSnapshotRepo) CreateBulkIfAbsent(ctx context.Context, snapshots []models.CoinSnapshot) error {
	return r.db.
		WithContext(ctx).
		Clauses(clause.OnConflict{DoNothing: true}).
		Create(snapshots).
		Error
}

// coinIDStrings converts the id list for a text[] bind. models.CoinID is a
// string kind, but a []models.CoinID does not satisfy the array encoder.
func coinIDStrings(coinIDs []models.CoinID) []string {
	out := make([]string, len(coinIDs))
	for i, id := range coinIDs {
		out[i] = string(id)
	}
	return out
}

// GetLatestByCoins returns the most recent snapshot for each coin.
//
// One index lookup per coin, through a LATERAL subquery, rather than
// DISTINCT ON over the whole filtered set. The distinction is the difference
// between a cost that follows the NUMBER OF COINS asked for and one that
// follows how many rows those coins have.
//
// DISTINCT ON reads every row of every requested coin in index order and keeps
// the first of each. Measured on the test box at 200 ids: 2,640,788 rows read
// to return 200, in 6,889ms. The same ids through this shape read one row per
// coin in 3.2ms. idx_coin_snapshots_coin_time (db/migrations/030) serves both;
// only this one stops at LIMIT 1.
//
// That matters because the row count per coin is not bounded by the 30-day
// retention. DeleteUnreferenced keeps any row still inside a league's scoring
// window, so a table with long-running leagues holds far more per coin, and
// the old shape degraded with it.
func (r *gormCoinSnapshotRepo) GetLatestByCoins(ctx context.Context, coinIDs []models.CoinID) (map[models.CoinID]models.CoinSnapshot, error) {
	if len(coinIDs) == 0 {
		return make(map[models.CoinID]models.CoinSnapshot), nil
	}

	var snapshots []models.CoinSnapshot

	err := r.db.
		WithContext(ctx).
		Raw(`
			SELECT s.coin_id, s.coin_value, s.time
			FROM unnest(?::text[]) AS c(coin_id)
			CROSS JOIN LATERAL (
				SELECT cs.coin_id, cs.coin_value, cs.time
				FROM coin_snapshots cs
				WHERE cs.coin_id = c.coin_id
				ORDER BY cs.time DESC
				LIMIT 1
			) s
		`, pgarray.StringArray(coinIDStrings(coinIDs))).
		Scan(&snapshots).
		Error

	if err != nil {
		return nil, err
	}

	out := make(map[models.CoinID]models.CoinSnapshot)
	for _, s := range snapshots {
		out[s.CoinID] = s
	}

	return out, nil
}

// GetHourlySeriesSince returns the last snapshot inside each clock hour, per
// coin, oldest first. See the CoinSnapshotRepo doc comment for the contract.
//
// The bucketing is DISTINCT ON (coin_id, hour) rather than a group-and-average:
// an hourly close is a price that existed, while a mean of six ticks is a price
// that never did, and the last point of this series has to agree with the
// current price the same response carries.
//
// Served by idx_coin_snapshots_coin_time (db/migrations/030): equality on
// coin_id, then a bounded range on time, in the index's own order. The primary
// key (time, coin_id) cannot serve it — it leads with time, so a coin_id filter
// scans the whole retention window. coin_snapshot_index_test.go EXPLAINs this
// query and fails when the planner stops choosing the index.
func (r *gormCoinSnapshotRepo) GetHourlySeriesSince(ctx context.Context, coinIDs []models.CoinID, since time.Time) (map[models.CoinID][]models.CoinSnapshot, error) {
	if len(coinIDs) == 0 {
		return make(map[models.CoinID][]models.CoinSnapshot), nil
	}

	var snapshots []models.CoinSnapshot

	err := r.db.
		WithContext(ctx).
		Select("DISTINCT ON (coin_id, date_trunc('hour', time)) *").
		Where("coin_id IN ?", coinIDs).
		Where("time >= ?", since).
		// Postgres requires DISTINCT ON's expressions to lead ORDER BY. The
		// trailing `time DESC` is what picks the close rather than the open, and
		// the leading two are what put each coin's points in chronological order.
		Order("coin_id, date_trunc('hour', time), time DESC").
		Find(&snapshots).
		Error

	if err != nil {
		return nil, err
	}

	out := make(map[models.CoinID][]models.CoinSnapshot)
	for _, s := range snapshots {
		out[s.CoinID] = append(out[s.CoinID], s)
	}

	return out, nil
}

// DeleteUnreferenced removes coin_snapshots rows that no league's scoring can
// ever read again. See the CoinSnapshotRepo.DeleteUnreferenced doc comment for
// the full predicate and the proof that it is scoring-safe.
//
// The statement deletes only inside the gaps between each coin's league
// windows, so it never reads a row that a window keeps. A row-by-row NOT EXISTS
// re-reads every kept row against every league's coin array on each run, and
// kept rows grow without bound. The gaps are probed through
// idx_coin_snapshots_coin_time, so the cost follows the number of windows.
//
// Each coin's windows are closed ranges, merged by range_agg. Its gaps are the
// open ranges of their complement, so a coin with no window is one gap from
// -infinity to infinity. tstzrange raises an error on a window whose start is
// after its end; leagues_check (start_time < end_time) rules that out.
func (r *gormCoinSnapshotRepo) DeleteUnreferenced(ctx context.Context, cutoff time.Time, baselineMargin time.Duration) (int64, error) {
	marginInterval := fmt.Sprintf("%d seconds", int64(baselineMargin.Seconds()))

	// The coins CTE lists each coin through the index, one probe per coin.
	res := r.db.
		WithContext(ctx).
		Exec(`
			WITH RECURSIVE coins(coin_id) AS (
			    (SELECT coin_id FROM coin_snapshots ORDER BY coin_id LIMIT 1)
			    UNION ALL
			    SELECT (SELECT cs.coin_id FROM coin_snapshots cs
			            WHERE cs.coin_id > coins.coin_id ORDER BY cs.coin_id LIMIT 1)
			    FROM coins WHERE coins.coin_id IS NOT NULL
			),
			kept AS (
			    SELECT c.coin_id, range_agg(tstzrange(l.start_time - (?::interval), l.end_time, '[]')) AS windows
			    FROM leagues l CROSS JOIN LATERAL unnest(l.supported_coins) AS c(coin_id)
			    GROUP BY c.coin_id
			),
			gaps AS (
			    SELECT k.coin_id, unnest('{(,)}'::tstzmultirange - coalesce(w.windows, '{}')) AS gap
			    FROM coins k LEFT JOIN kept w USING (coin_id)
			)
			DELETE FROM coin_snapshots cs
			USING gaps g
			WHERE cs.coin_id = g.coin_id
			  AND cs.time > coalesce(lower(g.gap), '-infinity')
			  AND cs.time < coalesce(upper(g.gap), 'infinity')
			  AND cs.time < ?
		`, marginInterval, cutoff)

	if res.Error != nil {
		return 0, res.Error
	}
	return res.RowsAffected, nil
}

// GetClosestAtOrBefore returns the latest snapshot for each coin at or before
// targetTime — the scoring baseline.
//
// Same LATERAL shape as GetLatestByCoins, and for the same reason. This one was
// the worse of the two under DISTINCT ON: the `time <= target` bound has no
// floor, so every row a coin has ever kept before that instant was read and
// discarded. Measured on the test box at 200 ids: 2,621,504 rows read to return
// 199, in 6,544ms.
func (r *gormCoinSnapshotRepo) GetClosestAtOrBefore(ctx context.Context, coinIDs []models.CoinID, targetTime time.Time) (map[models.CoinID]models.CoinSnapshot, error) {
	if len(coinIDs) == 0 {
		return make(map[models.CoinID]models.CoinSnapshot), nil
	}

	var snapshots []models.CoinSnapshot

	err := r.db.
		WithContext(ctx).
		Raw(`
			SELECT s.coin_id, s.coin_value, s.time
			FROM unnest(?::text[]) AS c(coin_id)
			CROSS JOIN LATERAL (
				SELECT cs.coin_id, cs.coin_value, cs.time
				FROM coin_snapshots cs
				WHERE cs.coin_id = c.coin_id AND cs.time <= ?
				ORDER BY cs.time DESC
				LIMIT 1
			) s
		`, pgarray.StringArray(coinIDStrings(coinIDs)), targetTime).
		Scan(&snapshots).
		Error

	if err != nil {
		return nil, err
	}

	out := make(map[models.CoinID]models.CoinSnapshot)
	for _, s := range snapshots {
		out[s.CoinID] = s
	}

	return out, nil
}
