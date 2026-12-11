package main

import (
	"bytes"
	"context"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func settlementLog(logIndex uint) types.Log {
	return types.Log{BlockNumber: 50, TxHash: common.HexToHash("0x5e771e"), Index: logIndex}
}

func storedList(t *testing.T, s *fakeStore, id models.LeagueID, root byte) {
	t.Helper()
	err := s.Settlement().SaveList(context.Background(), models.SettlementList{
		LeagueID: id, Kind: models.SettlementKindPrize, Root: bytes.Repeat([]byte{root}, 32), Total: "30", ListHash: make([]byte, 32),
	}, []models.SettlementLeaf{{LeagueID: id, LeafIndex: 0, Account: "0xabc", Amount: "30"}})
	if err != nil {
		t.Fatal(err)
	}
}

// A publication marks the stored list once; a replay is a no-op.
func TestSettlementPublished_MarksTheStoredListOnce(t *testing.T) {
	s, id := storeWithChainLeague(t, 9)
	storedList(t, s, id, 1)
	ev := &gateway.GatewaySettlementPublished{
		LeagueId: big.NewInt(9), Root: [32]byte(bytes.Repeat([]byte{1}, 32)), Total: big.NewInt(30), Released: big.NewInt(0), Raw: settlementLog(1),
	}
	for range 2 {
		if err := handleSettlementPublished(context.Background(), s, ev); err != nil {
			t.Fatal(err)
		}
	}
	list, _ := s.Settlement().GetList(context.Background(), id)
	if list.PublishTx == nil || *list.PublishTx != ev.Raw.TxHash.Hex() {
		t.Fatalf("list = %+v, want it published by %s", list, ev.Raw.TxHash.Hex())
	}
}

// A root the server did not build leaves the list unpublished for an operator.
func TestSettlementPublished_AnotherRootLeavesTheListUnpublished(t *testing.T) {
	s, id := storeWithChainLeague(t, 9)
	storedList(t, s, id, 1)
	ev := &gateway.GatewaySettlementPublished{
		LeagueId: big.NewInt(9), Root: [32]byte(bytes.Repeat([]byte{2}, 32)), Total: big.NewInt(30), Released: big.NewInt(0), Raw: settlementLog(1),
	}
	var err error
	output := captureSchedulerOutput(t, func() { err = handleSettlementPublished(context.Background(), s, ev) })
	if err != nil {
		t.Fatal(err)
	}
	if list, _ := s.Settlement().GetList(context.Background(), id); list.PublishTx != nil {
		t.Fatalf("list = %+v, want it unpublished", list)
	}
	if !strings.Contains(output, `"level":"ERROR"`) || !strings.Contains(output, id.String()) || !strings.Contains(output, "restore-settlements") {
		t.Fatalf("log = %s, want an ERROR naming the league and restore-settlements", output)
	}
}

func TestSettlementPublished_AnyDifferentMetadataLeavesTheListUnpublished(t *testing.T) {
	for name, mutate := range map[string]func(*gateway.GatewaySettlementPublished){
		"kind":      func(ev *gateway.GatewaySettlementPublished) { ev.Refund = true },
		"total":     func(ev *gateway.GatewaySettlementPublished) { ev.Total = big.NewInt(31) },
		"list hash": func(ev *gateway.GatewaySettlementPublished) { ev.ListHash[0] = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			s, id := storeWithChainLeague(t, 9)
			storedList(t, s, id, 1)
			ev := &gateway.GatewaySettlementPublished{
				LeagueId: big.NewInt(9), Root: [32]byte(bytes.Repeat([]byte{1}, 32)), Total: big.NewInt(30), Released: big.NewInt(0), Raw: settlementLog(1),
			}
			mutate(ev)
			if err := handleSettlementPublished(context.Background(), s, ev); err != nil {
				t.Fatal(err)
			}
			if list, _ := s.Settlement().GetList(context.Background(), id); list.PublishTx != nil {
				t.Fatalf("list = %+v, want it unpublished", list)
			}
		})
	}
}

func TestSettlementClaimedAndLeagueCancelled_RecordTheChainFact(t *testing.T) {
	s, id := storeWithChainLeague(t, 9)
	storedList(t, s, id, 1)
	claim := &gateway.GatewaySettlementClaimed{LeagueId: big.NewInt(9), Index: big.NewInt(0), Amount: big.NewInt(30), Raw: settlementLog(2)}
	if err := handleSettlementClaimed(context.Background(), s, claim); err != nil {
		t.Fatal(err)
	}
	leaves, _ := s.Settlement().Leaves(context.Background(), id)
	if leaves[0].ClaimTx == nil {
		t.Fatal("the claimed leaf is not marked")
	}
	cancel := &gateway.GatewayLeagueCancelled{LeagueId: big.NewInt(9), RefundedTotal: big.NewInt(0), Raw: settlementLog(3)}
	if err := handleLeagueCancelled(context.Background(), s, cancel); err != nil {
		t.Fatal(err)
	}
	if s.leagues[id].CancelledAt == nil {
		t.Fatal("the cancellation is not recorded")
	}
	unknown := &gateway.GatewayLeagueCancelled{LeagueId: big.NewInt(404), RefundedTotal: big.NewInt(0), Raw: settlementLog(4)}
	if err := handleLeagueCancelled(context.Background(), s, unknown); err != nil {
		t.Fatalf("a league with no row must be skipped, got %v", err)
	}
}
