package main

import (
	"context"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type refundLogReaderFake struct {
	head    uint64
	queries []ethereum.FilterQuery
}

func (f *refundLogReaderFake) BlockNumber(context.Context) (uint64, error) {
	return f.head, nil
}

func (f *refundLogReaderFake) FilterLogs(_ context.Context, query ethereum.FilterQuery) ([]types.Log, error) {
	f.queries = append(f.queries, query)
	return nil, nil
}

func TestRefundLogsPagesTheConfiguredHistoryRange(t *testing.T) {
	fake := &refundLogReaderFake{head: gatewayLogPageSize*2 + 100}
	address := common.HexToAddress("0x000000000000000000000000000000000000dEaD")
	id := big.NewInt(17)

	if _, err := refundLogs(context.Background(), fake, address, 100, id); err != nil {
		t.Fatal(err)
	}

	want := [][2]uint64{
		{100, gatewayLogPageSize + 99},
		{gatewayLogPageSize + 100, gatewayLogPageSize*2 + 99},
		{gatewayLogPageSize*2 + 100, gatewayLogPageSize*2 + 100},
	}
	if len(fake.queries) != len(want) {
		t.Fatalf("FilterLogs calls = %d, want %d", len(fake.queries), len(want))
	}
	for i, query := range fake.queries {
		if query.FromBlock == nil || query.ToBlock == nil || query.FromBlock.Uint64() != want[i][0] || query.ToBlock.Uint64() != want[i][1] {
			t.Fatalf("query %d range = [%v, %v], want %v", i, query.FromBlock, query.ToBlock, want[i])
		}
		if len(query.Addresses) != 1 || query.Addresses[0] != address {
			t.Fatalf("query %d addresses = %v, want [%s]", i, query.Addresses, address.Hex())
		}
		if len(query.Topics) != 2 || len(query.Topics[0]) != 3 || len(query.Topics[1]) != 1 || query.Topics[1][0] != common.BigToHash(id) {
			t.Fatalf("query %d topics = %v", i, query.Topics)
		}
	}
}

// A refund list is published once, so one that misses a join must not go out.
func TestRefundCoversPoolRefusesAListShortOfThePool(t *testing.T) {
	rows := []prizefile.Row{{Amount: big.NewInt(9_500_000)}, {Amount: big.NewInt(4_000_000)}}
	if err := refundCoversPool(rows, big.NewInt(1_000_000), big.NewInt(14_500_000)); err != nil {
		t.Fatalf("a complete list with its seed: %v", err)
	}
	if err := refundCoversPool(rows[:1], big.NewInt(1_000_000), big.NewInt(14_500_000)); err == nil {
		t.Fatal("a list that misses a join passed")
	}
	if err := refundCoversPool(rows, new(big.Int), big.NewInt(14_500_000)); err == nil {
		t.Fatal("a list that misses the seed passed")
	}
	if err := refundCoversPool(rows, big.NewInt(1_000_000), big.NewInt(14_000_000)); err == nil {
		t.Fatal("a list above the pool passed")
	}
}

// A Base prize leaf pays an EVM address, so a leaderboard wallet that is not
// one stops the publish instead of paying the zero address.
func TestBaseRowRefusesAWalletThatIsNotAnEVMAddress(t *testing.T) {
	if _, err := baseRow("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", big.NewInt(1)); err == nil {
		t.Fatal("a Solana wallet became a Base prize leaf")
	}
	wallet := "0x00000000000000000000000000000000000000Ab"
	row, err := baseRow(wallet, big.NewInt(5))
	if err != nil || row.Text != strings.ToLower(wallet) || row.Amount.Int64() != 5 {
		t.Fatalf("row = %+v, %v", row, err)
	}
}

func TestPrizeRowsPaysAFixedSplitOnBaseAndSolana(t *testing.T) {
	pool := big.NewInt(100_000_000)
	want := []int64{50_000_000, 30_000_000, 6_666_666, 6_666_666, 6_666_666}
	for _, tc := range []struct {
		name    string
		wallets []string
		row     func(string, *big.Int) (prizefile.Row, error)
	}{
		{
			name: "Base",
			wallets: []string{
				"0x0000000000000000000000000000000000000001",
				"0x0000000000000000000000000000000000000002",
				"0x0000000000000000000000000000000000000003",
				"0x0000000000000000000000000000000000000004",
				"0x0000000000000000000000000000000000000005",
			},
			row: baseRow,
		},
		{
			name: "Solana",
			wallets: []string{
				(solanatx.PublicKey{1}).String(),
				(solanatx.PublicKey{2}).String(),
				(solanatx.PublicKey{3}).String(),
				(solanatx.PublicKey{4}).String(),
				(solanatx.PublicKey{5}).String(),
			},
			row: solanaRow,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			league := models.League{ID: uuid.New(), FixedPrizeSplitBps: pgarray.IntArray{5000, 3000, 2000}}
			fs := newFakeStore()
			for i, rank := range []int{1, 2, 3, 3, 3} {
				fs.leaderboards[league.ID] = append(fs.leaderboards[league.ID], models.LeagueLeaderboard{
					LeagueID: league.ID, Rank: rank, WalletAddress: tc.wallets[i],
				})
			}
			rows, err := prizeRows(context.Background(), fs, league, pool, 500, tc.row)
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != len(want) {
				t.Fatalf("rows = %d, want %d", len(rows), len(want))
			}
			for i, row := range rows {
				if row.Amount.Int64() != want[i] {
					t.Fatalf("row %d amount = %s, want %d", i, row.Amount, want[i])
				}
			}
		})
	}
}

