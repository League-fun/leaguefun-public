package gormstore_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"
)

// plannerVolumeRows is the filler this test writes before it asks the planner to
// choose. A seq scan over a near-empty table is the CHEAPER plan and Postgres is
// right to take it, so a free-choice assertion on 150 rows would assert the
// opposite of production's behavior. This many rows puts the index ahead by a
// margin no plan-cost jitter closes.
const plannerVolumeRows = 40000

// TestCoinSnapshotQueries_PlanThroughTheCoinTimeIndex_Integration asserts two
// different things about every coin_id-keyed read, because they fail
// differently: that idx_coin_snapshots_coin_time CAN serve the shape at all,
// and that the planner PICKS it when nothing is forced.
//
// Skipped unless TEST_COIN_DSN points at a migrated database.
func TestCoinSnapshotQueries_PlanThroughTheCoinTimeIndex_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_COIN_DSN")
	if dsn == "" {
		t.Skip("set TEST_COIN_DSN to run the coin-snapshot index test")
	}

	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	ctx := context.Background()

	prefix := fmt.Sprintf("idxtest-%d", time.Now().UnixNano())
	coin := func(n int) models.CoinID {
		return models.CoinID(fmt.Sprintf("%s-%d", prefix, n))
	}
	t.Cleanup(func() {
		if err := db.Exec("DELETE FROM coin_snapshots WHERE coin_id LIKE ?", prefix+"%").Error; err != nil {
			t.Errorf("cleanup: delete fixture rows: %v", err)
		}
	})

	now := time.Now().UTC()
	var rows []models.CoinSnapshot
	for c := 1; c <= 5; c++ {
		for tick := 0; tick < 30; tick++ {
			rows = append(rows, models.CoinSnapshot{
				Time:      now.Add(-time.Duration(tick) * 10 * time.Minute),
				CoinID:    coin(c),
				CoinValue: float64(tick),
			})
		}
	}
	if err := st.CoinSnapshot().CreateBulk(ctx, rows); err != nil {
		t.Fatalf("CreateBulk: %v", err)
	}
	seedPlannerVolume(t, db, prefix, now)

	ids := []models.CoinID{coin(1), coin(2), coin(3)}

	latest, err := st.CoinSnapshot().GetLatestByCoins(ctx, ids)
	if err != nil {
		t.Fatalf("GetLatestByCoins: %v", err)
	}
	for _, id := range ids {
		if got := latest[id].CoinValue; got != 0 {
			t.Errorf("GetLatestByCoins(%s).CoinValue = %v, want 0", id, got)
		}
	}

	target := now.Add(-2 * time.Hour)
	before, err := st.CoinSnapshot().GetClosestAtOrBefore(ctx, ids, target)
	if err != nil {
		t.Fatalf("GetClosestAtOrBefore: %v", err)
	}
	for _, id := range ids {
		if got := before[id].CoinValue; got != 12 {
			t.Errorf("GetClosestAtOrBefore(%s).CoinValue = %v, want 12", id, got)
		}
	}

	t.Run("GetLatestByCoins", func(t *testing.T) {
		sql := captureSQL(t, dsn, func(repo store.CoinSnapshotRepo) error {
			_, err := repo.GetLatestByCoins(ctx, ids)
			return err
		})
		assertIndexCanServe(t, db, sql)
		assertPlannerPicksIndex(t, db, sql)
		assertReadsOneRowPerCoin(t, db, sql, len(ids))
	})
	t.Run("GetClosestAtOrBefore", func(t *testing.T) {
		sql := captureSQL(t, dsn, func(repo store.CoinSnapshotRepo) error {
			_, err := repo.GetClosestAtOrBefore(ctx, ids, target)
			return err
		})
		assertIndexCanServe(t, db, sql)
		assertPlannerPicksIndex(t, db, sql)
		assertReadsOneRowPerCoin(t, db, sql, len(ids))
	})
	t.Run("GetHourlySeriesSince", func(t *testing.T) {
		sql := captureSQL(t, dsn, func(repo store.CoinSnapshotRepo) error {
			_, err := repo.GetHourlySeriesSince(ctx, ids, target)
			return err
		})
		assertIndexCanServe(t, db, sql)
		assertPlannerPicksIndex(t, db, sql)
	})

	// The sweep runs every hour, and on prod nearly every row older than the
	// cutoff is kept by a league window. The DELETE target must be probed per
	// gap through the coin index, so a run never re-reads the kept rows. At this
	// fixture size a scan is the cheaper plan, so the check forces scans off and
	// asks only whether the index can serve the target, as assertIndexCanServe
	// does. The statement is built in dry-run mode, and planned with one league
	// that keeps the fixture, in a transaction that rolls back.
	t.Run("DeleteUnreferenced", func(t *testing.T) {
		sql := captureDryRunSQL(t, dsn, func(repo store.CoinSnapshotRepo) error {
			_, err := repo.DeleteUnreferenced(ctx, now.Add(time.Minute), 2*time.Hour)
			return err
		})
		coins := []models.CoinID{coin(1), coin(2), coin(3), coin(4), coin(5)}
		for c := 1; c <= plannerVolumeRows/200; c++ {
			coins = append(coins, models.CoinID(fmt.Sprintf("%s-bulk-%d", prefix, c)))
		}
		err := db.Transaction(func(tx *gorm.DB) error {
			league := models.League{
				Name: "plan-" + prefix, LeagueType: "scheduled",
				EnrollmentStart: now.Add(-49 * time.Hour), EnrollmentEnd: now.Add(-48 * time.Hour),
				StartTime: now.Add(-48 * time.Hour), EndTime: now.Add(-time.Hour), SupportedCoins: coins,
				DeploymentID: reviewedLocalDeployment,
			}
			if err := tx.Create(&league).Error; err != nil {
				return err
			}
			if err := tx.Exec("SET LOCAL enable_seqscan = off").Error; err != nil {
				return err
			}
			if err := tx.Exec("SET LOCAL enable_bitmapscan = off").Error; err != nil {
				return err
			}
			assertTargetProbedByCoin(t, tx, sql)
			return errRollback
		})
		if !errors.Is(err, errRollback) {
			t.Fatalf("plan the sweep: %v", err)
		}
	})

	// The handler reads series[id] as a trend line, so oldest-first is part of
	// the contract CoinSnapshotRepo states, not an accident of the chosen plan.
	t.Run("GetHourlySeriesSince returns each coin's points oldest first", func(t *testing.T) {
		series, err := st.CoinSnapshot().GetHourlySeriesSince(ctx, ids, target)
		if err != nil {
			t.Fatalf("GetHourlySeriesSince: %v", err)
		}
		for _, id := range ids {
			points := series[id]
			if len(points) < 2 {
				t.Fatalf("GetHourlySeriesSince(%s) returned %d points, want at least 2", id, len(points))
			}
			for i := 1; i < len(points); i++ {
				if !points[i-1].Time.Before(points[i].Time) {
					t.Errorf(
						"GetHourlySeriesSince(%s) point %d is at %s, which is not after %s",
						id, i, points[i].Time, points[i-1].Time,
					)
				}
			}
		}
	})
}

