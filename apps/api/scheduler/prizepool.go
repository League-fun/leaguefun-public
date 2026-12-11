package main

import (
	"context"
	"fmt"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
)

// runReconciliation re-derives off-chain financial state from the authoritative
// on-chain values and surfaces any drift. It is the periodic backstop for the
// confirmation gate: the gate blocks a reorg shallower than its depth, this pass
// catches what the gate cannot — a deeper reorg, a missed or duplicated event, a
// transient write failure.
//
// The two halves are remediated differently:
//
//   - prize_pool (reconcilePrizePools) is display-only and on-chain
//     authoritative, so drift that two runs agree on is overwritten with the
//     on-chain value.
//   - claimable rewards (reconcileClaimable) is real money. Flipping claimed
//     flags here could itself double-pay or lose a claim, so this half only
//     logs and never mutates.
//
// Referral credits are out of scope: they are a read-only mirror of on-chain
// ReferralAccrued and ReferralClaimed events, idempotent through the
// contract_events inbox, so the event path keeps them in step with the chain.
func runReconciliation(ctx context.Context, s store.Store, gw *gateway.Client) {
	reconcilePrizePools(ctx, s, gw)
	reconcileClaimable(ctx, s, gw)
}

// claimableReader is the single contract read reconcileClaimable needs,
// satisfied by *gateway.Gateway. It is a seam, like gatewaylogs.go's
// logFilterer, so the partitioning tests can run the real reconcile logic
// against a fake accumulator with no live RPC.
type claimableReader interface {
	GetClaimable(opts *bind.CallOpts, player common.Address) (*big.Int, error)
}

// reconcileClaimable compares, per wallet that is owed money, the DB's unclaimed
// reward total against the on-chain getClaimable(player) accumulator and logs
// any mismatch. Alert-only — never mutates (see runReconciliation).
func reconcileClaimable(ctx context.Context, s store.Store, gw *gateway.Client) {
	claimableDrift = reconcileClaimableVia(ctx, s, gw.Gateway, claimableDrift)
}

type claimableReading struct{ db, onchain string }

// claimableDrift is every mismatch the last reconcile saw. The ticker is its
// only user, and its runs never overlap.
var claimableDrift map[string]claimableReading

