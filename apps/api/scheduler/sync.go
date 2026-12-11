package main

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	ethereum "github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// syncBlockchainEvents is the top-level goroutine that maintains a live
// WebSocket subscription to Gateway events with automatic reconnection.
//
// A fresh gateway.Client is dialed on every attempt: a dropped WebSocket makes
// the old go-ethereum client permanently unusable.
//
// Split transports: each session dials an HTTP client for every
// request/response RPC and a WebSocket client reserved for the Watch*
// eth_subscribe streams. Multiplexing bursty getLogs polling onto the
// subscription socket corrupts WS framing and silently drops events under
// load.
func syncBlockchainEvents(ctx context.Context, s store.Store, httpURL, wsURL string, contractAddr string, confirmations uint64) {
	if confirmations == 0 {
		logln("Blockchain sync started (WebSocket subscription mode) — reorg confirmation gate DISABLED (depth 0)")
	} else {
		logf("Blockchain sync started (WebSocket subscription mode) — reorg confirmation gate at depth %d\n", confirmations)
	}
	// failures tracks consecutive connection failures to drive the exponential
	// reconnect backoff. Reset to 0 after a healthy session.
	failures := 0
	for {
		sessionStart := time.Now()
		wsClient, dialErr := gateway.NewClientWithTransports(httpURL, wsURL, contractAddr)

		var sessionErr error
		if dialErr == nil {
			sessionErr = runSubscription(ctx, s, wsClient, confirmations)
			wsClient.Close()
		}

		if ctx.Err() != nil {
			logln("Blockchain sync stopped")
			return
		}

		// connectErr is whichever failure occurred (dial or in-session); it
		// selects the rate-limit-aware backoff ceiling.
		connectErr := dialErr
		if connectErr == nil {
			connectErr = sessionErr
		}

		// Reset the backoff only after a session that stayed connected long
		// enough to be healthy. A dial failure, or a session that died almost
		// immediately (e.g. dial ok but the catch-up FilterLogs call 429s),
		// counts as a continued failure so the delay keeps growing instead of
		// hammering the RPC.
		if dialErr == nil && time.Since(sessionStart) >= healthySessionDuration {
			failures = 0
		} else {
			failures++
		}

		maxDelay := reconnectMaxDelay
		if isRateLimited(connectErr) {
			maxDelay = rateLimitMaxDelay
		}
		delay := jittered(reconnectDelay(failures, maxDelay))

		switch {
		case dialErr != nil:
			logf("Subscription error: dial failed: %v — reconnecting in %s\n", dialErr, delay.Round(time.Millisecond))
		case sessionErr != nil:
			logf("Subscription error: %v — reconnecting in %s\n", sessionErr, delay.Round(time.Millisecond))
		default:
			logf("Subscription ended without error — reconnecting in %s\n", delay.Round(time.Millisecond))
		}

		select {
		case <-ctx.Done():
			logln("Blockchain sync stopped")
			return
		case <-time.After(delay):
		}
	}
}

