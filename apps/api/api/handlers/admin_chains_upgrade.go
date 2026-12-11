package handlers

import (
	"context"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
)

// upgradeLogReader is the part of an Ethereum client that reads a pending
// proposal's calldata back from its UpgradeProposed event.
type upgradeLogReader interface {
	gateway.LogReader
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
}

var (
	emptyUpgradeDataHash = crypto.Keccak256Hash(nil)
	upgradeProposedTopic = crypto.Keccak256Hash([]byte("UpgradeProposed(address,bytes32,address,bytes)"))
)

// pendingUpgradeCalldata returns the data argument that approveUpgrade must
// repeat. pendingUpgrade() stores only its hash, so a non-empty argument is read
// from the UpgradeProposed event. The scan starts at the block of proposedAt,
// so it reads one or two pages within the provider's eth_getLogs range.
func pendingUpgradeCalldata(ctx context.Context, reader upgradeLogReader, gatewayAddress common.Address, pending gateway.GatewayUpgradeProposal) (string, error) {
	if common.Hash(pending.DataHash) == emptyUpgradeDataHash {
		return "0x", nil
	}
	from, err := lastBlockAtOrBefore(ctx, reader, pending.ProposedAt)
	if err != nil {
		return "", err
	}
	logs, err := gateway.PagedLogs(ctx, reader, from, ethereum.FilterQuery{
		Addresses: []common.Address{gatewayAddress},
		Topics: [][]common.Hash{
			{upgradeProposedTopic},
			{common.BytesToHash(pending.NewImplementation.Bytes())},
			{common.Hash(pending.DataHash)},
			{common.BytesToHash(pending.Proposer.Bytes())},
		},
	})
	if err != nil {
		return "", err
	}
	if len(logs) == 0 {
		return "", fmt.Errorf("no UpgradeProposed event since block %d", from)
	}
	parsed, err := gateway.GatewayMetaData.GetAbi()
	if err != nil {
		return "", err
	}
	values, err := parsed.Events["UpgradeProposed"].Inputs.NonIndexed().Unpack(logs[len(logs)-1].Data)
	if err != nil || len(values) != 1 {
		return "", fmt.Errorf("decode UpgradeProposed data: %w", err)
	}
	data, ok := values[0].([]byte)
	if !ok || crypto.Keccak256Hash(data) != common.Hash(pending.DataHash) {
		return "", fmt.Errorf("UpgradeProposed data does not match the pending hash")
	}
	return hexutil.Encode(data), nil
}

// lastBlockAtOrBefore binary-searches block timestamps, which never decrease.
func lastBlockAtOrBefore(ctx context.Context, reader upgradeLogReader, timestamp uint64) (uint64, error) {
	head, err := reader.BlockNumber(ctx)
	if err != nil {
		return 0, fmt.Errorf("read the current block: %w", err)
	}
	low, high := uint64(0), head
	for low < high {
		middle := low + (high-low+1)/2
		header, err := reader.HeaderByNumber(ctx, new(big.Int).SetUint64(middle))
		if err != nil {
			return 0, fmt.Errorf("read block %d: %w", middle, err)
		}
		if header.Time <= timestamp {
			low = middle
		} else {
			high = middle - 1
		}
	}
	return low, nil
}
