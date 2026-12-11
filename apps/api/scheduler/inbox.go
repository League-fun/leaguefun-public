package main

// Exactly-once event inbox.
//
// UNIQUE(tx_hash, log_index) on contract_events identifies every on-chain log.
// processOnce claims that identity and runs a handler's core write in the same
// transaction, so a money write and its processed marker commit or fail
// together: a crash leaves neither, a replay finds the marker and skips.
//
// The settlement handlers (PrizeDistributed, Claimed, the referral mirrors) and
// ProBought route through processOnce, so none can forget the inserted-guard and
// re-run a money write. handlePlayerApplied is the exception: its core is
// followed by a best-effort tail that cannot share one Postgres transaction, so
// it checks the inbox at entry and marks last. See playerapplied.go.

import (
	"context"
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// eventMarker builds the contract_events inbox row for an on-chain log. Payload
// is "{}": the row exists for its UNIQUE(tx_hash, log_index) idempotency key,
// not its contents. block_number and event_name give operators an audit trail.
func eventMarker(blockNumber uint64, txHash string, logIndex uint, eventName string) models.ContractEvent {
	return models.ContractEvent{
		BlockNumber: blockNumber,
		TxHash:      txHash,
		LogIndex:    int(logIndex),
		EventName:   eventName,
		Payload:     "{}",
	}
}

// processOnce runs core inside one transaction guarded by the contract_events
// inbox. It claims the marker's (tx_hash, log_index) and runs core only on the
// first delivery, so core's writes commit atomically with the marker. On a
// replay the marker already exists and core is skipped: skipped=true, err=nil.
func processOnce(ctx context.Context, s store.Store, marker models.ContractEvent, core func(tx store.Store) error) (skipped bool, err error) {
	err = s.WithTx(ctx, func(tx store.Store) error {
		inserted, mErr := tx.ContractEvent().MarkProcessed(ctx, marker)
		if mErr != nil {
			return fmt.Errorf("MarkProcessed: %w", mErr)
		}
		if !inserted {
			skipped = true
			return nil
		}
		return core(tx)
	})
	return skipped, err
}
