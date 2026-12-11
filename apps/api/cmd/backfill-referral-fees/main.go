// Command backfill-referral-fees repairs gross fees without changing referral balances.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	from := flag.Uint64("from-block", 0, "First block to scan (required; use the current Gateway deployment block)")
	apply := flag.Bool("apply", false, "Write missing gross fees; default is read-only")
	flag.Parse()
	if *from == 0 {
		return fmt.Errorf("--from-block is required")
	}
	cfg := config.LoadAPI()
	client, err := gateway.NewClient(cfg.Gateway.RPCURL, cfg.Gateway.ContractAddress)
	if err != nil {
		return err
	}
	defer client.Close()
	st, err := gormstore.NewStore(cfg.Database.DSN())
	if err != nil {
		return err
	}
	ctx := context.Background()
	head, err := client.GetBlockNumber(ctx)
	if err != nil {
		return err
	}
	if head < cfg.Gateway.ConfirmationBlocks {
		return fmt.Errorf("chain has no confirmed blocks")
	}
	end := head - cfg.Gateway.ConfirmationBlocks
	if *from > end {
		return fmt.Errorf("--from-block is beyond the confirmed chain head")
	}
	count := 0
	for start := *from; start <= end; {
		stop := min(start+4999, end)
		events, err := client.Gateway.FilterReferralAccrued(&bind.FilterOpts{Start: start, End: &stop, Context: ctx}, nil, nil, nil)
		if err != nil {
			return err
		}
		for events.Next() {
			if err := recoverFee(ctx, st, client, events.Event, *apply); err != nil {
				events.Close()
				return err
			}
			count++
		}
		err = events.Error()
		events.Close()
		if err != nil {
			return err
		}
		fmt.Printf("verified through block %d; %d referral events; apply=%t\n", stop, count, *apply)
		if stop == end {
			break
		}
		start = stop + 1
	}
	return nil
}

func recoverFee(ctx context.Context, st store.Store, client *gateway.Client, ev *gateway.GatewayReferralAccrued, apply bool) error {
	if !ev.LeagueId.IsUint64() {
		return fmt.Errorf("contract league id exceeds uint64")
	}
	league, err := st.League().GetByContractID(ctx, ev.LeagueId.Uint64(), nil)
	if err != nil {
		return fmt.Errorf("resolve league at block %d: %w", ev.Raw.BlockNumber, err)
	}
	participants, err := st.LeagueParticipant().ListByLeague(ctx, league.ID)
	if err != nil {
		return err
	}
	var refereeID models.UserID
	for _, p := range participants {
		if wallet.Normalize(p.WalletAddress) == wallet.Normalize(ev.Referee.Hex()) {
			refereeID = p.UserID
			break
		}
	}
	if refereeID == "" {
		return fmt.Errorf("resolve referee at block %d: no confirmed participation", ev.Raw.BlockNumber)
	}
	fee, err := client.ReferralGrossFee(ctx, ev)
	if err != nil {
		return err
	}
	if !fee.IsInt64() {
		return fmt.Errorf("gross fee exceeds int64")
	}
	if apply {
		if err := st.Referral().SetGrossFee(ctx, league.ID, refereeID, fee.Int64()); err != nil {
			return err
		}
	}
	return nil
}
