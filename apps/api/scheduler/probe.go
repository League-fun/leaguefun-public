package main

// WS-miss probe.
//
// The detection half of the subscription's three-tier liveness (see
// runSubscription in sync.go): it scans the recent block window over HTTP and
// compares every on-chain Gateway event against the set delivered over the
// live WebSocket (seenViaWS). An event on chain that never arrived over WS
// means the subscription is silently broken, and the probe forces a reconnect.
// A block-delta staleness heuristic cannot do this job: on a real chain the
// head advances every ~2s regardless of Gateway activity.
//
// The probe also owns the safe cursor-advance ceiling, including the
// retired-proxy settlement logs the WS can never verify.

import (
	"context"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/ethereum/go-ethereum/common"
)

// eventKey identifies an on-chain event by (block, log index) so the probe
// can compare HTTP-filter results against the set of events delivered via WS.
type eventKey struct {
	block uint64
	idx   uint
}

// probeForMissedEvents scans the most recent probeWindowBlocks (minus a buffer
// for in-flight WS deliveries) over HTTP and checks that every on-chain
// Gateway event was also delivered over WS. Returns a description of the
// lowest missed event, or "" when the WS is delivering everything, plus
// verifiedThrough: the highest block the catch-up cursor may safely advance
// to (0 when nothing was verified: an error, or no window scanned).
func probeForMissedEvents(
	ctx context.Context,
	gwClient *gateway.Client,
	seenViaWS map[eventKey]struct{},
	subStart uint64,
	cursor uint64,
	windowBlocks uint64,
	bufferBlocks uint64,
) (missed string, verifiedThrough uint64, err error) {
	pCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	current, err := gwClient.GetBlockNumber(pCtx)
	if err != nil {
		return "", 0, fmt.Errorf("GetBlockNumber: %w", err)
	}
	if current <= bufferBlocks {
		return "", 0, nil // chain hasn't produced enough blocks yet
	}
	end := current - bufferBlocks

	var start uint64
	if end > windowBlocks {
		start = end - windowBlocks + 1
	}
	// Don't probe before subStart+1 — those blocks were handled by the
	// catch-up scan in processNewEvents, not the WS subscription.
	if start < subStart+1 {
		start = subStart + 1
	}
	if start > end {
		return "", 0, nil // window empty (chain barely advanced past sub start)
	}

	// One batched eth_getLogs for every event type, demultiplexed by topic[0].
	logs, err := fetchGatewayLogs(pCtx, gwClient, start, end)
	if err != nil {
		return "", 0, fmt.Errorf("filter Gateway logs: %w", err)
	}
	parsed, err := parseGatewayLogs(gwClient, logs)
	if err != nil {
		return "", 0, fmt.Errorf("parse Gateway logs: %w", err)
	}

	missed, verifiedThrough = classifyProbeLogs(parsed, seenViaWS, end)
	return missed, contiguousCeiling(start, cursor, verifiedThrough), nil
}

// contiguousCeiling returns 0 when the window starts above cursor+1. The probe
// did not scan the blocks between, so a sweep-only log there would be skipped.
// This happens when the sweep fails long enough for the window to pass the cursor.
func contiguousCeiling(start, cursor, verifiedThrough uint64) uint64 {
	if start > cursor+1 {
		return 0
	}
	return verifiedThrough
}

