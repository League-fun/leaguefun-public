package handlers

import (
	"context"
	"errors"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
)

// upgradeChainFake has one block every 2 seconds from timestamp 0.
type upgradeChainFake struct {
	head      uint64
	logs      []types.Log
	logErr    error
	queries   []ethereum.FilterQuery
	headerHit int
}

func (fake *upgradeChainFake) BlockNumber(context.Context) (uint64, error) { return fake.head, nil }

func (fake *upgradeChainFake) HeaderByNumber(_ context.Context, number *big.Int) (*types.Header, error) {
	fake.headerHit++
	return &types.Header{Number: number, Time: number.Uint64() * 2}, nil
}

func (fake *upgradeChainFake) FilterLogs(_ context.Context, query ethereum.FilterQuery) ([]types.Log, error) {
	fake.queries = append(fake.queries, query)
	if fake.logErr != nil {
		return nil, fake.logErr
	}
	return fake.logs, nil
}

func upgradeProposedLog(t *testing.T, data []byte) types.Log {
	t.Helper()
	parsed, err := gateway.GatewayMetaData.GetAbi()
	if err != nil {
		t.Fatal(err)
	}
	packed, err := parsed.Events["UpgradeProposed"].Inputs.NonIndexed().Pack(data)
	if err != nil {
		t.Fatal(err)
	}
	return types.Log{Data: packed}
}

func TestPendingUpgradeCalldataNeedsNoLogsForEmptyData(t *testing.T) {
	fake := &upgradeChainFake{head: 10_000_000}
	pending := gateway.GatewayUpgradeProposal{Exists: true, DataHash: emptyUpgradeDataHash}
	data, err := pendingUpgradeCalldata(context.Background(), fake, common.Address{}, pending)
	if err != nil || data != "0x" {
		t.Fatalf("data = %q, err = %v; want 0x", data, err)
	}
	if len(fake.queries) != 0 || fake.headerHit != 0 {
		t.Fatalf("read the chain for empty data: %d log queries, %d headers", len(fake.queries), fake.headerHit)
	}
}

func TestPendingUpgradeCalldataScansFromTheProposalBlock(t *testing.T) {
	data := []byte{0xde, 0xad, 0xbe, 0xef}
	fake := &upgradeChainFake{head: 48_000_000}
	fake.logs = []types.Log{upgradeProposedLog(t, data)}
	pending := gateway.GatewayUpgradeProposal{Exists: true, ProposedAt: 2 * 47_990_000, DataHash: crypto.Keccak256Hash(data)}

	got, err := pendingUpgradeCalldata(context.Background(), fake, common.Address{}, pending)
	if err != nil || got != "0xdeadbeef" {
		t.Fatalf("data = %q, err = %v; want 0xdeadbeef", got, err)
	}
	if len(fake.queries) != 1 || fake.queries[0].FromBlock.Uint64() != 47_990_000 {
		t.Fatalf("queries = %+v; want one page from block 47990000", fake.queries)
	}
	if fake.headerHit > 30 {
		t.Fatalf("binary search read %d headers", fake.headerHit)
	}
}

func TestPendingUpgradeCalldataRejectsDataThatMissesTheHash(t *testing.T) {
	fake := &upgradeChainFake{head: 100}
	fake.logs = []types.Log{upgradeProposedLog(t, []byte{0x01})}
	pending := gateway.GatewayUpgradeProposal{Exists: true, ProposedAt: 100, DataHash: crypto.Keccak256Hash([]byte{0x02})}
	if _, err := pendingUpgradeCalldata(context.Background(), fake, common.Address{}, pending); err == nil {
		t.Fatal("accepted event data whose hash differs from the pending proposal")
	}
}

func TestPendingUpgradeCalldataReportsAFailedLogRead(t *testing.T) {
	fake := &upgradeChainFake{head: 100, logErr: errors.New("range too large")}
	pending := gateway.GatewayUpgradeProposal{Exists: true, ProposedAt: 100, DataHash: crypto.Keccak256Hash([]byte{0x02})}
	if _, err := pendingUpgradeCalldata(context.Background(), fake, common.Address{}, pending); err == nil {
		t.Fatal("a failed log read returned no error")
	}
}
