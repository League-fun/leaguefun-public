package main

// HTTP catch-up scan and chain-sync cursor management.
//
// processNewEvents is the reliability backstop of the sync subsystem: it runs
// on startup, after every WS reconnect, on each sweep tick, and behind the
// POST /sync dev endpoint, re-reading [cursor+1, safeHead] over HTTP and
// re-processing anything the WS dropped. Fully idempotent (the contract_events
// inbox plus each handler's replay guards), so the cursor only bounds how much
// work a restart repeats; it never carries correctness.
//
// Two cursor rules: "cursor at head" is not a chain reset, or every quiet
// restart replays every past event; and a transient Claimed amount mismatch
// aborts the chunk without advancing the cursor, while the permanent
// duplicate-contract-id variant advances past the event, or the cursor wedges
// forever.

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// processNewEvents scans from the last processed block to the confirmed head
// and handles every event in that range.
//
// ctx is consulted only at chunk boundaries, to stop starting new work once
// shutdown begins. The RPC and DB calls run on context.Background() so a chunk
// in flight is never cancelled mid-scan; the cursor commits at each chunk's
// end, so aborting between chunks re-scans at most one chunk next startup.
func processNewEvents(ctx context.Context, s store.Store, gwClient *gateway.Client, confirmations uint64) error {
	bg := context.Background()

	currentBlock, err := gwClient.GetBlockNumber(bg)
	if err != nil {
		return fmt.Errorf("failed to get current block: %w", err)
	}

	state, err := s.ChainSyncState().Get(bg)
	if err != nil {
		return fmt.Errorf("failed to get chain sync state: %w", err)
	}

	// Reorg gate: never scan or advance the cursor within `confirmations` blocks
	// of the head. Because the cursor only ever reaches safeHead, a reorg
	// shallower than that rewrites only blocks the cursor has not reached, so
	// catch-up re-scans them with their canonical content and never commits a
	// non-canonical event. confirmations==0 makes safeHead the current block, for
	// instant-finality dev chains.
	safeHead := currentBlock
	if confirmations > 0 {
		if currentBlock < confirmations {
			safeHead = 0 // chain too short — nothing is confirmed yet
		} else {
			safeHead = currentBlock - confirmations
		}
	}

	startBlock := state.LastProcessedBlock + 1
	if startBlock > safeHead {
		// Two cases share startBlock > safeHead: the chain head went backwards
		// (Hardhat restarted, or a stale RPC height), a real reset that rewinds the
		// cursor to 0; or the cursor is already within `confirmations` of the head,
		// which is nothing to do. Treating the second as a reset would replay every
		// past event on every quiet restart. The backwards check compares against the
		// true head, not safeHead, so the gate's offset never trips the reset path.
		if currentBlock < state.LastProcessedBlock {
			logf("Warning: last_processed_block (%d) > current block (%d) — chain may have been reset, re-scanning from 0\n",
				state.LastProcessedBlock, currentBlock)
			if err := s.ChainSyncState().Update(bg, 0); err != nil {
				return fmt.Errorf("failed to reset chain sync state: %w", err)
			}
			startBlock = 0
		} else {
			return markBaseIngested(bg, gwClient, safeHead)
		}
	}

	for chunkStart := startBlock; chunkStart <= safeHead; chunkStart += gatewayLogPageSize {
		// Stop before starting the next chunk once shutdown has cancelled ctx; the
		// previous chunk's cursor is committed. nil, not ctx.Err(), so the sweep path
		// sees a clean shutdown rather than an error that triggers a reconnect.
		if ctx.Err() != nil {
			logln("Catch-up: shutdown signal received — stopping between chunks")
			return nil
		}

		chunkEnd := chunkStart + gatewayLogPageSize - 1
		if chunkEnd > safeHead {
			chunkEnd = safeHead
		}

		// One batched eth_getLogs for every event type, demultiplexed by topic[0].
		// Each parsed slice stays in ascending block order.
		logs, err := fetchGatewayLogs(bg, gwClient, chunkStart, chunkEnd)
		if err != nil {
			return fmt.Errorf("failed to filter Gateway logs (blocks %d-%d): %w", chunkStart, chunkEnd, err)
		}
		parsed, err := parseGatewayLogs(gwClient, logs)
		if err != nil {
			return fmt.Errorf("failed to parse Gateway logs (blocks %d-%d): %w", chunkStart, chunkEnd, err)
		}

		// Process LeagueCreated
		for _, ev := range parsed.leagues {
			logf("Catch-up: LeagueCreated - ID: %s, Creator: %s\n", ev.LeagueId.String(), ev.Creator.Hex())
			if err := handleLeagueCreated(bg, s, gwClient, ev); err != nil {
				return fmt.Errorf("catch-up handleLeagueCreated block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Process PlayerApplied
		for _, ev := range parsed.players {
			logf("Catch-up: PlayerApplied - League: %s, Player: %s\n", ev.LeagueId.String(), ev.Player.Hex())
			if err := handlePlayerApplied(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handlePlayerApplied block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Process LeagueSponsored
		for _, ev := range parsed.sponsorships {
			logf("Catch-up: LeagueSponsored - League: %s, Amount: %s\n", ev.LeagueId.String(), ev.Amount.String())
			// This chunk's LeagueCreated events already ran, so a missing row
			// here is permanent and must not stall the rest of the chunk.
			if err := handleLeagueSponsored(bg, s, ev, false); err != nil {
				return fmt.Errorf("catch-up handleLeagueSponsored block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Process PrizeDistributed
		for _, ev := range parsed.prizes {
			logf("Catch-up: PrizeDistributed - League: %s, Players: %d\n", ev.LeagueId.String(), len(ev.Players))
			if err := handlePrizeDistributed(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handlePrizeDistributed block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Process Claimed
		claimAborted := false
		for _, ev := range parsed.claims {
			logf("Catch-up: Claimed - Player: %s, Amount: %s\n", ev.Player.Hex(), ev.Amount.String())
			if err := handleClaimed(bg, s, ev); err != nil {
				if errors.Is(err, errClaimedAmountMismatch) {
					// Transient mismatch (PrizeDistributed not yet processed):
					// abort the chunk and leave the cursor so this block is
					// re-scanned. Permanent (PrizeDistributed was skipped for a
					// duplicate contract id, so no reward row will ever land
					// without manual reconciliation): skip the event and advance,
					// or the cursor wedges forever. Log loudly either way.
					permanent, permErr := isPermanentClaimMismatch(bg, s, ev.Player.Hex())
					if permErr != nil {
						return fmt.Errorf("catch-up isPermanentClaimMismatch block %d: %w", ev.Raw.BlockNumber, permErr)
					}
					if permanent {
						logf("ERROR: Catch-up: Claimed amount mismatch in block %d for wallet %s — PERMANENT (duplicate-contract-id PrizeDistributed orphaned); advancing past event, manual reconciliation required (tx=%s)\n",
							ev.Raw.BlockNumber, ev.Player.Hex(), ev.Raw.TxHash.Hex())
						continue
					}
					logf("Catch-up: Claimed amount mismatch in block %d — aborting chunk %d-%d, cursor not advanced\n",
						ev.Raw.BlockNumber, chunkStart, chunkEnd)
					claimAborted = true
					break
				}
				return fmt.Errorf("catch-up handleClaimed block %d: %w", ev.Raw.BlockNumber, err)
			}
		}
		if claimAborted {
			return nil // transient mismatch — leave cursor put so we re-scan this block
		}

		// Process ProBought
		for _, ev := range parsed.pros {
			logf("Catch-up: ProBought - Buyer: %s, Amount: %s\n", ev.Buyer.Hex(), ev.Amount.String())
			if err := handleProBought(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handleProBought block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Process ReferralAccrued. handleReferralAccrued logs and skips every
		// non-fatal failure, so an error here is a genuine infrastructure error.
		for _, ev := range parsed.referralAccrued {
			logf("Catch-up: ReferralAccrued - League: %s, Referrer: %s, Amount: %s\n", ev.LeagueId.String(), ev.Referrer.Hex(), ev.Amount.String())
			if err := handleReferralAccruedWithClient(bg, s, gwClient, ev); err != nil {
				return fmt.Errorf("catch-up handleReferralAccrued block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Process ReferralClaimed
		for _, ev := range parsed.referralClaimed {
			logf("Catch-up: ReferralClaimed - Referrer: %s, Amount: %s\n", ev.Referrer.Hex(), ev.Amount.String())
			if err := handleReferralClaimed(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handleReferralClaimed block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		// Cancels run before publications, and publications before claims, as
		// the chain ordered them.
		for _, ev := range parsed.cancels {
			if err := handleLeagueCancelled(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handleLeagueCancelled block %d: %w", ev.Raw.BlockNumber, err)
			}
		}
		for _, ev := range parsed.publications {
			if err := handleSettlementPublished(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handleSettlementPublished block %d: %w", ev.Raw.BlockNumber, err)
			}
		}
		for _, ev := range parsed.settlementClaims {
			if err := handleSettlementClaimed(bg, s, ev); err != nil {
				return fmt.Errorf("catch-up handleSettlementClaimed block %d: %w", ev.Raw.BlockNumber, err)
			}
		}

		if err := s.ChainSyncState().Update(bg, chunkEnd); err != nil {
			return fmt.Errorf("failed to update chain sync state: %w", err)
		}
	}

	return markBaseIngested(bg, gwClient, safeHead)
}

// markBaseIngested records that every Gateway event through block has been
// applied, as the chain time of that block.
func markBaseIngested(ctx context.Context, gwClient *gateway.Client, block uint64) error {
	header, err := gwClient.EthClient.HeaderByNumber(ctx, new(big.Int).SetUint64(block))
	if err != nil {
		return fmt.Errorf("failed to read block %d header: %w", block, err)
	}
	markIngested(baseReader, time.Unix(int64(header.Time), 0))
	return nil
}