// reconcileClaimableVia is the transport-agnostic core of reconcileClaimable.
//
// `_claimables` lives in proxy storage, so each owed wallet's unclaimed rows are
// partitioned by the Gateway proxy that created them:
//
//   - current proxy, or every row when no retired lineage is declared — summed
//     and compared against getClaimable(). A mismatch is a loud per-wallet
//     ERROR. That is the one alarm guarding real money on mainnet, so it must
//     stay sharp.
//   - retired proxy, or a NULL gateway_address once a lineage is declared —
//     stranded pre-swap debt. The current accumulator never held it, so
//     comparing these against it always mismatches. They are excluded from the
//     per-wallet compare and reported as one aggregate WARN per tick. A wallet
//     whose debt is entirely stranded skips its getClaimable call.
//
// With no lineage configured nothing is ever classified stranded.
//
// A wallet that participates in a duplicate-affected contract id is skipped: its
// database and chain views diverge by design, so comparing them yields a
// permanent false positive. The handlers log those rows themselves.
//
// A mismatch alerts only when the previous run saw the same one. getClaimable
// drops to 0 when a claim is mined. The rows turn claimed only when the
// confirmation gate commits the Claimed event. A run between the two sees a gap
// that closes by itself (Sentry BACKEND-11). The function takes the mismatches
// the previous run saw and returns this run's.
func reconcileClaimableVia(
	ctx context.Context, s store.Store, reader claimableReader, previous map[string]claimableReading,
) map[string]claimableReading {
	wallets, err := s.Reward().ListWalletsWithUnclaimedRewards(ctx)
	if err != nil {
		logf("claimable reconcile: list unclaimed-reward wallets failed: %v\n", err)
		return previous
	}

	seen := make(map[string]claimableReading)
	checked, drift, pending, skipped := 0, 0, 0, 0
	strandedWallets := 0
	strandedTotal := new(big.Int)
	for _, wallet := range wallets {
		dup, err := s.League().HasParticipationInDuplicateContract(ctx, wallet)
		if err != nil {
			logf("claimable reconcile: duplicate-contract check for %s failed: %v\n", wallet, err)
			continue
		}
		if dup {
			skipped++
			continue
		}

		// nil maxBlock: both sides must mean "what is owed right now". The row
		// list carries each row's owning proxy for the partition below.
		_, rows, err := s.Reward().SumUnclaimedByWallet(ctx, wallet, nil)
		if err != nil {
			logf("claimable reconcile: SumUnclaimedByWallet(%s) failed: %v\n", wallet, err)
			continue
		}
		live, stranded := splitByGatewayLineage(rows)
		if stranded.Sign() > 0 {
			strandedWallets++
			strandedTotal.Add(strandedTotal, stranded)
		}
		if live.Sign() == 0 && stranded.Sign() > 0 {
			// Entirely pre-swap: the current accumulator says nothing about this
			// wallet. The aggregate WARN below covers it.
			continue
		}

		onchain, err := reader.GetClaimable(nil, common.HexToAddress(wallet))
		if err != nil {
			logf("claimable reconcile: getClaimable(%s) failed: %v\n", wallet, err)
			// A flaky read must not reset a mismatch the next run would confirm.
			if r, ok := previous[wallet]; ok {
				seen[wallet] = r
			}
			continue
		}
		checked++
		if live.Cmp(onchain) != 0 {
			reading := claimableReading{db: live.String(), onchain: onchain.String()}
			seen[wallet] = reading
			if previous[wallet] != reading {
				pending++
				logf("claimable reconcile: wallet %s db_unclaimed=%s on_chain_claimable=%s — alerting if the next run sees the same\n",
					wallet, reading.db, reading.onchain)
				continue
			}
			drift++
			// An owed amount the database and chain disagree on is a
			// money-correctness gap, such as a Claimed or PrizeDistributed
			// reorged out after it was committed. Loud and greppable.
			logErrorf("ERROR: claimable reconcile DRIFT for wallet %s: db_unclaimed=%s on_chain_claimable=%s — manual review required\n",
				wallet, live.String(), onchain.String())
		}
	}

	// One aggregate line per tick, never per wallet: pre-swap debt is a static
	// condition, so a per-wallet error every tick is alarm fatigue. It names the
	// lineage so an operator can tell a config mistake from expected history.
	//
	// Info, not logErrorf: the Error forwarder groups Sentry issues on message
	// text, and the count and total change. The fingerprint names the lineage
	// alone, as logCoverageWarnings does.
	if strandedWallets > 0 {
		label := retiredGatewayLabel()
		msg := fmt.Sprintf("WARN: claimable reconcile: %d wallet(s) / %s atomic units stranded on retired gateway(s) %s — pre-swap rows, not drift; excluded from the drift check (issue #301)",
			strandedWallets, strandedTotal.String(), label)
		logln(msg)
		errtrack.CaptureMessageWithFingerprint(ctx, msg,
			[]string{"claimable-stranded", label},
			map[string]string{"logger": "claimable-reconcile"})
	}
	logf("claimable reconcile: checked %d wallet(s), %d drift, %d pending, %d skipped (duplicate-contract), %d stranded (pre-swap)\n",
		checked, drift, pending, skipped, strandedWallets)
	return seen
}

// splitByGatewayLineage partitions one wallet's unclaimed reward rows in atomic
// USDC into the amount owed by the current Gateway proxy, comparable against
// getClaimable, and the amount stranded on a retired proxy.
//
// cmd/migrate/post_migrate.sql stamps every NULL gateway_address whose league
// is on the configured Base deployment, so a NULL that remains belongs to an
// older deployment: with a lineage declared it is stranded, with no lineage it
// is live.
//
// SumUnclaimedByWallet fails the whole wallet on an invalid amount_usdt, so the
// !ok branch is defensive: skip the row rather than mis-total it.
func splitByGatewayLineage(rows []models.LeagueReward) (live, stranded *big.Int) {
	live, stranded = new(big.Int), new(big.Int)
	for _, row := range rows {
		amount, ok := new(big.Int).SetString(row.AmountUSDT, 10)
		if !ok {
			logf("claimable reconcile: skipping league_rewards row %s with unparseable amount_usdt %q\n", row.ID, row.AmountUSDT)
			continue
		}
		if isRowStrandedPreSwap(row) {
			stranded.Add(stranded, amount)
			continue
		}
		live.Add(live, amount)
	}
	return live, stranded
}

// isRowStrandedPreSwap classifies a single unclaimed reward row — see
// splitByGatewayLineage for the NULL rationale.
func isRowStrandedPreSwap(row models.LeagueReward) bool {
	if row.GatewayAddress == nil {
		return haveRetiredGateways()
	}
	return isRetiredGatewayHex(*row.GatewayAddress)
}

