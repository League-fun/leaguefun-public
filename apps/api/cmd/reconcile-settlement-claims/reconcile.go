package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// claimEvent is one SettlementClaimed log, as the chain emitted it.
type claimEvent struct {
	ContractLeagueID uint64
	Index            uint64
	Account          string
	Amount           string
	TxHash           string
	Block            uint64
}

type leagueReader interface {
	GetByContractID(ctx context.Context, contractLeagueID uint64, user *models.User) (models.League, error)
}

type leafRows interface {
	Leaves(ctx context.Context, leagueID models.LeagueID) ([]models.SettlementLeaf, error)
	MarkClaimed(ctx context.Context, leagueID models.LeagueID, index uint64, txHash string, at time.Time) (bool, error)
}

type reconciler struct {
	leagues  leagueReader
	rows     leafRows
	notFound func(error) bool
	apply    bool
	now      func() time.Time
}

type outcome struct {
	ContractLeague uint64 `json:"contract_league"`
	Index          uint64 `json:"index"`
	League         string `json:"league,omitempty"`
	Account        string `json:"account"`
	Amount         string `json:"amount"`
	Tx             string `json:"tx"`
	Status         string `json:"status"`
	Reason         string `json:"reason,omitempty"`
}

// reconcile records one on-chain claim on its stored leaf. It writes only a
// leaf with no claim recorded whose account and amount match the event.
func (r reconciler) reconcile(ctx context.Context, ev claimEvent) (outcome, error) {
	out := outcome{ContractLeague: ev.ContractLeagueID, Index: ev.Index, Account: ev.Account, Amount: ev.Amount, Tx: ev.TxHash}
	skip := func(reason string) (outcome, error) {
		out.Status, out.Reason = "skipped", reason
		return out, nil
	}
	league, err := r.leagues.GetByContractID(ctx, ev.ContractLeagueID, nil)
	switch {
	case errors.Is(err, store.ErrAmbiguousContractID):
		return skip("more than one league row holds this contract id")
	case err != nil && r.notFound(err):
		return skip("no league row holds this contract id")
	case err != nil:
		return out, fmt.Errorf("contract league %d: %w", ev.ContractLeagueID, err)
	}
	out.League = league.ID.String()
	leaves, err := r.rows.Leaves(ctx, league.ID)
	if err != nil {
		return out, fmt.Errorf("league %s leaves: %w", league.ID, err)
	}
	var leaf *models.SettlementLeaf
	for i := range leaves {
		if leaves[i].LeafIndex == ev.Index {
			leaf = &leaves[i]
		}
	}
	switch {
	case leaf == nil:
		return skip("no stored leaf at this index")
	case leaf.ClaimTx != nil:
		out.Status = "recorded"
		return out, nil
	case !strings.EqualFold(leaf.Account, ev.Account) || leaf.Amount != ev.Amount:
		return skip(fmt.Sprintf("the stored leaf pays %s %s", leaf.Account, leaf.Amount))
	case !r.apply:
		out.Status = "missing"
		return out, nil
	}
	matched, err := r.rows.MarkClaimed(ctx, league.ID, ev.Index, ev.TxHash, r.now().UTC())
	if err != nil {
		return out, fmt.Errorf("league %s leaf %d: %w", league.ID, ev.Index, err)
	}
	if !matched {
		return skip("the leaf disappeared before the write")
	}
	out.Status = "repaired"
	return out, nil
}
