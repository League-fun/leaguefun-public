// Command reconcile-settlement-claims records the Base SettlementClaimed
// events that never reached settlement_leaves. It previews by default and
// writes only with --apply. The chain is the only input: each event fills
// claim_tx on the leaf it paid, and a leaf that already names a claim is left
// as it is.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
)

func main() {
	apply := flag.Bool("apply", false, "write the missing claims; default is read-only")
	flag.Parse()
	if err := run(context.Background(), *apply); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, apply bool) error {
	cfg := config.LoadAPI()
	if cfg.Gateway.RPCURL == "" {
		return errors.New("gateway.rpc_url is empty")
	}
	if cfg.Settlement.BaseHistoryFromBlock == 0 {
		return errors.New("settlement.base_history_from_block is 0")
	}
	st, err := gormstore.NewStore(cfg.Database.DSN())
	if err != nil {
		return err
	}
	gw, err := gateway.NewClient(cfg.Gateway.RPCURL, cfg.Gateway.ContractAddress)
	if err != nil {
		return err
	}
	head, err := gw.EthClient.BlockNumber(ctx)
	if err != nil {
		return err
	}
	events, err := settlementClaims(ctx, gw, cfg.Settlement.BaseHistoryFromBlock)
	if err != nil {
		return err
	}

	r := reconciler{leagues: st.League(), rows: st.Settlement(), notFound: st.IsErrNotFound, apply: apply, now: time.Now}
	encoder := json.NewEncoder(os.Stdout)
	counts := map[string]int{}
	for _, ev := range events {
		// The scheduler commits an event only at confirmation depth; so does this.
		if ev.Block+cfg.Gateway.ConfirmationBlocks > head {
			continue
		}
		result, err := r.reconcile(ctx, ev)
		if err != nil {
			return err
		}
		counts[result.Status]++
		if err := encoder.Encode(result); err != nil {
			return err
		}
	}
	return encoder.Encode(map[string]any{"apply": apply, "events": len(events), "statuses": counts})
}

// settlementClaims reads every SettlementClaimed log of the Gateway from the
// first Merkle block on.
func settlementClaims(ctx context.Context, gw *gateway.Client, from uint64) ([]claimEvent, error) {
	parsed, err := gateway.GatewayMetaData.GetAbi()
	if err != nil {
		return nil, err
	}
	event, ok := parsed.Events["SettlementClaimed"]
	if !ok {
		return nil, errors.New("the Gateway ABI has no SettlementClaimed event")
	}
	logs, err := gateway.PagedLogs(ctx, gw.EthClient, from, ethereum.FilterQuery{
		Addresses: []common.Address{gw.Address},
		Topics:    [][]common.Hash{{event.ID}},
	})
	if err != nil {
		return nil, err
	}
	events := make([]claimEvent, 0, len(logs))
	for _, lg := range logs {
		ev, err := gw.Gateway.ParseSettlementClaimed(lg)
		if err != nil {
			return nil, err
		}
		if !ev.LeagueId.IsUint64() || !ev.Index.IsUint64() {
			return nil, fmt.Errorf("SettlementClaimed in tx %s does not fit a leaf", lg.TxHash.Hex())
		}
		events = append(events, claimEvent{
			ContractLeagueID: ev.LeagueId.Uint64(),
			Index:            ev.Index.Uint64(),
			Account:          strings.ToLower(ev.Account.Hex()),
			Amount:           ev.Amount.String(),
			TxHash:           lg.TxHash.Hex(),
			Block:            lg.BlockNumber,
		})
	}
	return events, nil
}