// reconcilePrizePools corrects leagues.prize_pool, in atomic USDC, to the
// on-chain getLeague().prizepool. It covers every ongoing league and every ended
// league still at the '0' sentinel; an ended row with a value is frozen after
// distribute and is skipped.
//
// A league is corrected only when the previous run saw the same database and
// on-chain values. The chain counts a join when it is mined, and the indexer
// credits it only once the confirmation gate commits it. A run between the two
// sees a difference the credit is about to close, and writing the chain value
// then counts the join twice.
//
// A failed read or write is logged and skipped; the read path falls back to the
// entry-fee estimate for a '0' row.
func reconcilePrizePools(ctx context.Context, s store.Store, gw *gateway.Client) {
	prizePoolDrift = reconcilePrizePoolsVia(ctx, s, gw.Gateway, prizePoolDrift)
}

// leagueReader is the one contract read the prize_pool reconcile needs.
type leagueReader interface {
	GetLeague(opts *bind.CallOpts, leagueId *big.Int) (gateway.IGatewayLeague, error)
}

type poolReading struct{ db, onchain string }

// prizePoolDrift is what the last reconcile saw and left alone. The startup call
// and the guarded ticker are its only users, and they never overlap.
var prizePoolDrift map[models.LeagueID]poolReading

// reconcilePrizePoolsVia takes the differences the previous run left alone and
// returns the ones this run leaves alone.
func reconcilePrizePoolsVia(
	ctx context.Context, s store.Store, reader leagueReader, previous map[models.LeagueID]poolReading,
) map[models.LeagueID]poolReading {
	ongoing := true
	ended := false

	live, err := s.League().List(ctx, store.LeagueFilter{Active: &ongoing}, nil)
	if err != nil {
		logf("prize_pool reconcile: list ongoing leagues failed: %v\n", err)
		live = nil
	}
	past, err := s.League().List(ctx, store.LeagueFilter{Active: &ended}, nil)
	if err != nil {
		logf("prize_pool reconcile: list ended leagues failed: %v\n", err)
		past = nil
	}

	targets := make([]models.League, 0, len(live)+8)
	targets = append(targets, live...)
	for _, lg := range past {
		if lg.PrizePool == "" || lg.PrizePool == "0" {
			targets = append(targets, lg) // legacy / un-backfilled ended row
		}
	}

	deferred := make(map[models.LeagueID]poolReading)
	inStep, corrected, failed := 0, 0, 0
	for _, lg := range targets {
		if lg.ContractLeagueID == nil {
			continue // never promoted on-chain — nothing to read
		}
		onchain, err := reader.GetLeague(nil, new(big.Int).SetUint64(*lg.ContractLeagueID))
		if err != nil {
			logf("prize_pool reconcile: getLeague(%d) for %s failed: %v\n", *lg.ContractLeagueID, lg.ID, err)
			failed++
			continue
		}
		reading := poolReading{db: lg.PrizePool, onchain: onchain.Prizepool.String()}
		if reading.db == reading.onchain {
			inStep++
			continue
		}
		if previous[lg.ID] != reading {
			deferred[lg.ID] = reading
			logf("prize_pool reconcile: league %s (contract %d) db=%s on_chain=%s — correcting if the next run sees the same\n",
				lg.ID, *lg.ContractLeagueID, reading.db, reading.onchain)
			continue
		}
		// A '0' or '' sentinel is a first-time backfill, not drift.
		if reading.db != "" && reading.db != "0" {
			logErrorf("WARN: prize_pool reconcile DRIFT for league %s (contract %d): db=%s on_chain=%s — correcting to on-chain\n",
				lg.ID, *lg.ContractLeagueID, reading.db, reading.onchain)
		}
		set, err := s.League().SetPrizePool(ctx, lg.ID, reading.db, reading.onchain)
		if err != nil {
			logf("prize_pool reconcile: SetPrizePool(%s) failed: %v\n", lg.ID, err)
			failed++
			continue
		}
		if !set {
			logf("prize_pool reconcile: league %s moved from db=%s during the run — left for the next run\n", lg.ID, reading.db)
			continue
		}
		corrected++
	}
	logf("prize_pool reconcile: %d league(s) in step, %d corrected, %d deferred, %d failed\n",
		inStep, corrected, len(deferred), failed)
	return deferred
}