// runSubscription performs one subscription session: catch up on blocks that
// arrived while offline, subscribe to every Gateway event, and drain the
// channels until an error or cancellation. Returns a non-nil error when the
// subscription should be retried.
func runSubscription(ctx context.Context, s store.Store, gwClient *gateway.Client, confirmations uint64) error {
	// 1. Catch up on any events we missed while the subscription was down.
	if err := processNewEvents(ctx, s, gwClient, confirmations); err != nil {
		return fmt.Errorf("catch-up failed: %w", err)
	}

	// Read the last processed block so we can overlap the subscription with
	// the catch-up range. This prevents a race where events are mined after
	// the catch-up's block snapshot but before the subscription is established.
	state, err := s.ChainSyncState().Get(ctx)
	if err != nil {
		return fmt.Errorf("failed to get chain sync state: %w", err)
	}
	startBlock := state.LastProcessedBlock

	// Event channels are buffered so a transient burst of events (e.g. the
	// integration suite creating dozens of leagues in parallel) does not
	// backpressure the go-ethereum subscription goroutine while the select loop
	// is busy in a slow handler. Without the buffer, a blocked send stalls the
	// subscription's delivery pump and on-chain logs get silently dropped —
	// surfacing later as a probe-detected "WS missed …" and a costly reconnect.
	const eventChanBuffer = 1024

	// 2. Subscribe to LeagueCreated, replaying from startBlock to bridge the gap
	// between catch-up end and subscription start. The Watch* subscriptions go
	// through WSGateway; every other RPC uses the HTTP-bound client.
	leagueCh := make(chan *gateway.GatewayLeagueCreated, eventChanBuffer)
	leagueSub, err := gwClient.WSGateway.WatchLeagueCreated(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		leagueCh,
		nil, // any leagueId
		nil, // any creator
	)
	if err != nil {
		return fmt.Errorf("WatchLeagueCreated: %w", err)
	}
	defer leagueSub.Unsubscribe()

	// 2b. Subscribe to the pre-upgrade LeagueCreated topic. The upgrade added a
	// parameter, which changed topic[0]; WatchLeagueCreated filters on the new
	// hash only and would replay blind past every earlier league. abigen has no
	// watcher for a signature the ABI no longer carries, so this is a raw
	// SubscribeFilterLogs decoded by parseLegacyLeagueCreated into the same
	// struct. Remove with the rest of the legacy path once no legacy-topic events
	// remain in any scan range.
	if err := ensureGatewayEventIDs(); err != nil {
		return err
	}
	legacyLeagueCh := make(chan types.Log, eventChanBuffer)
	// legacyLeagueErr stays nil (a nil channel blocks forever in select) when
	// there is no WS transport to subscribe on — an HTTP-only client still gets
	// legacy events through the catch-up sweep.
	var legacyLeagueErr <-chan error
	if gwClient.WSClient != nil {
		legacyLeagueSub, subErr := gwClient.WSClient.SubscribeFilterLogs(ctx, ethereum.FilterQuery{
			FromBlock: new(big.Int).SetUint64(startBlock),
			Addresses: []common.Address{gwClient.Address},
			Topics:    [][]common.Hash{{evtLeagueCreatedOld}},
		}, legacyLeagueCh)
		if subErr != nil {
			return fmt.Errorf("SubscribeFilterLogs(legacy LeagueCreated): %w", subErr)
		}
		defer legacyLeagueSub.Unsubscribe()
		legacyLeagueErr = legacyLeagueSub.Err()
	}

	// 3. Subscribe to PlayerApplied, replaying from startBlock.
	playerCh := make(chan *gateway.GatewayPlayerApplied, eventChanBuffer)
	playerSub, err := gwClient.WSGateway.WatchPlayerApplied(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		playerCh,
		nil, // any leagueId
		nil, // any player
	)
	if err != nil {
		return fmt.Errorf("WatchPlayerApplied: %w", err)
	}
	defer playerSub.Unsubscribe()

	// 4. Subscribe to PrizeDistributed, replaying from startBlock.
	// Note: WatchPrizeDistributed takes ONE filter arg (leagueId), not two like
	// WatchLeagueCreated / WatchPlayerApplied — the abigen signature differs.
	prizeCh := make(chan *gateway.GatewayPrizeDistributed, eventChanBuffer)
	prizeSub, err := gwClient.WSGateway.WatchPrizeDistributed(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		prizeCh,
		nil, // any leagueId
	)
	if err != nil {
		return fmt.Errorf("WatchPrizeDistributed: %w", err)
	}
	defer prizeSub.Unsubscribe()

	// 5. Subscribe to Claimed, replaying from startBlock.
	// Note: WatchClaimed takes ONE filter arg (player), mirroring WatchPrizeDistributed
	// (the abigen signature differs from WatchLeagueCreated / WatchPlayerApplied which take two).
	claimCh := make(chan *gateway.GatewayClaimed, eventChanBuffer)
	claimSub, err := gwClient.WSGateway.WatchClaimed(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		claimCh,
		nil, // any player
	)
	if err != nil {
		return fmt.Errorf("WatchClaimed: %w", err)
	}
	defer claimSub.Unsubscribe()

	// 6. Subscribe to ProBought, replaying from startBlock.
	// WatchProBought takes ONE filter arg (buyer); same shape as WatchClaimed.
	proCh := make(chan *gateway.GatewayProBought, eventChanBuffer)
	proSub, err := gwClient.WSGateway.WatchProBought(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		proCh,
		nil, // any buyer
	)
	if err != nil {
		return fmt.Errorf("WatchProBought: %w", err)
	}
	defer proSub.Unsubscribe()

	// 7. Subscribe to ReferralAccrued, replaying from startBlock.
	// Indexed on (leagueId, referrer, referee) → three filter args (all nil = any).
	referralAccruedCh := make(chan *gateway.GatewayReferralAccrued, eventChanBuffer)
	referralAccruedSub, err := gwClient.WSGateway.WatchReferralAccrued(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		referralAccruedCh,
		nil, // any leagueId
		nil, // any referrer
		nil, // any referee
	)
	if err != nil {
		return fmt.Errorf("WatchReferralAccrued: %w", err)
	}
	defer referralAccruedSub.Unsubscribe()

	// 8. Subscribe to ReferralClaimed, replaying from startBlock.
	// Indexed on (referrer) → one filter arg, mirroring WatchClaimed's shape.
	referralClaimedCh := make(chan *gateway.GatewayReferralClaimed, eventChanBuffer)
	referralClaimedSub, err := gwClient.WSGateway.WatchReferralClaimed(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		referralClaimedCh,
		nil, // any referrer
	)
	if err != nil {
		return fmt.Errorf("WatchReferralClaimed: %w", err)
	}
	defer referralClaimedSub.Unsubscribe()

	// 9. Subscribe to LeagueSponsored, replaying from startBlock.
	// Indexed on (leagueId, sponsor) → two filter args. A Gateway without
	// sponsorLeague emits no such event, so this subscription stays silent there.
	sponsoredCh := make(chan *gateway.GatewayLeagueSponsored, eventChanBuffer)
	sponsoredSub, err := gwClient.WSGateway.WatchLeagueSponsored(
		&bind.WatchOpts{Context: ctx, Start: &startBlock},
		sponsoredCh,
		nil, // any leagueId
		nil, // any sponsor
	)
	if err != nil {
		return fmt.Errorf("WatchLeagueSponsored: %w", err)
	}
	defer sponsoredSub.Unsubscribe()

	logln("WebSocket subscriptions active")

	// Three-tier liveness for the WS subscription:
	//
	//  1. heartbeat: a plain eth_blockNumber call. Detects broken pipes (TCP
	//     dropped without a close frame, on which go-ethereum's Err() channel
	//     stays silent) and drains the reorg confirmation gate.
	//
	//  2. sweep: the HTTP catch-up scan (processNewEvents) that re-processes
	//     anything the live WS missed. Decoupled from the heartbeat so a metered
	//     provider is not billed an eth_getLogs every few seconds.
	//
	//  3. probe: compare every event in the last probeWindowBlocks against
	//     seenViaWS; an on-chain event the WS never delivered means reconnect.
	//
	// Cadence is provider-aware: tight on a free Hardhat node so the integration
	// suite confirms inside its 30s window, lazy on a metered provider. See
	// cadenceFor.
	cadence := cadenceFor(confirmations)
	const (
		probeWindowBlocks = uint64(500) // scan window — ~17 min on a 2s-block chain
		probeBufferBlocks = uint64(10)  // skip the freshest N blocks so in-flight WS deliveries are not flagged
	)
	heartbeat := time.NewTicker(cadence.heartbeat)
	defer heartbeat.Stop()
	sweep := time.NewTicker(cadence.sweep)
	defer sweep.Stop()
	probe := time.NewTicker(cadence.probe)
	defer probe.Stop()

	// seenViaWS records (blockNumber, logIndex) of every event delivered to
	// our channels in this subscription session. Used by the probe to detect
	// events the WS subscription has silently missed. Pruned every probe pass
	// to entries within the active window so memory stays bounded.
	seenViaWS := make(map[eventKey]struct{})

	// cursorAdvancedTo is the highest block the catch-up cursor has reached this
	// session. Each probe pushes it to the verified ceiling so a reconnect's
	// catch-up re-scans only the recent tail rather than the whole chain. In
	// memory, so there is no DB read per probe and the cursor only moves forward.
	cursorAdvancedTo := startBlock

	// Reorg confirmation gate: money events delivered over the live WS are
	// held here until they are `confirmations` blocks deep, then committed — but
	// only if the canonical block at their height still matches the hash they were
	// seen at. A shallow reorg therefore drops the buffered event before it ever
	// touches the DB, instead of leaving a confirmed participant / reward / claim /
	// pro-purchase row referencing an event that vanished from chain. depth 0
	// (instant-finality dev/test chains) makes submit() commit immediately, so the
	// gate is a no-op there. The post-reconnect catch-up scan (also depth-gated) is
	// the backstop that re-commits anything still buffered when the WS drops.
	gate := newConfirmationGate(confirmations)
	// hashAt resolves the canonical block hash at a height for the gate's reorg
	// check; factored as a closure so the gate logic is unit-testable without a
	// live RPC.
	hashAt := func(c context.Context, block uint64) (common.Hash, error) {
		hCtx, cancel := context.WithTimeout(c, 5*time.Second)
		defer cancel()
		header, err := gwClient.EthClient.HeaderByNumber(hCtx, new(big.Int).SetUint64(block))
		if err != nil {
			return common.Hash{}, err
		}
		return header.Hash(), nil
	}

	// 6. Drain events until an error on any subscription.
	for {
		select {
		case <-ctx.Done():
			return nil

		case <-heartbeat.C:
			hbCtx, hbCancel := context.WithTimeout(ctx, 2*time.Second)
			head, hbErr := gwClient.GetBlockNumber(hbCtx)
			hbCancel()
			if hbErr != nil {
				return fmt.Errorf("heartbeat: RPC unreachable: %w", hbErr)
			}
			// Commit any buffered money events that have now reached confirmation
			// depth (no-op when the gate is disabled or empty). A handler error
			// here forces a reconnect; the catch-up scan then re-commits the event.
			if err := gate.drain(ctx, head, hashAt); err != nil {
				return err
			}

		case <-sweep.C:
			// Periodic catch-up sweep: go-ethereum's WS subscription silently drops logs
			// under burst, and waiting for the probe to notice and reconnect can blow
			// past the API's 30s confirm-await. A sweep error is logged and retried next
			// tick rather than forcing a reconnect; a transient RPC blip should not tear
			// down the subscription.
			if err := processNewEvents(ctx, s, gwClient, confirmations); err != nil {
				logf("WARN: catch-up sweep error (will retry next sweep): %v\n", err)
			} else if st, sErr := s.ChainSyncState().Get(ctx); sErr == nil && st.LastProcessedBlock > cursorAdvancedTo {
				// Keep the in-memory advance marker in sync with the cursor the sweep
				// just moved, so the probe's clean-pass advance never rewinds it.
				cursorAdvancedTo = st.LastProcessedBlock
			}
			recordSyncHeartbeat(ctx, s) // liveness heartbeat on each sweep (issue #208)

		case <-probe.C:
			missed, verifiedThrough, probeErr := probeForMissedEvents(ctx, gwClient, seenViaWS, startBlock, cursorAdvancedTo, probeWindowBlocks, probeBufferBlocks)
			if probeErr != nil {
				// Transient RPC failure during probe — log + continue. Genuine
				// staleness will trigger on the next probe pass; we should not
				// thrash reconnects on an isolated RPC error.
				logf("WARN: probe RPC error (continuing): %v\n", probeErr)
				break
			}
			// Advance the cursor to the probe-verified ceiling, on a clean probe and on
			// a miss alike, so it makes progress under a sustained burst. Safe because
			// seenViaWS is recorded only after the handler runs. The exception is a
			// money event still buffered in the reorg gate, not yet committed, so the
			// cursor stays strictly below the gate's low-water mark or a crash-recovery
			// catch-up would skip it.
			if verifiedThrough > cursorAdvancedTo {
				ceiling := verifiedThrough
				if low, buffered := gate.lowWaterBlock(); buffered {
					floor := uint64(0)
					if low > 0 {
						floor = low - 1
					}
					if floor < ceiling {
						ceiling = floor
					}
				}
				if ceiling > cursorAdvancedTo {
					if err := s.ChainSyncState().Update(ctx, ceiling); err != nil {
						logf("WARN: failed to advance chain sync cursor to %d: %v\n", ceiling, err)
					} else {
						cursorAdvancedTo = ceiling
					}
				}
			}
			if missed != "" {
				return fmt.Errorf("probe: %s — forcing reconnect", missed)
			}
			pruneSeenViaWS(ctx, gwClient, seenViaWS, probeWindowBlocks)

		case err := <-leagueSub.Err():
			return fmt.Errorf("LeagueCreated subscription: %w", err)

		case err := <-legacyLeagueErr:
			return fmt.Errorf("LeagueCreated (legacy topic) subscription: %w", err)

		case err := <-playerSub.Err():
			return fmt.Errorf("PlayerApplied subscription: %w", err)

		case err := <-prizeSub.Err():
			return fmt.Errorf("PrizeDistributed subscription: %w", err)

		case err := <-claimSub.Err():
			return fmt.Errorf("Claimed subscription: %w", err)

		case err := <-proSub.Err():
			return fmt.Errorf("ProBought subscription: %w", err)

		case err := <-referralAccruedSub.Err():
			return fmt.Errorf("ReferralAccrued subscription: %w", err)

		case err := <-referralClaimedSub.Err():
			return fmt.Errorf("ReferralClaimed subscription: %w", err)

		case ev, ok := <-leagueCh:
			if !ok {
				return fmt.Errorf("LeagueCreated channel closed")
			}
			logf("Event: LeagueCreated - ID: %s, Creator: %s\n",
				ev.LeagueId.String(), ev.Creator.Hex())
			if err := handleLeagueCreated(ctx, s, gwClient, ev); err != nil {
				return fmt.Errorf("handleLeagueCreated block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}] = struct{}{}

		case lg, ok := <-legacyLeagueCh:
			if !ok {
				return fmt.Errorf("LeagueCreated (legacy topic) channel closed")
			}
			ev, decodeErr := parseLegacyLeagueCreated(lg)
			if decodeErr != nil {
				// A log matching the legacy topic that does not have the legacy
				// shape is unrecoverable, not transient — returning an error here
				// would reconnect and re-deliver the same bad log forever. Log
				// loudly and drop it, matching handleLeagueCreated's philosophy.
				logf("ERROR: LeagueCreated (legacy topic) decode failed at block %d log %d (tx=%s): %v — event SKIPPED\n",
					lg.BlockNumber, lg.Index, lg.TxHash.Hex(), decodeErr)
				break
			}
			logf("Event: LeagueCreated (legacy topic) - ID: %s, Creator: %s\n",
				ev.LeagueId.String(), ev.Creator.Hex())
			if err := handleLeagueCreated(ctx, s, gwClient, ev); err != nil {
				return fmt.Errorf("handleLeagueCreated (legacy topic) block %d: %w", ev.Raw.BlockNumber, err)
			}
			// Same seenViaWS key space as the typed channel: the probe compares
			// (block, logIndex) regardless of which topic the event carried, so a
			// legacy event delivered here is correctly NOT flagged as missed.
			seenViaWS[eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}] = struct{}{}

		case ev, ok := <-playerCh:
			if !ok {
				return fmt.Errorf("PlayerApplied channel closed")
			}
			logf("Event: PlayerApplied - League: %s, Player: %s\n",
				ev.LeagueId.String(), ev.Player.Hex())
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("PlayerApplied block %d (league %s player %s)", ev.Raw.BlockNumber, ev.LeagueId.String(), ev.Player.Hex()),
				handle: func(c context.Context) error {
					return handlePlayerApplied(c, s, ev)
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handlePlayerApplied block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[k] = struct{}{}

		case ev, ok := <-prizeCh:
			if !ok {
				return fmt.Errorf("PrizeDistributed channel closed")
			}
			logf("Event: PrizeDistributed - League: %s, Players: %d\n",
				ev.LeagueId.String(), len(ev.Players))
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("PrizeDistributed block %d (league %s)", ev.Raw.BlockNumber, ev.LeagueId.String()),
				handle: func(c context.Context) error {
					return handlePrizeDistributed(c, s, ev)
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handlePrizeDistributed block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[k] = struct{}{}

		case ev, ok := <-claimCh:
			if !ok {
				return fmt.Errorf("Claimed channel closed")
			}
			logf("Event: Claimed - Player: %s, Amount: %s\n",
				ev.Player.Hex(), ev.Amount.String())
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("Claimed block %d (wallet %s)", ev.Raw.BlockNumber, ev.Player.Hex()),
				handle: func(c context.Context) error {
					if err := handleClaimed(c, s, ev); err != nil {
						if errors.Is(err, errClaimedAmountMismatch) {
							// Deliberate skip: the cursor is owned by catch-up, so
							// swallowing the sentinel here matches its chunk-abort. Loud
							// only on the permanent variant, so operators can grep for
							// actionable reconciliations without noise.
							permanent, permErr := isPermanentClaimMismatch(c, s, ev.Player.Hex())
							if permErr != nil {
								return fmt.Errorf("isPermanentClaimMismatch block %d: %w", ev.Raw.BlockNumber, permErr)
							}
							if permanent {
								logf("ERROR: Claimed amount mismatch for wallet %s — PERMANENT (duplicate-contract-id PrizeDistributed orphaned); manual reconciliation required (tx=%s)\n",
									ev.Player.Hex(), ev.Raw.TxHash.Hex())
							}
							return nil // skip, do not reconnect
						}
						return err
					}
					return nil
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handleClaimed block %d: %w", ev.Raw.BlockNumber, err)
			}
			// Record even on the deliberate-skip path — the probe should not flag
			// this block as missed; we DID receive the event over WS.
			seenViaWS[k] = struct{}{}

		case ev, ok := <-proCh:
			if !ok {
				return fmt.Errorf("ProBought channel closed")
			}
			logf("Event: ProBought - Buyer: %s, Amount: %s\n",
				ev.Buyer.Hex(), ev.Amount.String())
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("ProBought block %d (buyer %s)", ev.Raw.BlockNumber, ev.Buyer.Hex()),
				handle: func(c context.Context) error {
					return handleProBought(c, s, ev)
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handleProBought block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[k] = struct{}{}

		case ev, ok := <-referralAccruedCh:
			if !ok {
				return fmt.Errorf("ReferralAccrued channel closed")
			}
			logf("Event: ReferralAccrued - League: %s, Referrer: %s, Referee: %s, Amount: %s\n",
				ev.LeagueId.String(), ev.Referrer.Hex(), ev.Referee.Hex(), ev.Amount.String())
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			// Money event (referral credit) → route through the reorg gate like the
			// claimCh case, NOT the bare leagueCh case. Held until confirmation depth.
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("ReferralAccrued block %d (league %s referrer %s)", ev.Raw.BlockNumber, ev.LeagueId.String(), ev.Referrer.Hex()),
				handle: func(c context.Context) error {
					return handleReferralAccruedWithClient(c, s, gwClient, ev)
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handleReferralAccrued block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[k] = struct{}{}

		case ev, ok := <-referralClaimedCh:
			if !ok {
				return fmt.Errorf("ReferralClaimed channel closed")
			}
			logf("Event: ReferralClaimed - Referrer: %s, Amount: %s\n",
				ev.Referrer.Hex(), ev.Amount.String())
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("ReferralClaimed block %d (referrer %s)", ev.Raw.BlockNumber, ev.Referrer.Hex()),
				handle: func(c context.Context) error {
					return handleReferralClaimed(c, s, ev)
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handleReferralClaimed block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[k] = struct{}{}

		case ev, ok := <-sponsoredCh:
			if !ok {
				return fmt.Errorf("LeagueSponsored channel closed")
			}
			logf("Event: LeagueSponsored - League: %s, Sponsor: %s, Amount: %s\n",
				ev.LeagueId.String(), ev.Sponsor.Hex(), ev.Amount.String())
			k := eventKey{block: ev.Raw.BlockNumber, idx: ev.Raw.Index}
			if err := gate.submit(ctx, pendingEvent{
				key:   k,
				block: ev.Raw.BlockNumber,
				hash:  ev.Raw.BlockHash,
				desc:  fmt.Sprintf("LeagueSponsored block %d (league %s)", ev.Raw.BlockNumber, ev.LeagueId.String()),
				handle: func(c context.Context) error {
					// Live: a missing row is a race with LeagueCreated, so retry.
					return handleLeagueSponsored(c, s, ev, true)
				},
			}, ev.Raw.Removed); err != nil {
				return fmt.Errorf("handleLeagueSponsored block %d: %w", ev.Raw.BlockNumber, err)
			}
			seenViaWS[k] = struct{}{}
		}
	}
}
