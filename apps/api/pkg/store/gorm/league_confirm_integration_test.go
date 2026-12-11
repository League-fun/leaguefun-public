package gormstore_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// confirmFixture is one pending league and its create voucher.
type confirmFixture struct {
	pendingID  models.LeagueID
	contractID uint64
	digest     string
}

func openConfirmStore(t *testing.T) (store.Store, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN (a cmd/migrate-migrated Postgres) to run the league confirm store test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	return st, db
}

// confirmFixtureOpts overrides the fields two fixtures must share to trigger
// a specific unique index. Zero value is "give this fixture its own", which
// newConfirmFixture fills from the run-scoped counter.
type confirmFixtureOpts struct {
	name            string
	scheduleJobID   *uuid.UUID
	scheduledFireAt *time.Time
}

// newConfirmFixture inserts a pending league and an unconsumed voucher, and
// removes both, and any league promoted from them, when the test ends.
func newConfirmFixture(t *testing.T, st store.Store, db *gorm.DB, contractID uint64, opts confirmFixtureOpts) confirmFixture {
	t.Helper()
	ctx := context.Background()
	now := time.Now()
	suffix := uuid.NewString()[:8]
	name := opts.name
	if name == "" {
		name = "confirm-" + suffix
	}
	entryCode := nextEntryCode()
	deployment := reviewedLocalDeployment
	pending, err := st.PendingLeague().Create(ctx, models.PendingLeague{
		Name:            name,
		LeagueType:      "custom",
		EntryCode:       &entryCode,
		SupportedCoins:  []string{"bitcoin"},
		EnrollmentStart: now,
		EnrollmentEnd:   now.Add(time.Hour),
		StartTime:       now.Add(time.Hour),
		EndTime:         now.Add(2 * time.Hour),
		ScheduleJobID:   opts.scheduleJobID,
		ScheduledFireAt: opts.scheduledFireAt,
		DeploymentID:    &deployment,
	})
	if err != nil {
		t.Fatalf("create pending league: %v", err)
	}
	digest := "0xconfirm" + suffix
	if err := st.Voucher().Create(ctx, models.Voucher{
		Selector:      "createLeague",
		Nonce:         contractID,
		Deadline:      now.Add(time.Hour),
		ExpectedValue: "0",
		LeagueID:      &pending.ID,
		Digest:        digest,
		Signature:     "0x",
	}); err != nil {
		t.Fatalf("create voucher: %v", err)
	}
	t.Cleanup(func() {
		if err := db.Delete(&models.League{}, "id = ?", pending.ID).Error; err != nil {
			t.Logf("cleanup league %s: %v", pending.ID, err)
		}
		if err := db.Delete(&models.PendingLeague{}, "id = ?", pending.ID).Error; err != nil {
			t.Logf("cleanup pending league %s: %v", pending.ID, err)
		}
		if err := db.Delete(&models.Voucher{}, "digest = ?", digest).Error; err != nil {
			t.Logf("cleanup voucher %s: %v", digest, err)
		}
	})
	return confirmFixture{pendingID: pending.ID, contractID: contractID, digest: digest}
}

// nextContractID hands out contract ids from one counter, seeded once from
// the clock so repeat runs do not collide with a previous run's leftovers (or
// with the small ids seeds and the e2e chain use). A counter, not the clock
// itself, is what keeps ids unique WITHIN a run: two calls close enough to
// land in the same clock tick would otherwise mint the same id and turn a
// same-league race into a false cross-league conflict.
var nextContractID = newContractIDCounter()

func newContractIDCounter() func() uint64 {
	var n uint64
	base := uint64(time.Now().UnixNano())
	return func() uint64 { return base + atomic.AddUint64(&n, 1) }
}

var entryCodeSeq uint64

// nextEntryCode returns a unique entry code matching ^[A-Z]{4}[0-9]{2}$.
func nextEntryCode() string {
	n := atomic.AddUint64(&entryCodeSeq, 1)
	d := n % 100
	rem := n / 100
	c0 := byte('A' + (rem % 26))
	rem /= 26
	c1 := byte('A' + (rem % 26))
	rem /= 26
	c2 := byte('A' + (rem % 26))
	rem /= 26
	c3 := byte('A' + (rem % 26))
	return fmt.Sprintf("%c%c%c%c%02d", c3, c2, c1, c0, d)
}

// The scheduler's create wave and the LeagueCreated handler confirm the same
// pending league at the same moment. Every caller must get the league back
// with no error: a unique violation from the loser is a Postgres ERROR line in
// every signoff, even where the caller absorbs it.
func TestConfirmFromPending_ConcurrentCallersAllSucceed_Integration(t *testing.T) {
	st, db := openConfirmStore(t)

	const rounds = 20
	const callers = 6
	for round := 0; round < rounds; round++ {
		runConcurrentRound(t, st, db, round, callers)
	}
}