// settlementSenderFake is a signer whose sent transaction never mines.
type settlementSenderFake struct {
	confirmed, pending uint64
	balance, gasPrice  *big.Int
}

func (f *settlementSenderFake) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return orZero(f.balance), nil
}

func (f *settlementSenderFake) SuggestGasPrice(context.Context) (*big.Int, error) {
	return orZero(f.gasPrice), nil
}

func (f *settlementSenderFake) PendingNonceAt(context.Context, common.Address) (uint64, error) {
	return f.pending, nil
}

func (f *settlementSenderFake) NonceAt(context.Context, common.Address, *big.Int) (uint64, error) {
	return f.confirmed, nil
}

func (f *settlementSenderFake) TransactionReceipt(context.Context, common.Hash) (*types.Receipt, error) {
	return nil, ethereum.NotFound
}

func (f *settlementSenderFake) CodeAt(context.Context, common.Address, *big.Int) ([]byte, error) {
	return nil, nil
}

// A send whose receipt does not arrive in time fails the pass, and while it is
// pending the next publish skips instead of sending a second transaction.
func TestSendSettlementTxSkipsWhileTheSignerHasAPendingTransaction(t *testing.T) {
	signer := &settlementSenderFake{confirmed: 4, pending: 4}
	sent := 0
	send := func() (*types.Transaction, error) {
		sent++
		signer.pending++
		return types.NewTx(&types.LegacyTx{Nonce: signer.confirmed}), nil
	}
	receipt, err := sendSettlementTx(context.Background(), signer, common.Address{1}, signerhealth.PublishSettlement, 10*time.Millisecond, send)
	if err == nil || receipt != nil || sent != 1 {
		t.Fatalf("an unmined send = %v, %v after %d sends, want a timeout after one", receipt, err, sent)
	}
	receipt, err = sendSettlementTx(context.Background(), signer, common.Address{1}, signerhealth.PublishSettlement, 10*time.Millisecond, send)
	if err != nil || receipt != nil || sent != 1 {
		t.Fatalf("a send behind a pending transaction = %v, %v after %d sends, want a skip", receipt, err, sent)
	}
}

func TestRepeatedAccountIsRefusedOnBaseOnly(t *testing.T) {
	league := models.League{ID: uuid.New(), FixedPrizeSplitBps: pgarray.IntArray{6000, 4000}}
	storeWith := func(wallets ...string) *fakeStore {
		fs := newFakeStore()
		for i, wallet := range wallets {
			fs.leaderboards[league.ID] = append(fs.leaderboards[league.ID], models.LeagueLeaderboard{
				LeagueID: league.ID, Rank: i + 1, WalletAddress: wallet,
			})
		}
		return fs
	}

	fs := storeWith("0x00000000000000000000000000000000000000Aa", "0x00000000000000000000000000000000000000aA")
	_, err := basePrizeRows(context.Background(), fs, league, big.NewInt(100_000_000))
	if err == nil || !strings.Contains(err.Error(), "0x00000000000000000000000000000000000000aa") || !strings.Contains(err.Error(), "league_participants") {
		t.Fatalf("err = %v, want a refusal naming the repeated account", err)
	}

	// Two Solana players can share one wallet, and each leaf pays one entry.
	shared := (solanatx.PublicKey{7}).String()
	solana, err := prizeRows(context.Background(), storeWith(shared, shared), league, big.NewInt(100_000_000), 500, solanaRow)
	if err != nil || len(solana) != 2 || solana[0].Account != solana[1].Account {
		t.Fatalf("solana rows = %+v, err %v, want two leaves for the shared wallet", solana, err)
	}
}

// The publish paths need a bound Gateway or an RPC, so the scoping is pinned in
// the source: Base publishes through basePrizeRows, and Solana never reaches the
// refusal (issue #306, issue #453).
func TestOnlyBaseRefusesARepeatedWinner(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	merkle, solana := read("merkle.go"), read("solana.go")
	if !strings.Contains(merkle, "rows, err = basePrizeRows(ctx, s, league, onChain.Prizepool)") {
		t.Error("the Base prize branch of merkle.go no longer builds its list through basePrizeRows")
	}
	if n := strings.Count(merkle, "prizeRows(ctx, s, league, pool, distribution.OwnerFeeBps, baseRow)"); n != 1 {
		t.Errorf("merkle.go builds a Base prize list %d times outside basePrizeRows' one call, want exactly 1", n)
	}
	if strings.Contains(solana, "basePrizeRows") || strings.Contains(solana, "refuseRepeatedBaseWinner") {
		t.Error("solana.go reaches the Base repeat refusal; a Solana wallet may hold two leaves")
	}
}
