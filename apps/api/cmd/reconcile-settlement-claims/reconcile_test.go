package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

var errNotFound = errors.New("record not found")

type fakeLeagues map[uint64]models.League

func (f fakeLeagues) GetByContractID(_ context.Context, id uint64, _ *models.User) (models.League, error) {
	if id == 99 {
		return models.League{}, store.ErrAmbiguousContractID
	}
	league, ok := f[id]
	if !ok {
		return league, errNotFound
	}
	return league, nil
}

type fakeRows struct {
	leaves map[models.LeagueID][]models.SettlementLeaf
	writes int
}

func (f *fakeRows) Leaves(_ context.Context, id models.LeagueID) ([]models.SettlementLeaf, error) {
	return f.leaves[id], nil
}

func (f *fakeRows) MarkClaimed(_ context.Context, id models.LeagueID, index uint64, tx string, at time.Time) (bool, error) {
	for i := range f.leaves[id] {
		if f.leaves[id][i].LeafIndex == index {
			f.leaves[id][i].ClaimTx, f.leaves[id][i].ClaimedAt = &tx, &at
			f.writes++
			return true, nil
		}
	}
	return false, nil
}

// The mainnet case: contract league 85 paid leaf 0 on-chain, and the database
// never recorded it.
const (
	winner = "0xe5ccf75b04dacf0b3bce0a6c71baff1bacd0d74f"
	paidTx = "0x09c24d1e8e4f9835004e4eb04dafc9783307c38a5ecbd0ce91c9d796610cbed7"
)

func fixture() (models.LeagueID, fakeLeagues, *fakeRows) {
	id := models.LeagueID(uuid.New())
	recorded := "0x4d889a54e18316da5fa8da314b514edb6657ebea42f682c70b0e28632cd00693"
	return id, fakeLeagues{85: {ID: id}}, &fakeRows{leaves: map[models.LeagueID][]models.SettlementLeaf{id: {
		{LeagueID: id, LeafIndex: 0, Account: winner, Amount: "10496743"},
		{LeagueID: id, LeafIndex: 1, Account: "0x1b557bba820ddc7112b877f8adb8eba14423de36", Amount: "8503256", ClaimTx: &recorded},
	}}}
}

func event(index uint64, account, amount string) claimEvent {
	return claimEvent{ContractLeagueID: 85, Index: index, Account: account, Amount: amount, TxHash: paidTx, Block: 53166410}
}

func newReconciler(leagues fakeLeagues, rows *fakeRows, apply bool) reconciler {
	return reconciler{
		leagues: leagues, rows: rows, apply: apply,
		notFound: func(err error) bool { return errors.Is(err, errNotFound) },
		now:      func() time.Time { return time.Date(2026, 10, 28, 0, 0, 0, 0, time.UTC) },
	}
}

func TestReconcilePreviewsWithoutWriting(t *testing.T) {
	_, leagues, rows := fixture()
	out, err := newReconciler(leagues, rows, false).reconcile(context.Background(), event(0, winner, "10496743"))
	if err != nil || out.Status != "missing" || rows.writes != 0 {
		t.Fatalf("outcome = %+v, err = %v, writes = %d; want missing with no write", out, err, rows.writes)
	}
}

func TestReconcileRecordsTheMissingClaim(t *testing.T) {
	id, leagues, rows := fixture()
	out, err := newReconciler(leagues, rows, true).reconcile(context.Background(), event(0, winner, "10496743"))
	if err != nil || out.Status != "repaired" {
		t.Fatalf("outcome = %+v, err = %v; want repaired", out, err)
	}
	if tx := rows.leaves[id][0].ClaimTx; tx == nil || *tx != paidTx {
		t.Fatalf("claim_tx = %v, want %s", tx, paidTx)
	}
}

func TestReconcileLeavesARecordedClaim(t *testing.T) {
	_, leagues, rows := fixture()
	out, err := newReconciler(leagues, rows, true).reconcile(context.Background(), event(1, "0x1b557bba820ddc7112b877f8adb8eba14423de36", "8503256"))
	if err != nil || out.Status != "recorded" || rows.writes != 0 {
		t.Fatalf("outcome = %+v, err = %v, writes = %d; want recorded with no write", out, err, rows.writes)
	}
}

func TestReconcileSkipsWhatItCannotMatch(t *testing.T) {
	cases := map[string]claimEvent{
		"another account":  event(0, "0x36881df177d95ff86229a1543b2e50b6262eb112", "10496743"),
		"another amount":   event(0, winner, "1"),
		"no such leaf":     event(7, winner, "10496743"),
		"unknown league":   {ContractLeagueID: 12, Account: winner, Amount: "1"},
		"ambiguous league": {ContractLeagueID: 99, Account: winner, Amount: "1"},
	}
	for name, ev := range cases {
		t.Run(name, func(t *testing.T) {
			_, leagues, rows := fixture()
			out, err := newReconciler(leagues, rows, true).reconcile(context.Background(), ev)
			if err != nil || out.Status != "skipped" || out.Reason == "" || rows.writes != 0 {
				t.Fatalf("outcome = %+v, err = %v, writes = %d; want a skip with a reason", out, err, rows.writes)
			}
		})
	}
}

func TestReconcileStopsOnAStoreError(t *testing.T) {
	_, _, rows := fixture()
	r := newReconciler(nil, rows, true)
	r.leagues = failingLeagues{}
	if _, err := r.reconcile(context.Background(), event(0, winner, "10496743")); err == nil {
		t.Fatal("a database failure must stop the run, not read as a skip")
	}
}

type failingLeagues struct{}

func (failingLeagues) GetByContractID(context.Context, uint64, *models.User) (models.League, error) {
	return models.League{}, errors.New("connection refused")
}
