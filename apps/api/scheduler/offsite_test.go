package main

import (
	"context"
	"errors"
	"math/big"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
)

// failingStore refuses every write.
type failingStore struct{ prizefile.Directory }

func (failingStore) Put(context.Context, string, []byte) error { return errors.New("R2 is down") }

func offsiteFixture(t *testing.T) (*fakeStore, models.League) {
	t.Helper()
	previousBase, previousID := baseMerkle, baseDeploymentID
	deployment := "lfd1_base"
	baseMerkle, baseDeploymentID = &baseMerkleConfig{chain: "eip155:31337"}, &deployment
	t.Cleanup(func() { baseMerkle, baseDeploymentID = previousBase, previousID })

	s := newFakeStore()
	contractID := uint64(42)
	league := models.League{ID: uuid.New(), DeploymentID: deployment, ContractLeagueID: &contractID}
	s.leagues[league.ID] = league
	rows := []prizefile.Row{
		evmRow(common.HexToAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8"), big.NewInt(30)),
		evmRow(common.HexToAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"), big.NewInt(10)),
	}
	if _, err := storeList(context.Background(), s, league, prizefile.KindRefund, rows); err != nil {
		t.Fatal(err)
	}
	return s, league
}

func TestOffsiteCopyWritesAReadableFileAndMarksTheList(t *testing.T) {
	s, league := offsiteFixture(t)
	files := prizefile.Directory{Root: t.TempDir()}
	ctx := context.Background()
	if err := copyListsOffsite(ctx, s, files); err != nil {
		t.Fatal(err)
	}
	if s.settlementLists[league.ID].OffsiteAt == nil {
		t.Fatal("the list was not marked off-site")
	}
	key := "settlements/eip155-31337/42/" + league.ID.String() + "/refund.json"
	data, err := files.Get(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	file, built, err := prizefile.Parse(data)
	if err != nil || file.DeploymentID != "lfd1_base" || file.Reference != "42" || len(file.Entries) != 2 ||
		string(built.ListHash[:]) != string(s.settlementLists[league.ID].ListHash) {
		t.Fatalf("file %+v, %v", file, err)
	}
	if pending, _ := s.Settlement().PendingOffsite(ctx); len(pending) != 0 {
		t.Fatalf("%d lists still pending", len(pending))
	}
}

func TestOffsiteCopyRetriesAFailedWrite(t *testing.T) {
	s, league := offsiteFixture(t)
	ctx := context.Background()
	root := t.TempDir()
	if err := copyListsOffsite(ctx, s, failingStore{prizefile.Directory{Root: root}}); err != nil {
		t.Fatal(err)
	}
	if s.settlementLists[league.ID].OffsiteAt != nil {
		t.Fatal("a failed write marked the list")
	}
	if err := copyListsOffsite(ctx, s, prizefile.Directory{Root: root}); err != nil {
		t.Fatal(err)
	}
	if s.settlementLists[league.ID].OffsiteAt == nil {
		t.Fatal("the next pass did not copy the list")
	}
}

func TestOffsiteCopyRefusesLeavesThatDoNotMatchTheListHash(t *testing.T) {
	s, league := offsiteFixture(t)
	s.settlementLeaves[league.ID][1].Amount = "11"
	files := prizefile.Directory{Root: t.TempDir()}
	ctx := context.Background()
	if err := copyListsOffsite(ctx, s, files); err != nil {
		t.Fatal(err)
	}
	if s.settlementLists[league.ID].OffsiteAt != nil {
		t.Fatal("a list that does not rebuild was marked")
	}
	if keys, _ := files.List(ctx, prizefile.Prefix); len(keys) != 0 {
		t.Fatalf("a list that does not rebuild was written: %v", keys)
	}
}
