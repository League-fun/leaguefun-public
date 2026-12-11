package main

import (
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
)

type fakeLeagues map[models.LeagueID]models.League

func (f fakeLeagues) GetByID(_ context.Context, id models.LeagueID, _ *models.User) (models.League, error) {
	league, ok := f[id]
	if !ok {
		return league, errors.New("not found")
	}
	return league, nil
}

type fakeRows struct {
	lists       map[models.LeagueID]models.SettlementList
	leaves      map[models.LeagueID][]models.SettlementLeaf
	published   map[models.LeagueID]string
	failPublish bool
}

func (f *fakeRows) GetList(_ context.Context, id models.LeagueID) (*models.SettlementList, error) {
	if list, ok := f.lists[id]; ok {
		return &list, nil
	}
	return nil, nil
}

func (f *fakeRows) SaveList(_ context.Context, list models.SettlementList, leaves []models.SettlementLeaf) error {
	f.lists[list.LeagueID], f.leaves[list.LeagueID] = list, leaves
	return nil
}

func (f *fakeRows) MarkPublished(_ context.Context, id models.LeagueID, _ uint8, _ []byte, _ string, _ []byte, tx string, _ time.Time) (bool, error) {
	if f.failPublish {
		return false, errors.New("the database went away")
	}
	f.published[id] = tx
	list := f.lists[id]
	list.PublishTx = &tx
	f.lists[id] = list
	return true, nil
}

func (f *fakeRows) MarkOffsite(_ context.Context, id models.LeagueID, _ []byte, at time.Time) (bool, error) {
	list := f.lists[id]
	list.OffsiteAt = &at
	f.lists[id] = list
	return true, nil
}

type fakeChain struct {
	publication chainPublication
}

func (f fakeChain) Publication(context.Context, models.League) (chainPublication, error) {
	return f.publication, nil
}

// restoreFixture stores one Base refund file and returns a restorer over it.
func restoreFixture(t *testing.T) (restorer, *fakeRows, string, prizefile.Built, models.LeagueID) {
	t.Helper()
	id := uuid.New()
	contractID := uint64(42)
	header := prizefile.Header{Chain: "eip155:31337", DeploymentID: "lfd1_base", League: id.String(), Reference: "42", Kind: prizefile.KindRefund}
	address := "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
	account, err := prizefile.AccountOf(header.Chain, address)
	if err != nil {
		t.Fatal(err)
	}
	built, err := prizefile.Build(header, []prizefile.Row{{Account: account, Text: address, Amount: big.NewInt(4_750_000)}})
	if err != nil {
		t.Fatal(err)
	}
	files := prizefile.Directory{Root: t.TempDir()}
	key := prizefile.Key(header)
	if err := files.Put(context.Background(), key, built.Data); err != nil {
		t.Fatal(err)
	}
	rows := &fakeRows{lists: map[models.LeagueID]models.SettlementList{}, leaves: map[models.LeagueID][]models.SettlementLeaf{}, published: map[models.LeagueID]string{}}
	r := restorer{
		files:   files,
		leagues: fakeLeagues{id: {ID: id, DeploymentID: "lfd1_base", ContractLeagueID: &contractID}},
		rows:    rows, chain: fakeChain{publication: chainPublication{
			Root: built.Root, Kind: models.SettlementKindRefund, Total: built.Total.String(), ListHash: built.ListHash, Settled: true,
		}}, now: time.Now,
	}
	return r, rows, key, built, id
}

func TestRestorePreviewsWithoutWriting(t *testing.T) {
	r, rows, key, _, _ := restoreFixture(t)
	if got := r.restore(context.Background(), key); got.Status != "would restore" {
		t.Fatalf("outcome %+v", got)
	}
	if len(rows.lists) != 0 {
		t.Fatal("a preview wrote a list")
	}
}

func TestRestoreWritesAPublishedListOnce(t *testing.T) {
	r, rows, key, built, id := restoreFixture(t)
	r.apply = true
	if got := r.restore(context.Background(), key); got.Status != "restored" {
		t.Fatalf("outcome %+v", got)
	}
	list := rows.lists[id]
	if list.Kind != models.SettlementKindRefund || list.Total != "4750000" || string(list.ListHash) != string(built.ListHash[:]) ||
		list.OffsiteAt == nil || rows.published[id] != restoredTx {
		t.Fatalf("list %+v, published %q", list, rows.published[id])
	}
	if leaves := rows.leaves[id]; len(leaves) != 1 || leaves[0].Account != "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" || leaves[0].Amount != "4750000" {
		t.Fatalf("leaves %+v", leaves)
	}
	if got := r.restore(context.Background(), key); got.Status != "present" {
		t.Fatalf("a second run = %+v", got)
	}
}

type publishedLogReader struct {
	head    uint64
	queries []ethereum.FilterQuery
}

func (f *publishedLogReader) BlockNumber(context.Context) (uint64, error) { return f.head, nil }

func (f *publishedLogReader) FilterLogs(_ context.Context, query ethereum.FilterQuery) ([]types.Log, error) {
	f.queries = append(f.queries, query)
	return nil, nil
}

