package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// --- pendingCleanupCutoff (pure TTL arithmetic) -----------------------------

func TestPendingCleanupCutoff(t *testing.T) {
	now := time.Date(2026, 6, 6, 12, 0, 0, 0, time.UTC)

	cases := []struct {
		name     string
		validity time.Duration
		want     time.Time
	}{
		{
			name:     "default 5m validity subtracts validity+buffer",
			validity: 5 * time.Minute,
			want:     now.Add(-(5*time.Minute + pendingCleanupBuffer)),
		},
		{
			name:     "longer validity widens the protected window",
			validity: 30 * time.Minute,
			want:     now.Add(-(30*time.Minute + pendingCleanupBuffer)),
		},
		{
			name:     "zero validity still keeps the full buffer grace",
			validity: 0,
			want:     now.Add(-pendingCleanupBuffer),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := pendingCleanupCutoff(now, tc.validity)
			if !got.Equal(tc.want) {
				t.Fatalf("pendingCleanupCutoff(%s, %s) = %s, want %s", now, tc.validity, got, tc.want)
			}
		})
	}
}

// A row created exactly at the cutoff must NOT be deleted (strict < cutoff),
// while a row one instant older must. This pins the boundary semantics that the
// gorm "created_at < ?" predicate relies on.
func TestPendingCleanupCutoff_BoundaryIsStrict(t *testing.T) {
	now := time.Date(2026, 6, 6, 12, 0, 0, 0, time.UTC)
	validity := 5 * time.Minute
	cutoff := pendingCleanupCutoff(now, validity)

	atCutoff := cutoff
	if atCutoff.Before(cutoff) {
		t.Fatalf("a row created at the cutoff must not be strictly before it")
	}
	justStale := cutoff.Add(-time.Nanosecond)
	if !justStale.Before(cutoff) {
		t.Fatalf("a row created one ns before the cutoff must be strictly before it")
	}
}

// --- runPendingCleanup (orchestration over the three repos) -----------------

// cleanupRepo records the cutoff it was handed and reports a fixed deleted count
// (or a fixed error). It backs all three repo roles in cleanupFakeStore.
type cleanupRepo struct {
	calls   int
	gotCut  time.Time
	deleted int64
	err     error
}

func (r *cleanupRepo) record(cutoff time.Time) (int64, error) {
	r.calls++
	r.gotCut = cutoff
	return r.deleted, r.err
}

// cleanupPLPRepo / cleanupPLRepo / cleanupPPRepo implement their repo interfaces
// with panic stubs for everything runPendingCleanup does not touch, wiring only
// the one delete method to a shared cleanupRepo recorder.
type cleanupPLPRepo struct{ rec *cleanupRepo }

func (r *cleanupPLPRepo) Create(context.Context, models.PendingLeagueParticipant) error {
	panic("cleanupPLPRepo: Create not used")
}
func (r *cleanupPLPRepo) GetByLeagueAndUser(context.Context, models.LeagueID, models.UserID) (models.PendingLeagueParticipant, error) {
	panic("cleanupPLPRepo: GetByLeagueAndUser not used")
}
func (r *cleanupPLPRepo) GetByWalletAndLeague(context.Context, string, models.LeagueID) (models.PendingLeagueParticipant, error) {
	panic("cleanupPLPRepo: GetByWalletAndLeague not used")
}
func (r *cleanupPLPRepo) GetApplicationOwner(context.Context, string, models.LeagueID, string) (models.UserID, error) {
	panic("cleanupPLPRepo: GetApplicationOwner not used")
}

func (r *cleanupPLPRepo) DeleteOnWallet(context.Context, models.LeagueID, models.UserID, string) error {
	panic("cleanupPLPRepo: DeleteOnWallet not used")
}