func runConcurrentRound(t *testing.T, st store.Store, db *gorm.DB, round, callers int) {
	t.Helper()
	ctx := context.Background()
	fx := newConfirmFixture(t, st, db, nextContractID(), confirmFixtureOpts{})

	// A SHARE lock admits each caller's pre-check read and queues its
	// INSERT. Releasing the lock sends every INSERT at once.
	// Deferred rollback ensures cleanup on failure before the next round.
	gate := db.Begin()
	defer gate.Rollback()
	if err := gate.Exec("LOCK TABLE leagues IN SHARE MODE").Error; err != nil {
		t.Fatalf("lock leagues: %v", err)
	}

	var wg sync.WaitGroup
	results := make([]models.League, callers)
	errs := make([]error, callers)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = st.League().ConfirmFromPending(ctx, fx.pendingID, &fx.contractID, nil, fx.digest)
		}(i)
	}
	waitForLockWaiters(t, db, "leagues", callers)
	if err := gate.Commit().Error; err != nil {
		t.Fatalf("release leagues lock: %v", err)
	}
	wg.Wait()

	for i := 0; i < callers; i++ {
		if errs[i] != nil {
			t.Fatalf("round %d caller %d: ConfirmFromPending: %v", round, i, errs[i])
		}
		if results[i].ID != fx.pendingID || results[i].ContractLeagueID == nil || *results[i].ContractLeagueID != fx.contractID {
			t.Fatalf("round %d caller %d: got league %s contract %v, want %s contract %d",
				round, i, results[i].ID, results[i].ContractLeagueID, fx.pendingID, fx.contractID)
		}
	}
	// At most one transaction inserts a unique id.
	// Postgres enforces that constraint.
	// Only one caller runs the insert-and-consume branch; the others read back the result.
	// assertPromotedOnce verifies one league, no pending row, and one consumed voucher.
	// A second insert would violate the primary key and fail.
	assertPromotedOnce(t, db, fx)
}

// A concurrent confirm commits after this caller starts its transaction and
// before it reads the pending row. The pending row is then gone, and the
// caller must find the promoted league rather than fail (Sentry BACKEND-Z).
func TestConfirmFromPending_WinnerCommitsMidTransaction_Integration(t *testing.T) {
	st, db := openConfirmStore(t)
	ctx := context.Background()
	fx := newConfirmFixture(t, st, db, nextContractID(), confirmFixtureOpts{})

	winner := db.Begin()
	defer winner.Rollback()
	if err := winner.Exec("LOCK TABLE pending_leagues IN ACCESS EXCLUSIVE MODE").Error; err != nil {
		t.Fatalf("lock pending_leagues: %v", err)
	}

	var got models.League
	var confirmErr error
	done := make(chan struct{})
	go func() {
		defer close(done)
		got, confirmErr = st.League().ConfirmFromPending(ctx, fx.pendingID, &fx.contractID, nil, fx.digest)
	}()
	waitForLockWaiters(t, db, "pending_leagues", 1)

	var pending models.PendingLeague
	if err := winner.Where("id = ?", fx.pendingID).First(&pending).Error; err != nil {
		t.Fatalf("winner reads pending: %v", err)
	}
	league := pending.ToLeague(&fx.contractID, nil)
	if err := winner.Create(&league).Error; err != nil {
		t.Fatalf("winner inserts league: %v", err)
	}
	if err := winner.Delete(&models.PendingLeague{}, "id = ?", fx.pendingID).Error; err != nil {
		t.Fatalf("winner deletes pending: %v", err)
	}
	if err := winner.Model(&models.Voucher{}).Where("digest = ?", fx.digest).Update("consumed_at", time.Now()).Error; err != nil {
		t.Fatalf("winner consumes voucher: %v", err)
	}
	if err := winner.Commit().Error; err != nil {
		t.Fatalf("winner commit: %v", err)
	}
	<-done

	if confirmErr != nil {
		t.Fatalf("ConfirmFromPending after a mid-transaction winner: %v", confirmErr)
	}
	if got.ID != fx.pendingID {
		t.Fatalf("got league %s, want %s", got.ID, fx.pendingID)
	}
	assertPromotedOnce(t, db, fx)
}

// A different league already holds the contract id. That is a real conflict,
// not a replay: the caller gets the unique violation, and the pending row and
// the voucher stay as they were.
func TestConfirmFromPending_ContractIDHeldByAnotherLeague_Integration(t *testing.T) {
	st, db := openConfirmStore(t)
	ctx := context.Background()

	contractID := nextContractID()
	holder := newConfirmFixture(t, st, db, contractID, confirmFixtureOpts{})
	if _, err := st.League().ConfirmFromPending(ctx, holder.pendingID, &contractID, nil, holder.digest); err != nil {
		t.Fatalf("confirm holder: %v", err)
	}

	fx := newConfirmFixture(t, st, db, contractID, confirmFixtureOpts{})
	_, err := st.League().ConfirmFromPending(ctx, fx.pendingID, &contractID, nil, fx.digest)
	assertGenuineConflict(t, db, fx, err)
}