// planCheckedReads names every CoinSnapshotRepo read the test above EXPLAINs.
// TestEveryCoinIDKeyedReadIsPlanChecked holds it level with the interface.
var planCheckedReads = map[string]bool{
	"GetLatestByCoins":     true,
	"GetClosestAtOrBefore": true,
	"GetHourlySeriesSince": true,
	"DeleteUnreferenced":   true,
}

// notACoinIDKeyedRead names the methods the index does not serve: the bulk
// writes.
var notACoinIDKeyedRead = map[string]bool{
	"CreateBulk":         true,
	"CreateBulkIfAbsent": true,
}

// TestEveryCoinIDKeyedReadIsPlanChecked fails when CoinSnapshotRepo grows a read
// that no subtest above EXPLAINs.
//
// This is the guard that blocks #288: it adds GetHourlySeriesSince over this
// same table, and its plan is exactly what this index exists to decide. Without
// the guard the new read would land with its plan unverified, and nothing would
// fail. Adding the method makes this test red until its case is written.
func TestEveryCoinIDKeyedReadIsPlanChecked(t *testing.T) {
	iface := reflect.TypeOf((*store.CoinSnapshotRepo)(nil)).Elem()
	for i := range iface.NumMethod() {
		name := iface.Method(i).Name
		if notACoinIDKeyedRead[name] || planCheckedReads[name] {
			continue
		}
		t.Errorf(
			"CoinSnapshotRepo.%s is a new read with no EXPLAIN: add a captureSQL subtest "+
				"and list it in planCheckedReads, or list it in notACoinIDKeyedRead and say why",
			name,
		)
	}
}

