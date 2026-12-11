package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/crypto"
)

// listHeader names a league's list in its file: the chain key, the deployment,
// and the league's reference on chain.
func listHeader(league models.League, kind string) (prizefile.Header, error) {
	header := prizefile.Header{DeploymentID: league.DeploymentID, League: league.ID.String(), Kind: kind}
	switch {
	case solanaChains[league.DeploymentID] != nil && len(league.NativeLeagueReference) == 32:
		header.Chain = solanaChains[league.DeploymentID].chain
		header.Reference = solanatx.PublicKey(league.NativeLeagueReference).String()
	case baseMerkle != nil && baseDeploymentID != nil && league.DeploymentID == *baseDeploymentID && league.ContractLeagueID != nil:
		header.Chain = baseMerkle.chain
		header.Reference = strconv.FormatUint(*league.ContractLeagueID, 10)
	default:
		return header, fmt.Errorf("league %s has no chain this scheduler serves", league.ID)
	}
	return header, nil
}

// copyListsOffsite writes the file of every list not yet off-site. Each copy
// is rebuilt from the database, checked against the stored list hash, written,
// read back, and only then marked. A retry writes the same bytes to the same
// key, so a crash at any step is safe. One failing list does not hold back the
// others.
func copyListsOffsite(ctx context.Context, s store.Store, files prizefile.Store) error {
	lists, err := s.Settlement().PendingOffsite(ctx)
	if err != nil {
		return err
	}
	for _, list := range lists {
		if err := copyListOffsite(ctx, s, files, list); err != nil {
			logErrorf("ERROR: off-site copy of the list of league %s: %v (will retry next pass)\n", list.LeagueID, err)
		}
	}
	return nil
}

func copyListOffsite(ctx context.Context, s store.Store, files prizefile.Store, list models.SettlementList) error {
	league, err := s.League().GetByID(ctx, list.LeagueID, nil)
	if err != nil {
		return err
	}
	kind := prizefile.KindPrize
	if list.Kind == models.SettlementKindRefund {
		kind = prizefile.KindRefund
	}
	header, err := listHeader(league, kind)
	if err != nil {
		return err
	}
	leaves, err := s.Settlement().Leaves(ctx, list.LeagueID)
	if err != nil {
		return err
	}
	rows := make([]prizefile.Row, len(leaves))
	for i, leaf := range leaves {
		account, err := prizefile.AccountOf(header.Chain, leaf.Account)
		if err != nil {
			return err
		}
		amount, ok := new(big.Int).SetString(leaf.Amount, 10)
		if !ok {
			return fmt.Errorf("leaf %d has no amount", leaf.LeafIndex)
		}
		rows[i] = prizefile.Row{Account: account, Text: leaf.Account, Amount: amount}
	}
	built, err := prizefile.Build(header, rows)
	if err != nil {
		return err
	}
	if !bytes.Equal(built.ListHash[:], list.ListHash) {
		return errors.New("the stored leaves do not rebuild to the stored list hash")
	}
	key := prizefile.Key(header)
	if err := files.Put(ctx, key, built.Data); err != nil {
		return err
	}
	stored, err := files.Get(ctx, key)
	if err != nil {
		return fmt.Errorf("read back %s: %w", key, err)
	}
	if crypto.Keccak256Hash(stored) != built.ListHash {
		return fmt.Errorf("%s reads back different bytes", key)
	}
	marked, err := s.Settlement().MarkOffsite(ctx, list.LeagueID, list.ListHash, time.Now())
	if err == nil && marked {
		logf("Settlement list of league %s stored off-site at %s\n", list.LeagueID, key)
	}
	return err
}