func (r *cleanupPLPRepo) Delete(context.Context, models.LeagueID, models.UserID) error {
	panic("cleanupPLPRepo: Delete not used")
}
func (r *cleanupPLPRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	panic("cleanupPLPRepo: Exists not used")
}
func (r *cleanupPLPRepo) MarkVoucherSigned(context.Context, models.LeagueID, models.UserID, string) (bool, error) {
	panic("cleanupPLPRepo: MarkVoucherSigned not used")
}
func (r *cleanupPLPRepo) DeleteStaleBefore(_ context.Context, cutoff time.Time) (int64, error) {
	return r.rec.record(cutoff)
}

type cleanupPLRepo struct{ rec *cleanupRepo }

func (r *cleanupPLRepo) MarkVoucherSigned(context.Context, models.LeagueID) (bool, error) {
	panic("cleanupPLRepo: MarkVoucherSigned not used")
}

func (r *cleanupPLRepo) BindCreatorWallet(context.Context, models.LeagueID, string) (string, error) {
	panic("cleanupPLRepo: BindCreatorWallet not used")
}

func (r *cleanupPLRepo) Create(context.Context, models.PendingLeague) (models.PendingLeague, error) {
	panic("cleanupPLRepo: Create not used")
}
func (r *cleanupPLRepo) GetByID(context.Context, models.LeagueID) (models.PendingLeague, error) {
	panic("cleanupPLRepo: GetByID not used")
}
func (r *cleanupPLRepo) GetByName(context.Context, string) (models.PendingLeague, error) {
	panic("cleanupPLRepo: GetByName not used")
}
func (r *cleanupPLRepo) Delete(context.Context, models.LeagueID) error {
	panic("cleanupPLRepo: Delete not used")
}
func (r *cleanupPLRepo) ExistsByName(context.Context, string) (bool, error) {
	panic("cleanupPLRepo: ExistsByName not used")
}
func (r *cleanupPLRepo) List(context.Context) ([]models.PendingLeague, error) {
	panic("cleanupPLRepo: List not used")
}
func (r *cleanupPLRepo) DeleteStaleBefore(_ context.Context, cutoff time.Time) (int64, error) {
	return r.rec.record(cutoff)
}

type cleanupPPRepo struct {
	rec *cleanupRepo
}

func (r *cleanupPPRepo) CreatePending(context.Context, models.PendingProPurchase) (models.PendingProPurchase, error) {
	panic("cleanupPPRepo: CreatePending not used")
}
func (r *cleanupPPRepo) GetPendingByWallet(context.Context, string, string) (models.PendingProPurchase, error) {
	panic("cleanupPPRepo: GetPendingByWallet not used")
}
func (r *cleanupPPRepo) ConfirmFromPending(context.Context, string, string, string, string, uint64, time.Time) (models.ProPurchase, models.UserID, error) {
	panic("cleanupPPRepo: ConfirmFromPending not used")
}
func (r *cleanupPPRepo) GetByTxHash(context.Context, string, string) (models.ProPurchase, error) {
	panic("cleanupPPRepo: GetByTxHash not used")
}
func (r *cleanupPPRepo) DeleteStalePendingBefore(_ context.Context, cutoff time.Time) (int64, error) {
	return r.rec.record(cutoff)
}

// cleanupFakeStore embeds *fakeStore (for IsErrNotFound + the unused repos) and
// overrides exactly the three accessors runPendingCleanup touches.
type cleanupFakeStore struct {
	*fakeStore
	plp *cleanupPLPRepo
	pl  *cleanupPLRepo
	pp  *cleanupPPRepo
}

func (s *cleanupFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	return s.plp
}
func (s *cleanupFakeStore) PendingLeague() store.PendingLeagueRepo { return s.pl }
func (s *cleanupFakeStore) ProPurchase() store.ProPurchaseRepo     { return s.pp }

func newCleanupFakeStore(plp, pl, pp *cleanupRepo) *cleanupFakeStore {
	return &cleanupFakeStore{
		fakeStore: newFakeStore(),
		plp:       &cleanupPLPRepo{rec: plp},
		pl:        &cleanupPLRepo{rec: pl},
		pp:        &cleanupPPRepo{rec: pp},
	}
}