// seedPlannerVolume fills the table so the free-choice assertion means something.
// The rows carry the run's prefix, so the one cleanup removes them too.
func seedPlannerVolume(t *testing.T, db *gorm.DB, prefix string, now time.Time) {
	t.Helper()
	const ticksPerCoin = 200
	coins := plannerVolumeRows / ticksPerCoin
	err := db.Exec(`
		INSERT INTO coin_snapshots (coin_id, coin_value, time)
		SELECT ? || '-bulk-' || c, g, ?::timestamptz - (g * interval '10 minutes')
		FROM generate_series(1, ?) AS c, generate_series(1, ?) AS g
	`, prefix, now, coins, ticksPerCoin).Error
	if err != nil {
		t.Fatalf("seed planner volume: %v", err)
	}
	// Without fresh statistics the planner costs this table as it was before the
	// insert, which is the near-empty case the volume exists to leave behind.
	if err := db.Exec("ANALYZE coin_snapshots").Error; err != nil {
		t.Fatalf("analyze: %v", err)
	}
}

// captureSQL runs fn against a connection of this test's own, carrying a
// recording logger, and returns the statement the repository built. Recording
// belongs to the test, so the connection is built here and wrapped, rather than
// NewStore carrying a parameter only a test passes.
func captureSQL(t *testing.T, dsn string, fn func(repo store.CoinSnapshotRepo) error) string {
	t.Helper()
	recorder := gormlogger.Recorder.New()
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: recorder})
	if err != nil {
		t.Fatalf("gorm.Open (recording): %v", err)
	}
	if err := fn(gormstore.NewStoreFromDB(db).CoinSnapshot()); err != nil {
		t.Fatalf("captured call: %v", err)
	}
	if recorder.SQL == "" {
		t.Fatalf("recorder captured no SQL")
	}
	return recorder.SQL
}

var errRollback = errors.New("roll back")

// captureDryRunSQL is captureSQL for a write: gorm builds and records the
// statement and does not send it.
func captureDryRunSQL(t *testing.T, dsn string, fn func(repo store.CoinSnapshotRepo) error) string {
	t.Helper()
	recorder := gormlogger.Recorder.New()
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{Logger: recorder, DryRun: true})
	if err != nil {
		t.Fatalf("gorm.Open (dry run): %v", err)
	}
	if err := fn(gormstore.NewStoreFromDB(db).CoinSnapshot()); err != nil {
		t.Fatalf("captured call: %v", err)
	}
	if recorder.SQL == "" {
		t.Fatalf("recorder captured no SQL")
	}
	return recorder.SQL
}

// assertTargetProbedByCoin checks the scan node that reads the DELETE target
// (alias cs), not the whole plan: the coins CTE names the same index whatever
// the target does. A full walk of the index also names it, so the node must
// carry an index condition on coin_id.
func assertTargetProbedByCoin(t *testing.T, tx *gorm.DB, sql string) {
	t.Helper()
	var raw string
	if err := tx.Raw("EXPLAIN (FORMAT JSON) " + sql).Scan(&raw).Error; err != nil {
		t.Fatalf("explain json: %v", err)
	}
	var plans []struct {
		Plan map[string]any `json:"Plan"`
	}
	if err := json.Unmarshal([]byte(raw), &plans); err != nil || len(plans) == 0 {
		t.Fatalf("parse explain json: %v\n%s", err, raw)
	}
	var target map[string]any
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		relation, _ := node["Relation Name"].(string)
		alias, _ := node["Alias"].(string)
		kind, _ := node["Node Type"].(string)
		if relation == "coin_snapshots" && alias == "cs" && strings.Contains(kind, "Scan") {
			target = node
			return
		}
		children, _ := node["Plans"].([]any)
		for _, child := range children {
			if c, ok := child.(map[string]any); ok && target == nil {
				walk(c)
			}
		}
	}
	walk(plans[0].Plan)
	if target == nil {
		t.Fatalf("no plan node scans coin_snapshots cs:\n%s\nquery:\n%s", raw, sql)
	}
	index, _ := target["Index Name"].(string)
	cond, _ := target["Index Cond"].(string)
	if index != "idx_coin_snapshots_coin_time" || !strings.Contains(cond, "coin_id =") {
		t.Errorf("the sweep reads its target by %v on %q with condition %q, not a coin_id probe of idx_coin_snapshots_coin_time\nquery:\n%s",
			target["Node Type"], index, cond, sql)
	}
}

