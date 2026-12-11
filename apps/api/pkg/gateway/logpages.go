package gateway

import (
	"context"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/core/types"
)

// LogPageSize bounds each eth_getLogs request. The provider accepts this range.
const LogPageSize = uint64(49_000)

// LogReader is the part of an Ethereum client that PagedLogs reads.
type LogReader interface {
	BlockNumber(ctx context.Context) (uint64, error)
	FilterLogs(ctx context.Context, query ethereum.FilterQuery) ([]types.Log, error)
}

// PagedLogs returns the logs that query's addresses and topics match from
// block from through the current head, read in pages of LogPageSize blocks.
// It ignores query's own block range.
func PagedLogs(ctx context.Context, reader LogReader, from uint64, query ethereum.FilterQuery) ([]types.Log, error) {
	head, err := reader.BlockNumber(ctx)
	if err != nil {
		return nil, fmt.Errorf("read the current block: %w", err)
	}
	var logs []types.Log
	for start := from; start <= head; start += LogPageSize {
		end := start + LogPageSize - 1
		if end < start || end > head {
			end = head
		}
		page := query
		page.BlockHash = nil
		page.FromBlock = new(big.Int).SetUint64(start)
		page.ToBlock = new(big.Int).SetUint64(end)
		found, err := reader.FilterLogs(ctx, page)
		if err != nil {
			return nil, fmt.Errorf("filter blocks %d-%d: %w", start, end, err)
		}
		logs = append(logs, found...)
		if end == head {
			break
		}
	}
	return logs, nil
}
