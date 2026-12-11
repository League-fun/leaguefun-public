package main

import (
	"context"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"sync"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// signerMu serializes every scheduler-originated signed transaction on the
// shared *bind.TransactOpts. Two concurrent goroutines would otherwise fetch
// the same pending nonce and the second reverts with "Nonce too low". Hold it
// around any gwClient.Gateway.X(auth, ...) call in this package.
var signerMu sync.Mutex

// duplicateWinnerRemedy tells the operator where a repeated Base winner comes from.
const duplicateWinnerRemedy = "more than one league_participants row of this league holds that wallet, and the chain holds one; fix the rows, and the next pass pays"

// Fixed splits use Merkle settlement because rounded tie shares may not total 10000 bps.
//
// The rewards-existence gate lives in the caller (buildLeagueLeaderboard), and
// the league_rewards rows are written by handlePrizeDistributed when the event
// lands. So a failed submission or mine returns an error, the caller logs it,
// and the next tick finds no rewards and retries naturally.
func distributeLeague(ctx context.Context, league models.League, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts) error {
	if distribution.LadderOf(league).Fixed() {
		logErrorf("ERROR: refusing legacy distribution for fixed-split league %s; Merkle settlement is required\n", league.ID)
		return nil
	}
	if auth == nil {
		// No signer: startup already warned. Success, so the caller does not log
		// spam every tick.
		logf("Skipping distribution for league %s — no signer configured\n", league.ID)
		return nil
	}
	if league.ContractLeagueID == nil {
		logf("Skipping distribution for league %s — no contract_league_id (legacy row)\n", league.ID)
		return nil
	}

	rows, err := s.Leaderboard().GetByLeagueID(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("fetching leaderboard: %w", err)
	}
	if len(rows) == 0 {
		logf("Skipping distribution for league %s — empty leaderboard\n", league.ID)
		return nil
	}

	// Tied ranks sub-sorted by WalletAddress for deterministic on-chain ordering.
	sort.SliceStable(rows, func(a, b int) bool {
		if rows[a].Rank != rows[b].Rank {
			return rows[a].Rank < rows[b].Rank
		}
		return strings.ToLower(rows[a].WalletAddress) < strings.ToLower(rows[b].WalletAddress)
	})
	rows = distribution.OnChainRows(rows)

	bps := distribution.ComputeBpsFor(rows, distribution.LadderOf(league))

	// Zero-bps entries cost one cold SLOAD and one SSTORE each on the contract.
	rows, bps = filterNonZeroBps(rows, bps)

	if len(rows) == 0 {
		logf("Skipping distribution for league %s — no winners (all bps == 0)\n", league.ID)
		return nil
	}

	players := make([]common.Address, len(rows))
	percentages := make([]*big.Int, len(rows))
	for i, row := range rows {
		players[i] = common.HexToAddress(row.WalletAddress)
		percentages[i] = big.NewInt(int64(bps[i]))
	}
	// The deployed Gateway credits a repeated address once per entry (issue #306).
	// The Gateway refuses a second join from one address (AlreadyInLeague), so a
	// repeat means the rows drifted from the chain.
	if i := firstDuplicate(players); i >= 0 {
		return fmt.Errorf("refusing to distribute league %s: winner %s appears twice; %s", league.ID, strings.ToLower(players[i].Hex()), duplicateWinnerRemedy)
	}

	leagueIdBig := new(big.Int).SetUint64(*league.ContractLeagueID)

	// Ask the chain whether the league is still Active first: Distribute on a
	// Completed league reverts with LeagueNotActive(), and retrying it every tick
	// is a storm. Status enum (Gateway.sol): 0 = Active, 1 = Completed,
	// 2 = Cancelled. Non-Active is a successful no-op, with no DB write: the
	// caller's rewardsExist gate decides re-entry.
	onChainLeague, err := gwClient.Gateway.GetLeague(nil, leagueIdBig)
	if err != nil {
		return fmt.Errorf("on-chain GetLeague(contract id %d) for league %s: %w", *league.ContractLeagueID, league.ID, err)
	}
	if onChainLeague.Status != 0 {
		logf("Skipping distribution for league %s (contract id %d) — on-chain status=%d (Active=0, Completed=1, Cancelled=2)\n",
			league.ID, *league.ContractLeagueID, onChainLeague.Status)
		return nil
	}

	// A row with no recorded mode can still be a Merkle league on chain.
	if baseMerkle != nil {
		merkle, err := gwClient.Gateway.MerkleLeague(nil, leagueIdBig)
		if err != nil {
			return fmt.Errorf("on-chain MerkleLeague(contract id %d) for league %s: %w", *league.ContractLeagueID, league.ID, err)
		}
		if merkle.Mode == merkleSettlementMode {
			return publishMerkleSettlement(ctx, s, gwClient, auth, league)
		}
	}

	logf("Broadcasting distribute for league %s (contract id %d, %d players)...\n", league.ID, *league.ContractLeagueID, len(rows))
	receipt, err := sendSettlementTx(ctx, gwClient.EthClient, auth.From, signerhealth.Distribute, settlementReceiptTimeout, func() (*types.Transaction, error) {
		return gwClient.Gateway.Distribute(auth, leagueIdBig, players, percentages)
	})
	if err != nil {
		return fmt.Errorf("distribute: %w", err)
	}
	if receipt == nil {
		logf("League %s waits for the next pass: the signer has a pending transaction\n", league.ID)
		return nil
	}

	logf("Distribution submitted for league %s (tx %s, %d players) — rewards will be persisted by event sync\n", league.ID, receipt.TxHash.Hex(), len(rows))
	return nil
}

// filterNonZeroBps drops (row, bps) pairs where bps == 0, preserving the order
// of the surviving entries. Returned slices have equal length. Caller is
// responsible for handling the all-zeros case (returns two empty slices).
func filterNonZeroBps(rows []models.LeagueLeaderboard, bps []int) ([]models.LeagueLeaderboard, []int) {
	keptRows := make([]models.LeagueLeaderboard, 0, len(rows))
	keptBps := make([]int, 0, len(bps))
	for i := range rows {
		if bps[i] == 0 {
			continue
		}
		keptRows = append(keptRows, rows[i])
		keptBps = append(keptBps, bps[i])
	}
	return keptRows, keptBps
}

// firstDuplicate returns the index of the first item seen before, or -1.
func firstDuplicate[T comparable](items []T) int {
	seen := make(map[T]struct{}, len(items))
	for i, item := range items {
		if _, ok := seen[item]; ok {
			return i
		}
		seen[item] = struct{}{}
	}
	return -1
}