// The publication read starts at the configured first Merkle block and pages
// like the scheduler's refund read, because a provider refuses a scan from 0.
func TestSettlementPublishedLogsPageFromTheConfiguredBlock(t *testing.T) {
	reader := &publishedLogReader{head: gateway.LogPageSize + 200}
	gw := common.HexToAddress("0x00000000000000000000000000000000000000aa")
	if _, err := settlementPublishedLogs(context.Background(), reader, gw, 100, big.NewInt(7)); err != nil {
		t.Fatal(err)
	}
	if len(reader.queries) != 2 || reader.queries[0].FromBlock.Uint64() != 100 || reader.queries[1].ToBlock.Uint64() != reader.head {
		t.Fatalf("queries = %+v", reader.queries)
	}
	topics := reader.queries[0].Topics
	if len(topics) != 2 || topics[1][0] != common.BigToHash(big.NewInt(7)) || reader.queries[0].Addresses[0] != gw {
		t.Fatalf("query = %+v", reader.queries[0])
	}
}

func TestRestoreLeavesAnUnpublishedListUnpublished(t *testing.T) {
	r, rows, key, _, id := restoreFixture(t)
	r.apply, r.chain = true, fakeChain{}
	if got := r.restore(context.Background(), key); got.Status != "restored" {
		t.Fatalf("outcome %+v", got)
	}
	if _, marked := rows.published[id]; marked {
		t.Fatal("a list the chain has not published was marked published")
	}
}

func TestRestoreSkipsWhatItCannotTrust(t *testing.T) {
	ctx := context.Background()
	r, rows, key, built, id := restoreFixture(t)
	r.apply = true

	r.chain = fakeChain{publication: chainPublication{Root: [32]byte{1}, Kind: models.SettlementKindRefund, Total: "4750000", ListHash: [32]byte{1}, Settled: true}}
	if got := r.restore(ctx, key); got.Status != "skipped" || got.Reason != "the chain published another list" {
		t.Fatalf("another root on chain = %+v", got)
	}
	r.chain = fakeChain{publication: chainPublication{Root: built.Root, Kind: models.SettlementKindRefund, Total: built.Total.String(), ListHash: [32]byte{1}, Settled: true}}
	if got := r.restore(ctx, key); got.Status != "skipped" || got.Reason != "the chain published another list" {
		t.Fatalf("another list hash on chain = %+v", got)
	}
	r.chain = fakeChain{}

	rows.lists[id] = models.SettlementList{LeagueID: id, ListHash: []byte{9}}
	if got := r.restore(ctx, key); got.Reason != "the database holds another list" {
		t.Fatalf("another list in the database = %+v", got)
	}
	delete(rows.lists, id)

	r.leagues = fakeLeagues{}
	if got := r.restore(ctx, key); got.Reason != "the database holds no such league" {
		t.Fatalf("a missing league = %+v", got)
	}

	data, _ := r.files.Get(ctx, key)
	moved := "settlements/eip155-31337/1/" + id.String() + "/refund.json"
	if err := r.files.Put(ctx, moved, data); err != nil {
		t.Fatal(err)
	}
	if got := r.restore(ctx, moved); got.Reason != "the file does not sit at its own key" {
		t.Fatalf("a moved file = %+v", got)
	}
	if len(rows.lists) != 0 {
		t.Fatal("a skipped file wrote a list")
	}
}

// The list and its marks commit separately, so a run can stop between them.
// The next run completes the marks instead of reporting the list present.
func TestRestoreCompletesTheMarksOfAnInterruptedRun(t *testing.T) {
	ctx := context.Background()
	r, rows, key, _, id := restoreFixture(t)
	r.apply = true
	rows.failPublish = true
	if got := r.restore(ctx, key); got.Status != "skipped" {
		t.Fatalf("interrupted run = %+v", got)
	}
	rows.failPublish = false

	r.apply = false
	if got := r.restore(ctx, key); got.Status != "would complete" {
		t.Fatalf("preview = %+v", got)
	}
	r.apply = true
	if got := r.restore(ctx, key); got.Status != "completed" {
		t.Fatalf("resumed run = %+v", got)
	}
	if list := rows.lists[id]; rows.published[id] != restoredTx || list.OffsiteAt == nil {
		t.Fatalf("list %+v, published %q", list, rows.published[id])
	}
	if got := r.restore(ctx, key); got.Status != "present" {
		t.Fatalf("a third run = %+v", got)
	}
}

// A list restored before its league published gets its publish mark once the
// chain has the root.
func TestRestoreMarksAListTheChainPublishedLater(t *testing.T) {
	ctx := context.Background()
	r, rows, key, built, id := restoreFixture(t)
	r.apply, r.chain = true, fakeChain{}
	if got := r.restore(ctx, key); got.Status != "restored" {
		t.Fatalf("outcome %+v", got)
	}
	r.chain = fakeChain{publication: chainPublication{
		Root: built.Root, Kind: models.SettlementKindRefund, Total: built.Total.String(), ListHash: built.ListHash, Settled: true,
	}}
	if got := r.restore(ctx, key); got.Status != "completed" || rows.published[id] != restoredTx {
		t.Fatalf("outcome %+v, published %q", got, rows.published[id])
	}
}
