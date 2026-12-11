package main

import (
	"context"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/atomicallocation"
	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/merkletree"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// baseMerkle is set at boot when the Gateway answers merkleLiability().
var baseMerkle *baseMerkleConfig

type baseMerkleConfig struct {
	chain      string
	fromBlock  uint64
	publishing bool
}

// Gateway league status (Gateway.sol LeagueStatus).
const (
	leagueStatusActive    = 0
	leagueStatusCancelled = 2
)

// isMerkleLeague reports whether the league row was created in Merkle mode.
func isMerkleLeague(league models.League) bool {
	return league.SettlementMode != nil && *league.SettlementMode == models.SettlementModeMerkle
}

// publishMerkleSettlement builds the league's list, stores it, and sends
// publishSettlement; the off-site loop copies its file. The chain refuses a second publish, and
// the list is a function of final chain and leaderboard state, so a retry
// after any failure is safe. The SettlementPublished handler marks the row.
func publishMerkleSettlement(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts, league models.League) error {
	if baseMerkle == nil || !baseMerkle.publishing || league.ContractLeagueID == nil {
		return nil
	}
	id := new(big.Int).SetUint64(*league.ContractLeagueID)
	merkle, err := gwClient.Gateway.MerkleLeague(nil, id)
	if err != nil {
		return fmt.Errorf("merkleLeague(%d): %w", id, err)
	}
	if merkle.Settled {
		return nil
	}
	onChain, err := gwClient.Gateway.GetLeague(nil, id)
	if err != nil {
		return fmt.Errorf("getLeague(%d): %w", id, err)
	}
	var kind string
	var rows []prizefile.Row
	switch onChain.Status {
	case leagueStatusActive:
		if time.Now().Unix() < int64(merkle.SettlementEligibleAt) {
			return nil
		}
		kind = prizefile.KindPrize
		rows, err = basePrizeRows(ctx, s, league, onChain.Prizepool)
	case leagueStatusCancelled:
		kind = prizefile.KindRefund
		var seed *big.Int
		if rows, seed, err = refundRows(ctx, gwClient, id); err == nil {
			err = refundCoversPool(rows, seed, onChain.Prizepool)
		}
	default:
		return nil
	}
	if err != nil {
		return err
	}
	built, err := storeList(ctx, s, league, kind, rows)
	if err != nil {
		return err
	}

	logf("Publishing the %s list of league %s (contract id %d, %d leaves, total %s)\n", kind, league.ID, id, len(rows), built.Total)
	receipt, err := sendSettlementTx(ctx, gwClient.EthClient, auth.From, signerhealth.PublishSettlement, settlementReceiptTimeout, func() (*types.Transaction, error) {
		return gwClient.Gateway.PublishSettlement(auth, id, kind == prizefile.KindRefund, built.Root, built.Total, built.ListHash)
	})
	if err != nil {
		return fmt.Errorf("publishSettlement: %w", err)
	}
	if receipt == nil {
		logf("League %s waits for the next pass: the signer has a pending transaction\n", league.ID)
		return nil
	}
	logf("Published the %s list of league %s (tx %s)\n", kind, league.ID, receipt.TxHash.Hex())
	return nil
}

// settlementReceiptTimeout bounds one pass's wait for a settlement
// transaction. A transaction still pending after it makes the next pass skip.
const settlementReceiptTimeout = 3 * time.Minute

// settlementSender is the part of the Ethereum client a settlement send uses.
type settlementSender interface {
	bind.DeployBackend
	signerhealth.Reader
	PendingNonceAt(ctx context.Context, account common.Address) (uint64, error)
	NonceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (uint64, error)
}

// sendSettlementTx sends one transaction from the scheduler signer and waits
// at most timeout for its receipt. While the signer has a pending transaction
// it sends nothing and returns a nil receipt, because a second send queues
// behind the first and repeats its work.
func sendSettlementTx(ctx context.Context, client settlementSender, from common.Address, op signerhealth.Operation, timeout time.Duration, send func() (*types.Transaction, error)) (*types.Receipt, error) {
	signerMu.Lock()
	pending, err := client.PendingNonceAt(ctx, from)
	var confirmed uint64
	if err == nil {
		confirmed, err = client.NonceAt(ctx, from, nil)
	}
	if err != nil || pending > confirmed {
		signerMu.Unlock()
		if err != nil {
			return nil, fmt.Errorf("read the nonce of signer %s: %w", from.Hex(), err)
		}
		return nil, nil
	}
	tx, err := send()
	signerMu.Unlock()
	if err != nil {
		return nil, signerhealth.Explain(ctx, client, from, op, err)
	}
	wait, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	receipt, err := bind.WaitMined(wait, client, tx)
	if err != nil {
		return nil, fmt.Errorf("wait for %s: %w", tx.Hash().Hex(), err)
	}
	if receipt.Status != 1 {
		return nil, fmt.Errorf("%s reverted", tx.Hash().Hex())
	}
	return receipt, nil
}

// baseRow is a Base prize leaf. A wallet that is not an EVM address fails the
// publish, because common.HexToAddress would pay the zero address.
func baseRow(wallet string, amount *big.Int) (prizefile.Row, error) {
	if !common.IsHexAddress(wallet) {
		return prizefile.Row{}, fmt.Errorf("%q is not an EVM address", wallet)
	}
	return evmRow(common.HexToAddress(wallet), amount), nil
}

// prizeRows pays the leaderboard with the league's prize curve, floored for the
// fee the chain took from each entry. Tied ranks sort by wallet, so the list is
// the same on every build.
func prizeRows(ctx context.Context, s store.Store, league models.League, pool *big.Int, feeBps uint16, row func(string, *big.Int) (prizefile.Row, error)) ([]prizefile.Row, error) {
	leaderboard, err := s.Leaderboard().GetByLeagueID(ctx, league.ID)
	if err != nil {
		return nil, fmt.Errorf("read the leaderboard: %w", err)
	}
	sort.SliceStable(leaderboard, func(a, b int) bool {
		if leaderboard[a].Rank != leaderboard[b].Rank {
			return leaderboard[a].Rank < leaderboard[b].Rank
		}
		return strings.ToLower(leaderboard[a].WalletAddress) < strings.ToLower(leaderboard[b].WalletAddress)
	})
	leaderboard = distribution.OnChainRows(leaderboard)
	ranks := make([]int, len(leaderboard))
	for i, row := range leaderboard {
		ranks[i] = row.Rank
	}
	amounts, err := atomicallocation.Amounts(pool, ranks, distribution.LadderOf(league), feeBps)
	if err != nil {
		return nil, err
	}
	var rows []prizefile.Row
	for i, entry := range leaderboard {
		if amounts[i].Sign() == 0 {
			continue
		}
		paid, err := row(entry.WalletAddress, amounts[i])
		if err != nil {
			return nil, fmt.Errorf("leaderboard wallet %q: %w", entry.WalletAddress, err)
		}
		rows = append(rows, paid)
	}
	return rows, nil
}

// basePrizeRows is the Base prize list. It is the only caller of the repeat
// refusal, so Solana cannot reach it (TestOnlyBaseRefusesARepeatedWinner).
func basePrizeRows(ctx context.Context, s store.Store, league models.League, pool *big.Int) ([]prizefile.Row, error) {
	rows, err := prizeRows(ctx, s, league, pool, distribution.OwnerFeeBps, baseRow)
	if err != nil {
		return nil, err
	}
	return rows, refuseRepeatedBaseWinner(league, rows)
}

// refuseRepeatedBaseWinner refuses a Base prize list that names one account
// twice. Each leaf pays on its own, and the Gateway refuses a second join from
// one address, so a repeat means the rows drifted (issue #306). Solana lists are
// exempt: the program has no membership check, so two players can share one
// wallet and each leaf is owed.
func refuseRepeatedBaseWinner(league models.League, rows []prizefile.Row) error {
	accounts := make([][32]byte, len(rows))
	for i, row := range rows {
		accounts[i] = row.Account
	}
	if i := firstDuplicate(accounts); i >= 0 {
		return fmt.Errorf("refusing the prize list of league %s: account %s appears twice; %s", league.ID, rows[i].Text, duplicateWinnerRemedy)
	}
	return nil
}

// refundCoversPool holds when the refunds and the treasury seed make up the
// whole pool. The chain checks only that the total fits the pool and takes one
// list, so a short history read would release the missing fees to excess.
func refundCoversPool(rows []prizefile.Row, seed, pool *big.Int) error {
	sum := new(big.Int).Set(seed)
	for _, row := range rows {
		sum.Add(sum, row.Amount)
	}
	if sum.Cmp(pool) != 0 {
		return fmt.Errorf("refunds and seed sum to %s, but the pool holds %s: the history read is incomplete", sum, pool)
	}
	return nil
}

// refundRows returns every positive join and sponsorship of the league, in
// chain order, and its treasury seed. It runs after the chain reports the
// league cancelled, which stops joins and sponsorships.
func refundRows(ctx context.Context, gwClient *gateway.Client, id *big.Int) ([]prizefile.Row, *big.Int, error) {
	if err := ensureGatewayEventIDs(); err != nil {
		return nil, nil, err
	}
	logs, err := refundLogs(ctx, gwClient.EthClient, gwClient.Address, baseMerkle.fromBlock, id)
	if err != nil {
		return nil, nil, fmt.Errorf("read the joins and sponsorships of league %d: %w", id, err)
	}
	sort.SliceStable(logs, func(a, b int) bool {
		if logs[a].BlockNumber != logs[b].BlockNumber {
			return logs[a].BlockNumber < logs[b].BlockNumber
		}
		return logs[a].Index < logs[b].Index
	})
	var rows []prizefile.Row
	seed := new(big.Int)
	for _, lg := range logs {
		var account common.Address
		var amount *big.Int
		switch lg.Topics[0] {
		case evtLeagueSeeded:
			ev, err := gwClient.Gateway.ParseLeagueSeeded(lg)
			if err != nil {
				return nil, nil, err
			}
			seed.Add(seed, ev.Amount)
			continue
		case evtPlayerApplied:
			ev, err := gwClient.Gateway.ParsePlayerApplied(lg)
			if err != nil {
				return nil, nil, err
			}
			account, amount = ev.Player, ev.PrizePoolContribution
		default:
			ev, err := gwClient.Gateway.ParseLeagueSponsored(lg)
			if err != nil {
				return nil, nil, err
			}
			account, amount = ev.Sponsor, ev.Amount
		}
		if amount.Sign() > 0 {
			rows = append(rows, evmRow(account, amount))
		}
	}
	return rows, seed, nil
}

// refundLogs reads the configured history in bounded provider-safe pages.
func refundLogs(ctx context.Context, reader gateway.LogReader, address common.Address, from uint64, id *big.Int) ([]types.Log, error) {
	return gateway.PagedLogs(ctx, reader, from, ethereum.FilterQuery{
		Addresses: []common.Address{address},
		Topics:    [][]common.Hash{{evtPlayerApplied, evtLeagueSponsored, evtLeagueSeeded}, {common.BigToHash(id)}},
	})
}

func evmRow(address common.Address, amount *big.Int) prizefile.Row {
	return prizefile.Row{Account: merkletree.EVMAccount(address), Text: strings.ToLower(address.Hex()), Amount: amount}
}

// storeList builds a list and stores it with its rows before the publish
// transaction is sent. The off-site loop writes its file afterwards.
func storeList(ctx context.Context, s store.Store, league models.League, kind string, rows []prizefile.Row) (prizefile.Built, error) {
	header, err := listHeader(league, kind)
	if err != nil {
		return prizefile.Built{}, err
	}
	built, err := prizefile.Build(header, rows)
	if err != nil {
		return built, err
	}
	list := models.SettlementList{
		LeagueID: league.ID, Kind: models.SettlementKindPrize, Root: built.Root[:], Total: built.Total.String(), ListHash: built.ListHash[:],
	}
	if kind == prizefile.KindRefund {
		list.Kind = models.SettlementKindRefund
	}
	leaves := make([]models.SettlementLeaf, len(rows))
	for i, row := range rows {
		leaves[i] = models.SettlementLeaf{LeagueID: league.ID, LeafIndex: uint64(i), Account: row.Text, Amount: row.Amount.String()}
	}
	if err := s.Settlement().SaveList(ctx, list, leaves); err != nil {
		return built, fmt.Errorf("store the %s list: %w", kind, err)
	}
	return built, nil
}