// classifyProbeLogs is the pure decision half of probeForMissedEvents, split
// from the RPC plumbing so it is unit-testable without a live node.
//
// Every event type is scanned fully and the lowest-block miss is recorded,
// because the safe cursor ceiling on a miss is (lowestMissed - 1): every event
// strictly below it is provably accounted for. Short-circuiting on the first
// miss found could report a higher block from a later-scanned type.
func classifyProbeLogs(parsed gatewayLogs, seenViaWS map[eventKey]struct{}, end uint64) (missed string, verifiedThrough uint64) {
	var (
		lowestMissed uint64
		missedFound  bool
		missedDesc   string
	)
	record := func(block uint64, idx uint, txHash common.Hash, name string) {
		if !missedFound || block < lowestMissed {
			lowestMissed = block
			missedFound = true
			missedDesc = fmt.Sprintf("WS missed %s at block %d log %d (tx=%s)", name, block, idx, txHash.Hex())
		}
	}

	// Retired-proxy settlement logs are unverifiable here: the eth_getLogs filter
	// spans the retired lineage, but the WS Watch* subscriptions are bound to the
	// current proxy, so such a log can never appear in seenViaWS. Recording it as
	// a miss would force a reconnect on every probe pass. Instead it only caps the
	// cursor ceiling below its block, so the catch-up sweep (which does ingest
	// retired logs) still sees it. Self-clearing once the log leaves the window.
	var (
		lowestUnverifiable uint64
		unverifiableFound  bool
	)
	recordUnverifiable := func(block uint64) {
		if !unverifiableFound || block < lowestUnverifiable {
			lowestUnverifiable = block
			unverifiableFound = true
		}
	}
	// ceilingBelow is the highest block safely verified when `block` itself is not.
	ceilingBelow := func(block uint64) uint64 {
		if block == 0 {
			return 0
		}
		return block - 1
	}

	for _, ev := range parsed.leagues {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; !seen {
			record(k.block, k.idx, ev.Raw.TxHash, "LeagueCreated")
		}
	}
	for _, ev := range parsed.players {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; !seen {
			record(k.block, k.idx, ev.Raw.TxHash, "PlayerApplied")
		}
	}
	for _, ev := range parsed.prizes {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; !seen {
			record(k.block, k.idx, ev.Raw.TxHash, "PrizeDistributed")
		}
	}
	for _, ev := range parsed.claims {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; seen {
			continue
		}
		if isRetiredGateway(ev.Raw.Address) {
			recordUnverifiable(k.block)
			continue
		}
		record(k.block, k.idx, ev.Raw.TxHash, "Claimed")
	}
	for _, ev := range parsed.pros {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; !seen {
			record(k.block, k.idx, ev.Raw.TxHash, "ProBought")
		}
	}
	for _, ev := range parsed.referralAccrued {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; !seen {
			record(k.block, k.idx, ev.Raw.TxHash, "ReferralAccrued")
		}
	}
	for _, ev := range parsed.referralClaimed {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; seen {
			continue
		}
		if isRetiredGateway(ev.Raw.Address) {
			recordUnverifiable(k.block)
			continue
		}
		record(k.block, k.idx, ev.Raw.TxHash, "ReferralClaimed")
	}
	for _, ev := range parsed.sponsorships {
		k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
		if _, seen := seenViaWS[k]; seen {
			continue
		}
		if isRetiredGateway(ev.Raw.Address) {
			recordUnverifiable(k.block)
			continue
		}
		record(k.block, k.idx, ev.Raw.TxHash, "LeagueSponsored")
	}
	// The settlement events have no WS subscription, so only the sweep ingests
	// them, on its own ticker. A ceiling above one of these logs can move the
	// cursor past a block the sweep has not read yet, and the sweep then skips
	// the log for good.
	for _, ev := range parsed.cancels {
		recordUnverifiable(ev.Raw.BlockNumber)
	}
	for _, ev := range parsed.publications {
		recordUnverifiable(ev.Raw.BlockNumber)
	}
	for _, ev := range parsed.settlementClaims {
		recordUnverifiable(ev.Raw.BlockNumber)
	}

	if missedFound {
		// A miss forces a reconnect, but the cursor still advances to just below the
		// lowest missed block, so it makes progress under a sustained burst that never
		// yields a clean pass; otherwise the catch-up window grows unbounded and
		// stalls live confirmations.
		vt := ceilingBelow(lowestMissed)
		if unverifiableFound && ceilingBelow(lowestUnverifiable) < vt {
			vt = ceilingBelow(lowestUnverifiable)
		}
		return missedDesc, vt
	}

	// No WS miss, but a log only the sweep reads sits in the window:
	// clean from the subscription's point of view — do NOT force a reconnect — yet
	// the cursor may only advance to just below it, so the catch-up sweep still
	// ingests it.
	if unverifiableFound {
		return "", ceilingBelow(lowestUnverifiable)
	}

	// Clean pass: every event in [start, end] was delivered via WS, so
	// `end` is safe to treat as the verified-through ceiling for cursor advance.
	return "", end
}

// pruneSeenViaWS drops entries from seenViaWS whose block is older than the
// active probe window. Keeps memory bounded: at the chain rates we see
// (~30 blocks/min on Polygon, ~5 blocks/min on Ethereum), a 500-block window
// with up to ~5 Gateway events per block caps the map at ~2.5K entries.
// Safe to call best-effort — if the RPC call to fetch the current block
// fails we simply skip pruning this pass.
func pruneSeenViaWS(
	ctx context.Context,
	gwClient *gateway.Client,
	seenViaWS map[eventKey]struct{},
	windowBlocks uint64,
) {
	pCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	current, err := gwClient.GetBlockNumber(pCtx)
	if err != nil || current <= windowBlocks {
		return
	}
	cutoff := current - windowBlocks
	for k := range seenViaWS {
		if k.block < cutoff {
			delete(seenViaWS, k)
		}
	}
}
