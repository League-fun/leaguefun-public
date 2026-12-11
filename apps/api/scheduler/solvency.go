package main

import (
	"context"
	"fmt"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
)

// solvencyDeficitTolerance is the largest obligations-minus-balance gap the
// check treats as solvent, in the payment token's atomic units.
//
// It is zero. Every read in one check is pinned to a single block, so balance
// and obligations are a consistent snapshot with no cross-block skew and no
// rounding slack to forgive. A deficit of one atomic unit at a pinned block is a
// genuine accounting anomaly and must alert. Widen it only with an
// on-chain-verified reason, never to silence a real deficit.
const solvencyDeficitTolerance = 0

// solvencyLeagueStatusActive is Gateway.sol's League.Status value for an active,
// not-yet-distributed league. A prizepool counts as an obligation only while the
// on-chain status is Active: distribute() credits the per-player claimables and
// leaves prizepool nonzero in the same transaction, so gating on status at a
// pinned block counts exactly one of prizepool or claimables per league, never
// both and never neither.
const solvencyLeagueStatusActive uint8 = 0

// solvencyChainViews is the read-only slice of the Gateway binding the solvency
// check consumes. It is injected rather than reached for through
// *gateway.Client, so the accounting logic is testable against a fake with no
// live RPC.
//
// Money safety: this interface exposes read-only eth_call views only — no
// Distribute, Claim, Withdraw, TopUp or any other transactor method. The check
// holds nothing but this and tokenBalanceView, so it is structurally incapable
// of submitting a transaction; it can only observe and alert. The var _
// assertions at the bottom of this file prove the production abigen binding
// satisfies the read-only shape. Never widen this interface with a
// state-changing method.
type solvencyChainViews interface {
	GetLeague(opts *bind.CallOpts, leagueId *big.Int) (gateway.IGatewayLeague, error)
	MerkleLeague(opts *bind.CallOpts, leagueId *big.Int) (gateway.IGatewayMerkleLeague, error)
	GetClaimable(opts *bind.CallOpts, player common.Address) (*big.Int, error)
	ReferralPool(opts *bind.CallOpts) (*big.Int, error)
	PaymentToken(opts *bind.CallOpts) (common.Address, error)
}

// tokenBalanceView is the one read-only ERC-20 view the check needs: the gateway
// contract's balance of its own payment token. It is separate from
// solvencyChainViews because it binds a different contract, the payment token
// resolved at runtime through PaymentToken(). It exposes no transfer or approve
// method.
type tokenBalanceView interface {
	BalanceOf(opts *bind.CallOpts, account common.Address) (*big.Int, error)
}

// solvencyDeps bundles the injected seams checkSolvency needs, so the algorithm
// runs in tests without a live chain. newTokenView is a closure because the
// token binding is constructed lazily, only after the payment-token address is
// read at the pinned block. latestBlock resolves the chain head so the pinned
// block can sit confirmations-deep.
type solvencyDeps struct {
	chain         solvencyChainViews
	gatewayAddr   common.Address
	confirmations uint64
	latestBlock   func(ctx context.Context) (uint64, error)
	newTokenView  func(token common.Address) (tokenBalanceView, error)
}

// solvencyDepsFrom builds the production solvencyDeps from a live gateway client
// and the reorg confirmation depth. Both abigen bindings satisfy the read-only
// view interfaces directly, so no transactor is ever handed to the check.
func solvencyDepsFrom(gw *gateway.Client, confirmations uint64) solvencyDeps {
	return solvencyDeps{
		chain:         gw.Gateway,
		gatewayAddr:   gw.Address,
		confirmations: confirmations,
		latestBlock:   gw.GetBlockNumber,
		newTokenView: func(token common.Address) (tokenBalanceView, error) {
			erc20, err := gateway.NewERC20(token, gw.EthClient)
			if err != nil {
				return nil, err
			}
			return erc20, nil
		},
	}
}