// assertIndexCanServe EXPLAINs sql with sequential and bitmap scans disabled, so
// it answers one question only: can idx_coin_snapshots_coin_time serve this
// shape at all. It says nothing about what the planner would choose — that is
// assertPlannerPicksIndex's job, and the two fail for different reasons.
func assertIndexCanServe(t *testing.T, db *gorm.DB, sql string) {
	t.Helper()
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec("SET LOCAL enable_seqscan = off").Error; err != nil {
			return err
		}
		if err := tx.Exec("SET LOCAL enable_bitmapscan = off").Error; err != nil {
			return err
		}
		plan, err := explain(tx, sql)
		if err != nil {
			return err
		}
		if !strings.Contains(plan, "idx_coin_snapshots_coin_time") {
			t.Errorf("forced plan does not use idx_coin_snapshots_coin_time:\n%s\nquery:\n%s", plan, sql)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("explain (forced): %v", err)
	}
}

// assertReadsOneRowPerCoin fails when the plan's cost follows how many ROWS the
// requested coins have instead of how many coins were requested.
//
// The index-name assertions above cannot see this difference, which is why it
// shipped: DISTINCT ON over an index scan names the index and then reads every
// row of every requested coin to keep one of each. On the test box that was
// 2,640,788 rows to return 200. A per-coin LATERAL with LIMIT 1 names the same
// index and reads one row per coin.
//
// Counted from the plan rather than timed, so it cannot go flaky on a loaded
// machine. Actual Rows is per loop, so a LATERAL's inner scan multiplies out.
func assertReadsOneRowPerCoin(t *testing.T, db *gorm.DB, sql string, coins int) {
	t.Helper()
	var raw string
	if err := db.Raw("EXPLAIN (ANALYZE, FORMAT JSON) " + sql).Scan(&raw).Error; err != nil {
		t.Fatalf("explain json: %v", err)
	}
	var plans []struct {
		Plan map[string]any `json:"Plan"`
	}
	if err := json.Unmarshal([]byte(raw), &plans); err != nil {
		t.Fatalf("parse explain json: %v\n%s", err, raw)
	}
	if len(plans) == 0 {
		t.Fatalf("explain json held no plan:\n%s", raw)
	}

	read := 0.0
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		if name, _ := node["Relation Name"].(string); name == "coin_snapshots" {
			rows, _ := node["Actual Rows"].(float64)
			loops, _ := node["Actual Loops"].(float64)
			read += rows * loops
		}
		children, _ := node["Plans"].([]any)
		for _, child := range children {
			if c, ok := child.(map[string]any); ok {
				walk(c)
			}
		}
	}
	walk(plans[0].Plan)

	// Two per coin, not one: a bound loose enough that it cannot fail on a plan
	// detail, and tight enough that reading a coin's whole history cannot pass.
	if budget := float64(2 * coins); read > budget {
		t.Errorf(
			"the plan read %.0f rows of coin_snapshots for %d coins (budget %.0f): "+
				"its cost follows the rows a coin has, not the coins asked for\nquery:\n%s",
			read, coins, budget, sql,
		)
	}
}

// assertPlannerPicksIndex EXPLAINs sql with nothing forced. This is the claim
// that matters in production: at a table size worth indexing, the planner
// prefers this index over a scan on its own costing.
func assertPlannerPicksIndex(t *testing.T, db *gorm.DB, sql string) {
	t.Helper()
	plan, err := explain(db, sql)
	if err != nil {
		t.Fatalf("explain (free choice): %v", err)
	}
	if !strings.Contains(plan, "idx_coin_snapshots_coin_time") {
		t.Errorf(
			"the planner did not choose idx_coin_snapshots_coin_time at %d rows:\n%s\nquery:\n%s",
			plannerVolumeRows, plan, sql,
		)
	}
}

func explain(db *gorm.DB, sql string) (string, error) {
	var plan []string
	if err := db.Raw("EXPLAIN " + sql).Scan(&plan).Error; err != nil {
		return "", err
	}
	return strings.Join(plan, "\n"), nil
}
