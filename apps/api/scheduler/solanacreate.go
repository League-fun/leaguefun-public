package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// solanaCreateVoucherLifetime bounds how long a scheduled create can land.
const solanaCreateVoucherLifetime = 2 * time.Minute

// tokenAmountOffset is where an SPL token account stores its amount.
const tokenAmountOffset = 64

// creates reports whether this chain creates scheduled leagues: that needs the
// voucher signer and the settlement authority, which is the creator and payer.
func (c *solanaChain) creates() bool { return c != nil && c.signer != nil && c.authority != nil }

// mintScheduled sends each planned mint to its deployment: the Base minter, or
// the Solana chain that creates leagues there.
func mintScheduled(ctx context.Context, s store.Store, base func(context.Context, []plannedMint) error, chains map[string]*solanaChain, mints []plannedMint) error {
	var baseMints []plannedMint
	solana := map[string][]plannedMint{}
	var errs []error
	for _, m := range mints {
		id := m.job.DeploymentID
		switch {
		case baseDeploymentID != nil && id == *baseDeploymentID:
			baseMints = append(baseMints, m)
		case chains[id].creates():
			solana[id] = append(solana[id], m)
		default:
			err := fmt.Errorf("this scheduler creates no leagues on deployment %s", id)
			recordTierOutcome(ctx, s, m, tierFailed, err, "", nil)
			errs = append(errs, fmt.Errorf("%s: %w", m.name(), err))
		}
	}
	if len(baseMints) > 0 {
		if err := base(ctx, baseMints); err != nil {
			errs = append(errs, err)
		}
	}
	ids := make([]string, 0, len(solana))
	for id := range solana {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if err := chains[id].createTiers(ctx, s, solana[id]); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (c *solanaChain) createTiers(ctx context.Context, s store.Store, mints []plannedMint) error {
	remaining := c.treasuryBudget(ctx, s, mints)
	var failed []string
	var firstErr error
	for _, m := range mints {
		outcome, err := c.createTier(ctx, s, m, remaining)
		if outcome == tierFailed {
			logErrorf("ERROR: %s failed on Solana: %v\n", m.name(), err)
			failed = append(failed, m.name())
			if firstErr == nil {
				firstErr = err
			}
		}
	}
	if firstErr != nil {
		return fmt.Errorf("%d of %d Solana scheduled league(s) failed (%s); they are retried while enrollment is open; first error: %w",
			len(failed), len(mints), strings.Join(failed, ", "), firstErr)
	}
	return nil
}

// treasuryBudget is the treasury vault balance less the seeds of scheduled
// creates that may still land. A read failure creates the batch unseeded.
func (c *solanaChain) treasuryBudget(ctx context.Context, s store.Store, mints []plannedMint) *big.Int {
	sponsored := false
	for _, m := range mints {
		sponsored = sponsored || m.sponsorCents() > 0
	}
	if !sponsored {
		return big.NewInt(0)
	}
	accounts, _, err := c.rpc.Accounts(ctx, []solanatx.PublicKey{c.deployment.TreasuryVault}, solanatx.Finalized)
	if err == nil && (len(accounts) != 1 || accounts[0] == nil || len(accounts[0].Data) < tokenAmountOffset+8) {
		err = errors.New("the treasury vault is not a token account")
	}
	var rows []models.PendingLeague
	if err == nil {
		rows, err = s.PendingLeague().List(ctx)
	}
	if err != nil {
		logErrorf("WARN: sponsored Solana leagues: treasury budget read failed (%v) — creating this batch UNSEEDED\n", err)
		return big.NewInt(0)
	}
	budget := new(big.Int).SetUint64(binary.LittleEndian.Uint64(accounts[0].Data[tokenAmountOffset:]))
	for _, row := range rows {
		if row.DeploymentID != nil && *row.DeploymentID == string(c.deployment.ID) && row.ScheduleJobID != nil {
			budget.Sub(budget, sponsorSeedAtomic(row.SponsorAmountUSDT, solanaPaymentDecimals))
		}
	}
	if budget.Sign() < 0 {
		return big.NewInt(0)
	}
	return budget
}

func (c *solanaChain) createTier(ctx context.Context, s store.Store, m plannedMint, remaining *big.Int) (outcome tierOutcome, err error) {
	logf("Creating %s on Solana deployment %s\n", m.name(), c.deployment.ID)
	var (
		pendingID  *uuid.UUID
		skipReason string
	)
	defer func() {
		if outcome == tierFailed && pendingID != nil {
			if delErr := s.PendingLeague().Delete(ctx, *pendingID); delErr != nil {
				logf("WARN: %s rollback: delete pending league %s failed: %v\n", m.name(), *pendingID, delErr)
			}
		}
	}()
	defer func() { recordTierOutcome(ctx, s, m, outcome, err, skipReason, pendingID) }()

	if skipReason, err = mintPrecheck(ctx, s, m); err != nil {
		return tierFailed, err
	}
	if skipReason != "" {
		return tierSkipped, nil
	}
	seed, sponsorCents := reserveSeed(m, remaining, solanaPaymentDecimals, "fund the Solana treasury vault")
	defer func() {
		if outcome != tierSent {
			remaining.Add(remaining, seed)
		}
	}()

	row := pendingLeagueFor(m, sponsorCents)
	row.ID = uuid.New()
	league := c.deployment.League([16]byte(row.ID))
	deployment := string(c.deployment.ID)
	merkle := merkleSettlementMode
	row.DeploymentID, row.NativeLeagueReference, row.SettlementMode = &deployment, league[:], &merkle
	pending, err := s.PendingLeague().Create(ctx, row)
	if err != nil {
		return tierFailed, fmt.Errorf("failed to create pending league %s: %w", m.name(), err)
	}
	pendingID = &pending.ID

	voucher, err := c.signer.Create(solanavoucher.CreateRequest{
		Creator: c.authorityKey(), UUID: [16]byte(pending.ID),
		EntryFee: sponsorSeedAtomic(pending.EntryFee, solanaPaymentDecimals).Uint64(), TreasurySeed: seed.Uint64(),
		SettlementEligibleAt: pending.EnrollmentEnd, ExpiresAt: c.clock().Add(solanaCreateVoucherLifetime),
	})
	if err != nil {
		return tierFailed, fmt.Errorf("failed to sign the create of %s: %w", m.name(), err)
	}
	signature, err := c.rpc.SendAndConfirm(ctx, c.authority, voucher.Verification, voucher.Instruction)
	switch {
	case err == nil:
		logf("%s created on Solana (tx %s)\n", m.name(), signature)
		return tierSent, nil
	case errors.Is(err, solanatx.ErrFailed):
		return tierFailed, fmt.Errorf("create of %s did not land: %w", m.name(), err)
	default:
		// The outcome is unknown; expirePending releases the row if the League
		// account never appears.
		logErrorf("WARN: %s: create outcome unknown until the event reader or expiry decides: %v\n", m.name(), err)
		return tierSent, nil
	}
}