// A different league already holds the name. Same conflict shape as the
// contract-id case, on leagues_name_key instead.
func TestConfirmFromPending_NameHeldByAnotherLeague_Integration(t *testing.T) {
	st, db := openConfirmStore(t)
	ctx := context.Background()

	name := "confirm-name-" + uuid.NewString()[:8]
	holder := newConfirmFixture(t, st, db, nextContractID(), confirmFixtureOpts{name: name})
	if _, err := st.League().ConfirmFromPending(ctx, holder.pendingID, &holder.contractID, nil, holder.digest); err != nil {
		t.Fatalf("confirm holder: %v", err)
	}

	fx := newConfirmFixture(t, st, db, nextContractID(), confirmFixtureOpts{name: name})
	_, err := st.League().ConfirmFromPending(ctx, fx.pendingID, &fx.contractID, nil, fx.digest)
	assertGenuineConflict(t, db, fx, err)
}

// A different league already holds the (schedule_job_id, scheduled_fire_at)
// pair. Same conflict shape again, on leagues_schedule_fire_key. No
// scheduled_jobs row is needed: nothing FKs leagues.schedule_job_id to it.
func TestConfirmFromPending_ScheduleFireHeldByAnotherLeague_Integration(t *testing.T) {
	st, db := openConfirmStore(t)
	ctx := context.Background()

	jobID := uuid.New()
	fireAt := time.Now().Add(24 * time.Hour).Truncate(time.Second)
	opts := confirmFixtureOpts{scheduleJobID: &jobID, scheduledFireAt: &fireAt}

	holder := newConfirmFixture(t, st, db, nextContractID(), opts)
	if _, err := st.League().ConfirmFromPending(ctx, holder.pendingID, &holder.contractID, nil, holder.digest); err != nil {
		t.Fatalf("confirm holder: %v", err)
	}

	fx := newConfirmFixture(t, st, db, nextContractID(), opts)
	_, err := st.League().ConfirmFromPending(ctx, fx.pendingID, &fx.contractID, nil, fx.digest)
	assertGenuineConflict(t, db, fx, err)
}

func waitForLockWaiters(t *testing.T, db *gorm.DB, relation string, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		var waiting int64
		err := db.Raw(`SELECT count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
			WHERE c.relname = ? AND NOT l.granted`, relation).Scan(&waiting).Error
		if err != nil {
			t.Fatalf("read pg_locks: %v", err)
		}
		if waiting >= int64(want) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d of %d callers queued on the %s lock after 10s", waiting, want, relation)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// assertPromotedOnce checks the end state one promotion leaves: one league
// row, no pending row, and a consumed voucher.
func assertPromotedOnce(t *testing.T, db *gorm.DB, fx confirmFixture) {
	t.Helper()
	var leagues int64
	if err := db.Model(&models.League{}).Where("contract_league_id = ?", fx.contractID).Count(&leagues).Error; err != nil {
		t.Fatalf("count leagues: %v", err)
	}
	var pending int64
	if err := db.Model(&models.PendingLeague{}).Where("id = ?", fx.pendingID).Count(&pending).Error; err != nil {
		t.Fatalf("count pending: %v", err)
	}
	var voucher models.Voucher
	if err := db.Where("digest = ?", fx.digest).First(&voucher).Error; err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("read voucher: %v", err)
	}
	if leagues != 1 || pending != 0 || voucher.ConsumedAt == nil {
		t.Fatalf("contract %d: leagues=%d pending=%d voucher consumed=%v, want 1, 0 and consumed",
			fx.contractID, leagues, pending, voucher.ConsumedAt)
	}
}

// assertGenuineConflict checks the outcome a real (non-replay) unique
// violation must leave: the caller gets the violation, and fx's own pending
// row and voucher are untouched — ConfirmFromPending's fallback insert must
// not have run any of steps 3 or 4 for fx.
func assertGenuineConflict(t *testing.T, db *gorm.DB, fx confirmFixture, err error) {
	t.Helper()
	if !store.IsUniqueViolation(err) {
		t.Fatalf("ConfirmFromPending over a held index: err = %v, want a unique violation", err)
	}
	var leagues int64
	if err := db.Model(&models.League{}).Where("id = ?", fx.pendingID).Count(&leagues).Error; err != nil {
		t.Fatalf("count leagues: %v", err)
	}
	var pending int64
	if err := db.Model(&models.PendingLeague{}).Where("id = ?", fx.pendingID).Count(&pending).Error; err != nil {
		t.Fatalf("count pending: %v", err)
	}
	var voucher models.Voucher
	if err := db.Where("digest = ?", fx.digest).First(&voucher).Error; err != nil {
		t.Fatalf("read voucher: %v", err)
	}
	if leagues != 0 || pending != 1 || voucher.ConsumedAt != nil {
		t.Fatalf("after the conflict: leagues=%d pending=%d voucher consumed=%v, want 0, 1 and unconsumed",
			leagues, pending, voucher.ConsumedAt)
	}
}
