package main

import (
	"context"
	"fmt"
	"math/big"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	ethereum "github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// pollCadence holds the three steady-state polling intervals for a subscription
// session: the liveness heartbeat, the catch-up sweep, and the missed-event
// probe.
type pollCadence struct {
	heartbeat time.Duration
	sweep     time.Duration
	probe     time.Duration
}

// cadenceFor selects the poll cadence from the reorg-confirmation depth, the one
// config signal that already separates a free dev chain from a metered provider:
//
//   - confirmations == 0 — a dev chain, whose WS silently drops logs under
//     burst, so the sweep and probe run tight enough for the integration suite
//     to confirm inside its 30s await window.
//   - confirmations > 0 — a metered provider that bills every eth_getLogs, so
//     the sweep and probe run lazily and the WS push stays the fast path.
//
// A metered chain always runs confirmations > 0, because a depth-0 metered chain
// would commit money events before finality. That is what makes the mapping hold
// and keeps the cadence off a second env var.
func cadenceFor(confirmations uint64) pollCadence {
	if confirmations == 0 {
		return pollCadence{
			heartbeat: 3 * time.Second,
			sweep:     3 * time.Second,
			probe:     10 * time.Second,
		}
	}
	return pollCadence{
		heartbeat: 15 * time.Second,
		sweep:     60 * time.Second,
		probe:     60 * time.Second,
	}
}

// legacyLeagueCreatedABI is the pre-upgrade 2-param LeagueCreated event:
//
//	LeagueCreated(uint256 indexed leagueId, address indexed creator)
//
// The current Gateway emits the 3-param form (…, uint256 voucherLeagueId). The
// extra parameter changes the signature and therefore topic[0], so an indexer
// that knows only the new hash skips every league created before the upgrade.
//
// The literal is hand-written rather than read from the contracts package: the
// old signature is frozen and must not track what `IGateway.sol` says today.
// See handleLeagueCreated for the matching decode path.
//
// This code lives until no deployed implementation emits the legacy topic. That
// is the condition, and not the sync cursor: a cursor can never pass a block
// that a live proxy is still producing, and both Base mainnet and Base Sepolia
// emit the 2-param event today. legacytopic_retirement_test.go reads the
// eventShapes of every deployment record and fails the build on the day the
// condition holds, naming what to delete.
const legacyLeagueCreatedABI = `[{"anonymous":false,"inputs":[{"indexed":true,"internalType":"uint256","name":"leagueId","type":"uint256"},{"indexed":true,"internalType":"address","name":"creator","type":"address"}],"name":"LeagueCreated","type":"event"}]`

// Gateway event topic[0] signatures, resolved once from the bound ABI. They
// batch every event type into one eth_getLogs and demultiplex the returned logs
// back to their typed parsers.
var (
	gatewayEventIDOnce  sync.Once
	gatewayEventIDErr   error
	evtLeagueCreated    common.Hash
	evtLeagueCreatedOld common.Hash
	evtPlayerApplied    common.Hash
	evtPrizeDistributed common.Hash
	evtClaimed          common.Hash
	evtProBought        common.Hash
	evtReferralAccrued  common.Hash
	evtReferralClaimed  common.Hash
	evtLeagueSponsored  common.Hash
	evtLeagueSeeded     common.Hash
	evtLeagueCancelled  common.Hash
	evtSettlementPub    common.Hash
	evtSettlementClaim  common.Hash
)

func initGatewayEventIDs() {
	parsed, err := gateway.GatewayMetaData.GetAbi()
	if err != nil {
		gatewayEventIDErr = fmt.Errorf("parse Gateway ABI: %w", err)
		return
	}
	get := func(name string) common.Hash {
		ev, ok := parsed.Events[name]
		if !ok {
			gatewayEventIDErr = fmt.Errorf("event %q not found in Gateway ABI", name)
			return common.Hash{}
		}
		return ev.ID
	}
	evtLeagueCreated = get("LeagueCreated")
	evtPlayerApplied = get("PlayerApplied")
	evtPrizeDistributed = get("PrizeDistributed")
	evtClaimed = get("Claimed")
	evtProBought = get("ProBought")
	evtReferralAccrued = get("ReferralAccrued")
	evtReferralClaimed = get("ReferralClaimed")
	evtLeagueSponsored = get("LeagueSponsored")
	evtLeagueSeeded = get("LeagueSeeded")
	evtLeagueCancelled = get("LeagueCancelled")
	evtSettlementPub = get("SettlementPublished")
	evtSettlementClaim = get("SettlementClaimed")

	legacy, err := abi.JSON(strings.NewReader(legacyLeagueCreatedABI))
	if err != nil {
		gatewayEventIDErr = fmt.Errorf("parse legacy LeagueCreated ABI: %w", err)
		return
	}
	evtLeagueCreatedOld = legacy.Events["LeagueCreated"].ID
	if evtLeagueCreatedOld == evtLeagueCreated {
		// The signature never changed, so the duplicate topic in the OR-filter
		// would double-deliver every event. Fail loudly instead.
		gatewayEventIDErr = fmt.Errorf("legacy and current LeagueCreated topic[0] are identical (%s) — remove the legacy path", evtLeagueCreated.Hex())
	}
}

// ensureGatewayEventIDs resolves the event topic hashes once, returning any
// ABI-parse error.
func ensureGatewayEventIDs() error {
	gatewayEventIDOnce.Do(initGatewayEventIDs)
	return gatewayEventIDErr
}

// gatewayEventTopics returns the Gateway event topic[0] hashes the scheduler
// ingests, for use as the topic OR-filter of a single eth_getLogs.
func gatewayEventTopics() ([]common.Hash, error) {
	if err := ensureGatewayEventIDs(); err != nil {
		return nil, err
	}
	return []common.Hash{
		evtLeagueCreated,
		evtLeagueCreatedOld, // pre-upgrade shape — see legacyLeagueCreatedABI
		evtPlayerApplied,
		evtPrizeDistributed,
		evtClaimed,
		evtProBought,
		evtReferralAccrued,
		evtReferralClaimed,
		evtLeagueSponsored,
		evtLeagueCancelled,
		evtSettlementPub,
		evtSettlementClaim,
	}, nil
}

// gatewayLogs holds the parsed Gateway events from a single scan, split by type
// in ascending (block, logIndex) order. Handler loops depend on that order.
type gatewayLogs struct {
	leagues         []*gateway.GatewayLeagueCreated
	players         []*gateway.GatewayPlayerApplied
	prizes          []*gateway.GatewayPrizeDistributed
	claims          []*gateway.GatewayClaimed
	pros            []*gateway.GatewayProBought
	referralAccrued []*gateway.GatewayReferralAccrued
	referralClaimed []*gateway.GatewayReferralClaimed
	sponsorships    []*gateway.GatewayLeagueSponsored
	// The settlement events have no WS subscription: the catch-up sweep reads
	// them, and the probe does not count them as missed.
	cancels          []*gateway.GatewayLeagueCancelled
	publications     []*gateway.GatewaySettlementPublished
	settlementClaims []*gateway.GatewaySettlementClaimed
}

// logFilterer is the single RPC method fetchGatewayLogs needs, satisfied by
// *ethclient.Client and by test fakes. It is a seam so the guardrail test can
// drive a real scan against a counting backend with no live RPC and assert one
// FilterLogs per scan.
type logFilterer interface {
	FilterLogs(ctx context.Context, q ethereum.FilterQuery) ([]types.Log, error)
}

// gatewayLogPageSize bounds each eth_getLogs request of the catch-up scan and
// of refund reconstruction.
const gatewayLogPageSize = gateway.LogPageSize

// fetchGatewayLogs performs one eth_getLogs over [start, end] filtered to the
// Gateway address, any retired proxy addresses, and the ingested event
// signatures. One call per scan is the cost contract: eth_getLogs is billed per
// call, so a per-event-type filter would multiply the metered spend.
//
// The filterer is the HTTP-bound EthClient, so every eth_getLogs travels the
// request/response socket and never the subscription socket.
func fetchGatewayLogs(ctx context.Context, gwClient *gateway.Client, start, end uint64) ([]types.Log, error) {
	return fetchGatewayLogsVia(ctx, gwClient.EthClient, gwClient.Address, retiredGatewayAddresses, start, end)
}

// fetchGatewayLogsVia is the transport-agnostic core: build the batched topic-OR
// query and issue exactly one FilterLogs call. The backend is a parameter so the
// cost guardrail test can inject a counting one.
//
// `previous` widens the address filter to the retired proxy lineage, so a
// Claimed emitted by an old proxy — which the address-scoped WS subscriptions
// can never deliver — still settles its league_rewards rows. eth_getLogs takes
// an address array, so N addresses still cost one call. An empty `previous`
// produces the single-address query.
func fetchGatewayLogsVia(ctx context.Context, filterer logFilterer, addr common.Address, previous []common.Address, start, end uint64) ([]types.Log, error) {
	topics, err := gatewayEventTopics()
	if err != nil {
		return nil, err
	}
	q := ethereum.FilterQuery{
		FromBlock: new(big.Int).SetUint64(start),
		ToBlock:   new(big.Int).SetUint64(end),
		Addresses: append([]common.Address{addr}, previous...),
		Topics:    [][]common.Hash{topics}, // topic[0] ∈ the ingested event ids
	}
	return filterer.FilterLogs(ctx, q)
}

// parseLegacyLeagueCreated decodes a pre-upgrade 2-param LeagueCreated log into
// the current abigen struct. Both parameters are indexed, so the payload lives
// entirely in topics and the data section is empty; abigen's ParseLeagueCreated
// cannot read it, because that expects 32 bytes of data for voucherLeagueId.
//
// VoucherLeagueId stays nil, not a zero *big.Int: the legacy event carried no
// correlation id, and nil is what tells handleLeagueCreated to take the
// heuristic recovery path.
func parseLegacyLeagueCreated(lg types.Log) (*gateway.GatewayLeagueCreated, error) {
	if len(lg.Topics) != 3 {
		return nil, fmt.Errorf("legacy LeagueCreated log has %d topics, want 3 (signature, leagueId, creator)", len(lg.Topics))
	}
	// An ERC20 Transfer also carries 3 topics, so the count alone would decode
	// one into a league with the recipient read as a league id. Every caller
	// already filters on topic[0]; this makes the decoder safe on its own.
	if err := ensureGatewayEventIDs(); err != nil {
		return nil, err
	}
	if lg.Topics[0] != evtLeagueCreatedOld {
		return nil, fmt.Errorf("log topic[0] %s is not the legacy LeagueCreated topic %s", lg.Topics[0].Hex(), evtLeagueCreatedOld.Hex())
	}
	return &gateway.GatewayLeagueCreated{
		LeagueId: new(big.Int).SetBytes(lg.Topics[1].Bytes()),
		Creator:  common.BytesToAddress(lg.Topics[2].Bytes()),
		Raw:      lg,
	}, nil
}

// leagueCreatedFromReceipt finds the LeagueCreated event in a mined createLeague
// receipt, under either topic[0] the Gateway can emit.
//
// The receipt path needs both shapes for the reason the log scan does: every
// deployed implementation still emits the 2-param event, so a decoder bound to
// the 3-param topic alone matches nothing, and every creation falls back to the
// WS heuristic that the scheduler-side write exists to avoid.
//
// Dispatch on topic[0] first. A receipt carries every log of the transaction,
// and an ERC20 Transfer has the same topic count as the legacy event.
//
// Reports (nil, nil) when the receipt holds no LeagueCreated log.
func leagueCreatedFromReceipt(chain leagueChain, logs []*types.Log) (*gateway.GatewayLeagueCreated, error) {
	if err := ensureGatewayEventIDs(); err != nil {
		return nil, err
	}
	for _, lg := range logs {
		if lg == nil || len(lg.Topics) == 0 {
			continue
		}
		switch lg.Topics[0] {
		case evtLeagueCreated:
			return chain.ParseLeagueCreated(*lg)
		case evtLeagueCreatedOld:
			return parseLegacyLeagueCreated(*lg)
		}
	}
	return nil, nil
}

// parseGatewayLogs demultiplexes raw logs from fetchGatewayLogs into typed
// events by matching topic[0] against the resolved event ids. A log matching no
// ingested event is ignored; retired-proxy logs are settle-only, see
// isSettleOnlyDropped.
func parseGatewayLogs(gwClient *gateway.Client, logs []types.Log) (gatewayLogs, error) {
	var out gatewayLogs
	if err := ensureGatewayEventIDs(); err != nil {
		return out, err
	}
	for i := range logs {
		lg := logs[i]
		if len(lg.Topics) == 0 {
			continue
		}
		if isSettleOnlyDropped(lg) {
			continue
		}
		switch lg.Topics[0] {
		case evtLeagueCreated:
			ev, err := gwClient.Gateway.ParseLeagueCreated(lg)
			if err != nil {
				return out, fmt.Errorf("ParseLeagueCreated block %d: %w", lg.BlockNumber, err)
			}
			out.leagues = append(out.leagues, ev)
		case evtLeagueCreatedOld:
			// Pre-upgrade 2-param emission, decoded into the same struct with a
			// nil VoucherLeagueId — how downstream tells "no correlation id was
			// emitted" from "the correlation id is 0".
			ev, err := parseLegacyLeagueCreated(lg)
			if err != nil {
				return out, fmt.Errorf("ParseLeagueCreated (legacy topic) block %d: %w", lg.BlockNumber, err)
			}
			out.leagues = append(out.leagues, ev)
		case evtPlayerApplied:
			ev, err := gwClient.Gateway.ParsePlayerApplied(lg)
			if err != nil {
				return out, fmt.Errorf("ParsePlayerApplied block %d: %w", lg.BlockNumber, err)
			}
			out.players = append(out.players, ev)
		case evtPrizeDistributed:
			ev, err := gwClient.Gateway.ParsePrizeDistributed(lg)
			if err != nil {
				return out, fmt.Errorf("ParsePrizeDistributed block %d: %w", lg.BlockNumber, err)
			}
			out.prizes = append(out.prizes, ev)
		case evtClaimed:
			ev, err := gwClient.Gateway.ParseClaimed(lg)
			if err != nil {
				return out, fmt.Errorf("ParseClaimed block %d: %w", lg.BlockNumber, err)
			}
			out.claims = append(out.claims, ev)
		case evtProBought:
			ev, err := gwClient.Gateway.ParseProBought(lg)
			if err != nil {
				return out, fmt.Errorf("ParseProBought block %d: %w", lg.BlockNumber, err)
			}
			out.pros = append(out.pros, ev)
		case evtReferralAccrued:
			ev, err := gwClient.Gateway.ParseReferralAccrued(lg)
			if err != nil {
				return out, fmt.Errorf("ParseReferralAccrued block %d: %w", lg.BlockNumber, err)
			}
			out.referralAccrued = append(out.referralAccrued, ev)
		case evtReferralClaimed:
			ev, err := gwClient.Gateway.ParseReferralClaimed(lg)
			if err != nil {
				return out, fmt.Errorf("ParseReferralClaimed block %d: %w", lg.BlockNumber, err)
			}
			out.referralClaimed = append(out.referralClaimed, ev)
		case evtLeagueSponsored:
			ev, err := gwClient.Gateway.ParseLeagueSponsored(lg)
			if err != nil {
				return out, fmt.Errorf("ParseLeagueSponsored block %d: %w", lg.BlockNumber, err)
			}
			out.sponsorships = append(out.sponsorships, ev)
		case evtLeagueCancelled:
			ev, err := gwClient.Gateway.ParseLeagueCancelled(lg)
			if err != nil {
				return out, fmt.Errorf("ParseLeagueCancelled block %d: %w", lg.BlockNumber, err)
			}
			out.cancels = append(out.cancels, ev)
		case evtSettlementPub:
			ev, err := gwClient.Gateway.ParseSettlementPublished(lg)
			if err != nil {
				return out, fmt.Errorf("ParseSettlementPublished block %d: %w", lg.BlockNumber, err)
			}
			out.publications = append(out.publications, ev)
		case evtSettlementClaim:
			ev, err := gwClient.Gateway.ParseSettlementClaimed(lg)
			if err != nil {
				return out, fmt.Errorf("ParseSettlementClaimed block %d: %w", lg.BlockNumber, err)
			}
			out.settlementClaims = append(out.settlementClaims, ev)
		}
	}
	return out, nil
}

// isSettleOnlyDropped reports whether a log must be discarded because a retired
// Gateway proxy emitted it and it is not a settlement event.
//
// Scanning the retired lineage lets a user who withdraws stranded funds from an
// old proxy still be settled in the database. Nothing else from that proxy may
// be ingested:
//
//   - LeagueCreated and PlayerApplied carry a `leagueId` from the old proxy's
//     own counter, which collides with the current proxy's ids. Ingesting one
//     promotes a pending league, or confirms a participation, against the wrong
//     contract_league_id.
//   - PrizeDistributed would insert a fresh league_rewards row set for a league
//     already settled, or unrelated, on the retired proxy.
//   - ProBought and ReferralAccrued are accruals, not settlements.
//
// Claimed and ReferralClaimed only ever remove debt, so replaying one from a
// retired proxy can only mark rows claimed — idempotent through the
// contract_events inbox and the `claimed = false` filters.
//
// Always false when no retired lineage is configured.
func isSettleOnlyDropped(lg types.Log) bool {
	if !isRetiredGateway(lg.Address) {
		return false
	}
	return lg.Topics[0] != evtClaimed && lg.Topics[0] != evtReferralClaimed
}
