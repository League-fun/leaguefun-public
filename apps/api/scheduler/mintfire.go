package main

import (
	"context"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
)

// mintFireByHand mints the wave an outage swallowed.
//
// The catch-up rule mints the most recent missed fire only, and skips it when
// its enrollment window has already closed. The owner's answer to that gap is
// that an operator mints the wave by hand (docs/DECISIONS.md, 2026-09-10), and
// this is the tool.
//
// It reuses the tick's own claim, voucher and nonce path, so it cannot drift
// from the engine and it leaves the same auditable scheduled_job_fires row.
//
// It lives on the scheduler binary rather than in cmd/ because the mint path is
// package main: a separate command would have to duplicate the signer wiring,
// and duplicating a money path to avoid a refactor is how two of them end up
// disagreeing.
func mintFireByHand(
	ctx context.Context,
	s store.Store,
	cgClient *coingecko.Client,
	gwClient *gateway.Client,
	auth *bind.TransactOpts,
	vs *gateway.VoucherService,
	displayName string,
	fireAt time.Time,
	now time.Time,
) error {
	jobs, err := s.ScheduledJob().List(ctx)
	if err != nil {
		return fmt.Errorf("list jobs: %w", err)
	}
	var job *models.ScheduledJob
	for i := range jobs {
		if jobs[i].DisplayName == displayName {
			job = &jobs[i]
			break
		}
	}
	if job == nil {
		return fmt.Errorf("no scheduled job named %q", displayName)
	}

	window, err := schedule.ManualFire(*job, fireAt, now)
	if err != nil {
		return err
	}

	// One atomic claim: it converts the `skipped` row catch-up wrote, and
	// refuses a minted one or a claim still on the wire. That refusal is what
	// stops a manual mint becoming the next issue #217.
	// The pool BEFORE the claim, and the job's own size.
	//
	// Before, because ClaimForManualMint writes `claimed` and a coin read that
	// fails after it leaves a row nothing can settle — this tool is the recovery
	// path, so stranding the fire here would leave an operator with no way back
	// at all. Its own size, because the tick honours coin_pool_size and a
	// recovery that draws from a different pool is not the league that was
	// scheduled.
	poolSize := CoinsCount
	if job.CoinPoolSize > 0 {
		poolSize = job.CoinPoolSize
	}
	coins, err := cgClient.GetTopCoinIDsCached(poolSize)
	if err != nil {
		return fmt.Errorf("coin pool of %d: %w", poolSize, err)
	}

	index, err := s.ScheduledJob().ClaimForManualMint(ctx, job.ID, fireAt)
	if err != nil {
		return fmt.Errorf("claim %s at %s: %w", displayName, fireAt.Format(time.RFC3339), err)
	}
	return mintScheduled(ctx, s, baseMinter(s, vs, auth, gwClient), solanaChains, []plannedMint{{
		job:    *job,
		fire:   window,
		index:  index,
		waveID: schedule.WaveID(*job, fireAt),
		coins:  coins,
	}})
}
