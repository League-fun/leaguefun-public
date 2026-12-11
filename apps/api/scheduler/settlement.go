package main

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlementboot"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"gorm.io/gorm"
)

// baseDeploymentID is this box's Base deployment, registered at boot. Every league
// the scheduler confirms records it.
var baseDeploymentID *string

// prizeFiles is the off-site store every list is copied to; nil leaves
// publishing off on both chains, so no list is published without a copy to go to.
var prizeFiles prizefile.Store

// merkleSettlementMode is IGateway.SettlementMode.Merkle.
const merkleSettlementMode = uint8(1)

const rentVaultInterval = 10 * time.Minute

// registerDeployments writes this box's deployments before anything confirms a
// league, and stops the boot on an identity conflict.
func registerDeployments(ctx context.Context, s store.Store, cfg *config.Scheduler) {
	registrar, ok := s.(settlementboot.Registrar)
	if !ok {
		panic("deployment registration requires the gorm store")
	}
	id, active, err := settlementboot.RegisterConfigured(ctx, registrar, cfg.ChainID, cfg.Gateway.ContractAddress, cfg.Settlement)
	if err != nil {
		panic(fmt.Errorf("register chain deployments: %w", err))
	}
	value := string(id)
	logf("Base deployment registered: %s\n", value)
	database, ok := s.(interface{ Gorm() *gorm.DB })
	if !ok {
		panic("referral scoping requires the gorm store")
	}
	// Scoping runs before the Base deployment is published, so no scoped Base
	// credit can precede it.
	scoped, err := gormstore.ScopeLegacyReferrals(ctx, database.Gorm(), value)
	if err != nil {
		panic(fmt.Errorf("scope legacy referrals to %s: %w", value, err))
	}
	if scoped {
		logf("Legacy referral balances assigned to Base deployment %s\n", value)
	}
	baseDeploymentID = &value
	prizeFiles = prizeFileStore(cfg.Settlement.PrizeFiles)
	solanaChains = buildSolanaChains(s, database.Gorm(), cfg.Settlement, active)
}

func prizeFileStore(files config.PrizeFiles) prizefile.Store {
	store := prizefile.Open(files)
	if store == nil {
		logErrorf("Merkle publishing is DISABLED: settlement.prize_files names no store\n")
	}
	return store
}

// configureBaseMerkle turns Base Merkle publishing on when the Gateway has the
// Merkle surface. A Gateway older than the 2026-10-22 upgrade has no
// merkleLiability(), so the legacy distribution reads no Merkle state there.
func configureBaseMerkle(ctx context.Context, cfg *config.Scheduler, gwClient *gateway.Client, auth *bind.TransactOpts) {
	if _, err := gwClient.Gateway.MerkleLiability(&bind.CallOpts{Context: ctx}); err != nil {
		logf("Base Merkle settlement is off, so new Base leagues are legacy: the Gateway has no merkleLiability(): %v\n", err)
		return
	}
	baseMerkle = &baseMerkleConfig{
		chain: "eip155:" + cfg.ChainID.String(), fromBlock: cfg.Settlement.BaseHistoryFromBlock,
		publishing: prizeFiles != nil && auth != nil,
	}
	switch {
	case auth == nil:
		logln("Base Merkle publishing is off, so new Base leagues are blocked: no signer is configured")
	case prizeFiles == nil:
		logln("Base Merkle publishing is off, so new Base leagues are blocked: settlement.prize_files names no store")
	default:
		logf("Base Merkle publishing is on for %s\n", baseMerkle.chain)
	}
}

// settlesByMerkle reports whether a league pays through a published list:
// every Solana league, and a Base league created in Merkle mode.
func settlesByMerkle(league models.League) bool {
	return solanaChains[league.DeploymentID] != nil || isMerkleLeague(league)
}

// publishSettlement publishes a finished or cancelled league's list on its chain.
func publishSettlement(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts, league models.League) error {
	if chain := solanaChains[league.DeploymentID]; chain != nil {
		return chain.publish(ctx, s, league)
	}
	return publishMerkleSettlement(ctx, s, gwClient, auth, league)
}

// startSettlementLoops starts the Base refund loop and, per Solana deployment,
// its event reader, rent vault check, and settlement loop, each in its own goroutine. The
// returned wait group tracks them for shutdown.
func startSettlementLoops(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts) *sync.WaitGroup {
	var loops sync.WaitGroup
	// Each run checks in to the Sentry monitor of its job and, on success,
	// writes the loop's heartbeat row, as tracked() does for the tickers.
	start := func(loop settlementboot.Loop, job string, work func(context.Context) error) {
		loops.Add(1)
		go func() {
			defer loops.Done()
			defer errtrack.RecoverRepanic()
			loop.Run(ctx, func(ctx context.Context) error {
				if err := errtrack.MonitorRunErr(monitorSlug(job), func() error { return work(ctx) }); err != nil {
					return err
				}
				if err := s.SchedulerHeartbeat().Upsert(ctx, loop.Name, nil); err != nil {
					slog.Error("heartbeat upsert failed", "loop", loop.Name, "err", err)
				}
				return nil
			})
		}()
	}
	if baseMerkle != nil && baseMerkle.publishing {
		start(settlementboot.Loop{Name: "base-merkle-refunds", Interval: cadence.RefundLoop, MaxBackoff: cadence.MaxBackoff}, "settlement_refunds",
			func(ctx context.Context) error {
				return publishCancelledLeagues(ctx, s, gwClient, auth, *baseDeploymentID)
			})
	}
	if prizeFiles != nil {
		start(settlementboot.Loop{Name: "settlement-offsite", Interval: cadence.Offsite, MaxBackoff: cadence.MaxBackoff}, "settlement_offsite",
			func(ctx context.Context) error { return copyListsOffsite(ctx, s, prizeFiles) })
	}
	for _, chain := range solanaChains {
		chain.repairSeedCredits(ctx)
		start(settlementboot.Loop{Name: "solana-events-" + chain.key, Interval: cadence.SolanaLoop, MaxBackoff: cadence.MaxBackoff}, "solana_events", chain.readEvents)
		start(settlementboot.Loop{Name: "solana-rent-vault-" + chain.key, Interval: rentVaultInterval, MaxBackoff: cadence.MaxBackoff}, "solana_rent_vault", chain.checkRentVault)
		if chain.authority != nil {
			start(settlementboot.Loop{Name: "solana-settlement-" + chain.key, Interval: cadence.SolanaLoop, MaxBackoff: cadence.MaxBackoff}, "solana_settlement", chain.settle)
		}
		logf("Solana deployment %s started (settlement %t, prize store %t)\n", chain.key, chain.authority != nil, prizeFiles != nil)
	}
	return &loops
}

// publishCancelledLeagues publishes the refund list of each cancelled Merkle
// league of one deployment that has none yet.
func publishCancelledLeagues(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts, deployment string) error {
	leagues, err := s.Settlement().CancelledUnpublished(ctx, deployment)
	if err != nil {
		return err
	}
	for _, league := range leagues {
		if err := publishSettlement(ctx, s, gwClient, auth, league); err != nil {
			logErrorf("ERROR: refund list of league %s: %v (will retry next pass)\n", league.ID, err)
		}
	}
	return nil
}