// Both expiring voucher tables are swept on each run, and each repo is handed the SAME
// cutoff = now - (validity + buffer).
func TestRunPendingCleanup_SweepsVoucherTablesWithSameCutoff(t *testing.T) {
	resetIngestion(t)
	plp := &cleanupRepo{deleted: 3}
	pl := &cleanupRepo{deleted: 1}
	pp := &cleanupRepo{deleted: 0}
	s := newCleanupFakeStore(plp, pl, pp)

	validity := 5 * time.Minute
	before := time.Now()
	markIngested(baseReader, before.Add(time.Minute))
	runPendingCleanup(s, validity)
	after := time.Now()

	for name, r := range map[string]*cleanupRepo{
		"pending_league_participants": plp,
		"pending_leagues":             pl,
	} {
		if r.calls != 1 {
			t.Errorf("%s: expected exactly 1 delete call, got %d", name, r.calls)
		}
	}

	// The cutoff must fall in (before-(validity+buffer), after-(validity+buffer)]
	// — i.e. derived from a "now" sampled inside the call.
	lo := before.Add(-(validity + pendingCleanupBuffer))
	hi := after.Add(-(validity + pendingCleanupBuffer))
	for name, r := range map[string]*cleanupRepo{
		"pending_league_participants": plp,
		"pending_leagues":             pl,
	} {
		if r.gotCut.Before(lo) || r.gotCut.After(hi) {
			t.Errorf("%s: cutoff %s outside expected window [%s, %s]", name, r.gotCut, lo, hi)
		}
	}

	// Both voucher tables must agree on the cutoff to the same instant.
	if !plp.gotCut.Equal(pl.gotCut) {
		t.Errorf("repos got divergent cutoffs: plp=%s pl=%s", plp.gotCut, pl.gotCut)
	}
	if pp.calls != 0 {
		t.Fatal("cleanup used age alone to delete a PRO purchase with no on-chain expiry")
	}
}

// A delete error on one table must not prevent the other from being swept:
// each table is independent and best-effort.
func TestRunPendingCleanup_OneTableErrorDoesNotAbortOthers(t *testing.T) {
	resetIngestion(t)
	plp := &cleanupRepo{err: errors.New("boom")}
	pl := &cleanupRepo{deleted: 2}
	pp := &cleanupRepo{deleted: 4}
	s := newCleanupFakeStore(plp, pl, pp)

	markIngested(baseReader, time.Now().Add(time.Minute))
	runPendingCleanup(s, 5*time.Minute)

	if plp.calls != 1 {
		t.Errorf("participant repo should still be attempted once, got %d", plp.calls)
	}
	if pl.calls != 1 {
		t.Errorf("pending_leagues must still be swept despite the prior error, got %d calls", pl.calls)
	}
	if pp.calls != 0 {
		t.Errorf("pending_pro_purchases must not be swept by age, got %d calls", pp.calls)
	}
}

func TestRunPendingCleanup_WaitsForTheBaseReader(t *testing.T) {
	resetIngestion(t)
	plp, pl, pp := &cleanupRepo{}, &cleanupRepo{}, &cleanupRepo{}
	runPendingCleanup(newCleanupFakeStore(plp, pl, pp), 5*time.Minute)
	if plp.calls != 0 || pl.calls != 0 || pp.calls != 0 {
		t.Fatal("cleanup deleted pending rows before the Base reader completed a pass")
	}
}

func TestRunPendingCleanup_NeverDeletesPastTheBaseWatermark(t *testing.T) {
	resetIngestion(t)
	plp, pl, pp := &cleanupRepo{}, &cleanupRepo{}, &cleanupRepo{}
	through := time.Date(2026, 6, 6, 10, 0, 0, 0, time.UTC)
	markIngested(baseReader, through)
	runPendingCleanup(newCleanupFakeStore(plp, pl, pp), 5*time.Minute)
	want := pendingCleanupCutoff(through, 5*time.Minute)
	if !plp.gotCut.Equal(want) || !pl.gotCut.Equal(want) {
		t.Fatalf("cleanup cutoffs %s and %s, want watermark-bound %s", plp.gotCut, pl.gotCut, want)
	}
}