// checkSolvency asserts, read-only and alert-only, the Gateway's on-chain
// solvency invariant at a single pinned block N:
//
//	balanceOf(gateway) @N  >=  Σ prizepool(league) for on-chain-Active leagues @N
//	                         +  Σ getClaimable(wallet) for all owed wallets @N
//	                         +  referralPool() @N
//	                         +  Σ (total − paid) of published Merkle lists @N
//	                         +  Σ prizepool of cancelled, unpublished Merkle leagues @N
//
// It never moves funds and never mutates DB or chain state: on a violation it
// emits one alert for manual reconciliation and returns. It is the periodic
// backstop for money-correctness bugs no per-event check can see — a miscredit,
// a missed or duplicated distribute, an unexpected withdrawal, a reorg past the
// confirmation gate — because it compares the aggregate custody balance against
// everything the contract owes.
//
// Four rules hold the accounting together:
//
//   - referralPool(), not a total-outstanding figure. Only the funded pool is
//     money the contract holds, and the contract keeps
//     `_referralPool == sum(_referralClaimable[*])` at every state transition.
//
//   - Status-gated prizepools, so a mid-distribution league contributes its
//     prizepool or its claimables, never both. See solvencyLeagueStatusActive.
//
//   - The DB enumerates, the chain prices. The owed-wallet and candidate-league
//     sets come from the DB; every amount is read from chain at block N.
//
//   - Leagues dedupe by contract id, because duplicate rows share one on-chain
//     id and would otherwise count a prizepool twice. Duplicate WALLETS are not
//     skipped: their on-chain getClaimable is real money owed.
//
// Failure handling is asymmetric:
//
//   - Core reads (chain head, payment token, balance, referral pool) and the DB
//     enumeration queries: on error, log a warning and return without
//     asserting. Partial data could bias the comparison in either direction, so
//     asserting on it risks a false alert. No OK line either — silence rather
//     than a false all-clear.
//
//   - Per-item reads (one league's getLeague, one wallet's getClaimable): skip
//     the item and count it. Dropping an obligation only shrinks the right-hand
//     side, so the surviving total is a valid lower bound and a deficit against
//     it is real. The skip counts print so an operator sees it was partial.
//
// It returns an error only when it aborts, so the reconcile job's cron monitor
// records the run as failed.
func checkSolvency(ctx context.Context, s store.Store, deps solvencyDeps) error {
	// Pin block N = latest - confirmations, so every read below sees one
	// confirmations-deep, reorg-stable snapshot.
	latest, err := deps.latestBlock(ctx)
	if err != nil {
		return solvencyAbort("solvency check aborted: read chain head failed: %w", err)
	}
	if latest < deps.confirmations {
		// Only reachable on a near-empty dev chain. No confirmations-deep block
		// to pin, so do not assert.
		return solvencyAbort("solvency check aborted: chain head %d shallower than confirmation depth %d", latest, deps.confirmations)
	}
	n := latest - deps.confirmations
	opts := &bind.CallOpts{BlockNumber: new(big.Int).SetUint64(n), Context: ctx}

	// Core reads, all pinned to N. Any failure aborts without asserting.
	tokenAddr, err := deps.chain.PaymentToken(opts)
	if err != nil {
		return solvencyAbort("solvency check aborted at block %d: read payment token failed: %w", n, err)
	}
	tokenView, err := deps.newTokenView(tokenAddr)
	if err != nil {
		return solvencyAbort("solvency check aborted at block %d: bind payment token %s failed: %w", n, tokenAddr.Hex(), err)
	}
	balance, err := tokenView.BalanceOf(opts, deps.gatewayAddr)
	if err != nil {
		return solvencyAbort("solvency check aborted at block %d: read gateway balance failed: %w", n, err)
	}
	pool, err := deps.chain.ReferralPool(opts)
	if err != nil {
		return solvencyAbort("solvency check aborted at block %d: read referral pool failed: %w", n, err)
	}
	if balance == nil || pool == nil {
		return solvencyAbort("solvency check aborted at block %d: nil balance/referral-pool from chain", n)
	}

	// A failed enumeration leaves the owed-wallet or candidate-league set
	// incomplete in an unknown way, so abort without printing OK.
	wallets, err := s.Reward().ListWalletsWithUnclaimedRewards(ctx)
	if err != nil {
		return solvencyAbort("solvency check aborted at block %d: list owed wallets failed: %w", n, err)
	}
	// LeagueFilter{} lists all leagues. The on-chain status gate below, not the
	// DB filter, decides whose prizepool counts, so a distributed league is read
	// but excluded and never double-counts against its claimables.
	leagues, err := s.League().List(ctx, store.LeagueFilter{}, nil)
	if err != nil {
		return solvencyAbort("solvency check aborted at block %d: list leagues failed: %w", n, err)
	}

	// Σ prizepool for on-chain-Active leagues, deduped by contract id. A skipped
	// item keeps the sum a valid lower bound.
	prizepools, merkleOwed := new(big.Int), new(big.Int)
	seen := make(map[uint64]struct{}, len(leagues))
	skippedLeagues := 0
	for _, lg := range leagues {
		if lg.ContractLeagueID == nil {
			continue // never promoted on-chain — nothing to read
		}
		id := *lg.ContractLeagueID
		if _, dup := seen[id]; dup {
			continue // duplicate row — read each contract id exactly once
		}
		seen[id] = struct{}{}

		onchain, err := deps.chain.GetLeague(opts, new(big.Int).SetUint64(id))
		if err != nil {
			skippedLeagues++
			continue
		}
		if onchain.Status == solvencyLeagueStatusActive && onchain.Prizepool != nil {
			prizepools.Add(prizepools, onchain.Prizepool)
		}
		if !isMerkleLeague(lg) {
			continue
		}
		merkle, err := deps.chain.MerkleLeague(opts, new(big.Int).SetUint64(id))
		if err != nil || merkle.Total == nil || merkle.Paid == nil {
			skippedLeagues++
			continue
		}
		switch {
		case merkle.Settled:
			merkleOwed.Add(merkleOwed, new(big.Int).Sub(merkle.Total, merkle.Paid))
		case onchain.Status == leagueStatusCancelled && onchain.Prizepool != nil:
			// A cancel moves no tokens: the pool stays until the refund list.
			merkleOwed.Add(merkleOwed, onchain.Prizepool)
		}
	}

	// Σ getClaimable for every owed wallet; a failed read skips and counts.
	claimables := new(big.Int)
	skippedWallets := 0
	for _, wallet := range wallets {
		owed, err := deps.chain.GetClaimable(opts, common.HexToAddress(wallet))
		if err != nil || owed == nil {
			skippedWallets++
			continue
		}
		claimables.Add(claimables, owed)
	}

	obligations := new(big.Int).Add(prizepools, claimables)
	obligations.Add(obligations, pool)
	obligations.Add(obligations, merkleOwed)

	deficit := new(big.Int).Sub(obligations, balance)
	if deficit.Cmp(big.NewInt(solvencyDeficitTolerance)) > 0 {
		logErrorf("ALERT: SOLVENCY INVARIANT VIOLATED at block %d: balance=%s < obligations=%s "+
			"(prizepools=%s claimables=%s referral_pool=%s merkle=%s) deficit=%s [skipped: %d league(s), %d wallet(s)] "+
			"— manual reconciliation required, do NOT auto-correct\n",
			n, balance, obligations, prizepools, claimables, pool, merkleOwed, deficit, skippedLeagues, skippedWallets)
		// The check completed and the ALERT line reports the deficit, so the run did not fail.
		return nil
	}

	surplus := new(big.Int).Sub(balance, obligations)
	logf("solvency: OK at block %d — balance=%s obligations=%s surplus=%s "+
		"(prizepools=%s claimables=%s referral_pool=%s merkle=%s) [skipped: %d league(s), %d wallet(s)]\n",
		n, balance, obligations, surplus, prizepools, claimables, pool, merkleOwed, skippedLeagues, skippedWallets)
	return nil
}

// solvencyAbort logs a WARN abort line and returns the same text as the error
// that fails the reconcile job's cron check-in. The format takes %w for the
// cause; the log line prints the cause as %v does.
func solvencyAbort(format string, args ...any) error {
	err := fmt.Errorf(format, args...)
	logErrorf("WARN: %v\n", err)
	return err
}

// Compile-time money-safety proof: the production abigen bindings satisfy the
// read-only view interfaces above. Those interfaces expose no transactor method,
// so code holding only them cannot submit a transaction — the type system, not a
// review, is what keeps the solvency check from moving funds.
var (
	_ solvencyChainViews = (*gateway.Gateway)(nil)
	_ tokenBalanceView   = (*gateway.ERC20)(nil)
)
