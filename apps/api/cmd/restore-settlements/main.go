// Command restore-settlements rebuilds settlement_lists and settlement_leaves
// from the off-site settlement files. It previews by default and writes only
// with --apply. Each file must agree with the root its league published on
// chain, and no list the database already holds is replaced.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math/big"
	"os"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlementboot"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

func main() {
	apply := flag.Bool("apply", false, "write the restored lists; default is read-only")
	prefix := flag.String("prefix", prizefile.Prefix, "restore only the keys under this prefix")
	flag.Parse()
	if err := run(context.Background(), *apply, *prefix); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, apply bool, prefix string) error {
	cfg := config.LoadAPI()
	files := prizefile.Open(cfg.Settlement.PrizeFiles)
	if files == nil {
		return errors.New("settlement.prize_files names no store")
	}
	st, err := gormstore.NewStore(cfg.Database.DSN())
	if err != nil {
		return err
	}
	roots, err := newLiveRoots(cfg)
	if err != nil {
		return err
	}
	keys, err := files.List(ctx, prefix)
	if err != nil {
		return err
	}
	r := restorer{files: files, leagues: st.League(), rows: st.Settlement(), chain: roots, apply: apply, now: time.Now}
	encoder := json.NewEncoder(os.Stdout)
	counts := map[string]int{}
	for _, key := range keys {
		result := r.restore(ctx, key)
		counts[result.Status]++
		if err := encoder.Encode(result); err != nil {
			return err
		}
	}
	return encoder.Encode(map[string]any{"apply": apply, "files": len(keys), "statuses": counts})
}

// liveRoots reads settlement state and its publication event from the Gateway
// and the Solana program. The event is the on-chain commitment to kind and
// listHash, which neither account stores.
type liveRoots struct {
	gateway *gateway.Client
	// baseFrom is the first Base block that can hold a Merkle league.
	baseFrom uint64
	rpc      *solanatx.RPC
	solana   map[string]solanaprogram.Deployment
}

func newLiveRoots(cfg *config.API) (liveRoots, error) {
	roots := liveRoots{solana: map[string]solanaprogram.Deployment{}, baseFrom: cfg.Settlement.BaseHistoryFromBlock}
	var err error
	if cfg.Gateway.RPCURL != "" {
		if roots.gateway, err = gateway.NewClient(cfg.Gateway.RPCURL, cfg.Gateway.ContractAddress); err != nil {
			return roots, err
		}
	}
	if len(cfg.Settlement.Solana) > 0 {
		if roots.rpc, err = solanatx.NewRPC(cfg.Settlement.SolanaRPCURL, nil); err != nil {
			return roots, err
		}
		for _, entry := range cfg.Settlement.Solana {
			deployment, err := settlementboot.SolanaDeployment(entry)
			if err != nil {
				return roots, err
			}
			roots.solana[string(deployment.ID)] = deployment
		}
	}
	return roots, nil
}

func (l liveRoots) Publication(ctx context.Context, league models.League) (chainPublication, error) {
	if deployment, ok := l.solana[league.DeploymentID]; ok {
		if len(league.NativeLeagueReference) != 32 {
			return chainPublication{}, errors.New("the Solana league has no account address")
		}
		address := solanatx.PublicKey(league.NativeLeagueReference)
		accounts, _, err := l.rpc.Accounts(ctx, []solanatx.PublicKey{address}, solanatx.Finalized)
		if err != nil {
			return chainPublication{}, err
		}
		if len(accounts) != 1 || accounts[0] == nil || accounts[0].Owner != deployment.Program {
			return chainPublication{}, errors.New("the League account is missing")
		}
		account, err := solanaprogram.DecodeLeague(accounts[0].Data)
		if err != nil || !account.Settled {
			return chainPublication{Settled: account.Settled}, err
		}
		publication, err := l.solanaPublication(ctx, deployment, address)
		if err != nil {
			return chainPublication{}, err
		}
		if publication.Root != account.Root || publication.Total != fmt.Sprint(account.Total) {
			return chainPublication{}, errors.New("the Solana League account disagrees with its publication event")
		}
		return publication, nil
	}
	if l.gateway == nil || league.ContractLeagueID == nil {
		return chainPublication{}, errors.New("no chain reader serves this league")
	}
	id := new(big.Int).SetUint64(*league.ContractLeagueID)
	merkle, err := l.gateway.Gateway.MerkleLeague(&bind.CallOpts{Context: ctx}, id)
	if err != nil || !merkle.Settled {
		return chainPublication{Settled: merkle.Settled}, err
	}
	logs, err := settlementPublishedLogs(ctx, l.gateway.EthClient, l.gateway.Address, l.baseFrom, id)
	if err != nil {
		return chainPublication{}, err
	}
	var found *gateway.GatewaySettlementPublished
	for _, lg := range logs {
		if found, err = l.gateway.Gateway.ParseSettlementPublished(lg); err != nil {
			return chainPublication{}, err
		}
	}
	if found == nil {
		return chainPublication{}, errors.New("the Base settlement has no publication event")
	}
	if found.Root != merkle.Root || found.Total.Cmp(merkle.Total) != 0 {
		return chainPublication{}, errors.New("the Base Merkle state disagrees with its publication event")
	}
	kind := models.SettlementKindPrize
	if found.Refund {
		kind = models.SettlementKindRefund
	}
	return chainPublication{Root: found.Root, Kind: kind, Total: found.Total.String(), ListHash: found.ListHash, Settled: true}, nil
}

// settlementPublishedLogs reads a league's SettlementPublished logs from the
// first Merkle block on, in the pages the scheduler's refund read uses.
func settlementPublishedLogs(ctx context.Context, reader gateway.LogReader, address common.Address, from uint64, id *big.Int) ([]types.Log, error) {
	parsed, err := gateway.GatewayMetaData.GetAbi()
	if err != nil {
		return nil, err
	}
	event, ok := parsed.Events["SettlementPublished"]
	if !ok {
		return nil, errors.New("the Gateway ABI has no SettlementPublished event")
	}
	return gateway.PagedLogs(ctx, reader, from, ethereum.FilterQuery{
		Addresses: []common.Address{address},
		Topics:    [][]common.Hash{{event.ID}, {common.BigToHash(id)}},
	})
}

func (l liveRoots) solanaPublication(ctx context.Context, deployment solanaprogram.Deployment, league solanatx.PublicKey) (chainPublication, error) {
	var before *solanatx.Signature
	for {
		signatures, err := solanaprogram.Signatures(ctx, l.rpc, league, before, 1000, 0)
		if err != nil {
			return chainPublication{}, err
		}
		for _, info := range signatures {
			if info.Failed {
				continue
			}
			events, err := deployment.Events(ctx, l.rpc, info.Signature)
			if err != nil {
				return chainPublication{}, err
			}
			for _, event := range events {
				if event.Name != "SettlementPublished" || event.League != league {
					continue
				}
				kind := models.SettlementKindPrize
				if event.Refund {
					kind = models.SettlementKindRefund
				}
				return chainPublication{Root: event.Root, Kind: kind, Total: fmt.Sprint(event.Total), ListHash: event.ListHash, Settled: true}, nil
			}
		}
		if len(signatures) < 1000 {
			return chainPublication{}, errors.New("the Solana settlement has no publication event")
		}
		next := signatures[len(signatures)-1].Signature
		before = &next
	}
}
