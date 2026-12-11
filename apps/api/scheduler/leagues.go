package main

/* The mint path: how a planned league reaches the chain.
 *
 * The schedule engine decides WHICH leagues to open and when; everything here
 * takes that decision and executes it. One EIP-712 voucher nonce sequence per
 * batch, read once from the chain and driven locally, because the Gateway's
 * nonce is per signer address and two batches in flight invalidate each other.
 */

import (
	"context"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
)

// tierOutcome classifies how one league in a wave finished, in terms of the one
// thing the rest of the wave depends on: whether the signer's EIP-712 voucher
// nonce was consumed on-chain.
type tierOutcome int

const (
	// tierSkipped: the league already exists (confirmed or pending). No tx was
	// sent, so the nonce is untouched.
	tierSkipped tierOutcome = iota
	// tierMined: the createLeague tx mined, so the contract incremented
	// _nonces[signer] and the local counter must follow.
	tierMined
	// tierFailed: the league was not created and provably did not consume the
	// nonce — a store or voucher error before broadcast, a pre-broadcast
	// rejection, or an on-chain revert, which rolls the nonce increment back with
	// everything else. The wave continues with the same local nonce.
	tierFailed
	// tierIndeterminate: WaitMined failed, so whether the tx mines and consumes
	// the nonce is unknown. Every remaining league would be a guess, so the wave
	// stops here.
	tierIndeterminate
	// tierSent: a Solana create is journaled and sent. Promotion settles its fire
	// minted, or the create reconcile fails it.
	tierSent
)

// nonceSyncTimeout and nonceSyncPollInterval bound waitForNonceSync. Package
// vars rather than consts so tests can shrink them.
var (
	nonceSyncTimeout      = 20 * time.Second
	nonceSyncPollInterval = 500 * time.Millisecond
)

// waitForNonceSync polls the contract's voucher nonce for `from` until the node
// reports at least `want` — the value the next league's voucher is signed with.
//
// The local counter fixes the signature, but CreateLeague still simulates the
// call through eth_estimateGas before broadcasting. On a load-balanced provider
// that simulation can land on a replica that has not seen the previous league's
// transaction, and Gateway._verifyVoucher checks the nonce before it recovers
// the signature, so the estimate reverts with InvalidNonce(). go-ethereum's
// estimateGas path drops the revert data and surfaces a bare "execution
// reverted", so the cause is invisible without this wait.
//
// Expiry is not fatal: the caller logs the error and attempts the league anyway.
// The local nonce is authoritative and a lagging replica is transient.
func waitForNonceSync(chain leagueChain, from common.Address, want *big.Int) error {
	deadline := time.Now().Add(nonceSyncTimeout)
	for {
		var last error
		if onChain, err := chain.GetNonce(from); err != nil {
			last = fmt.Errorf("nonce read failed: %w", err)
		} else if onChain.Cmp(want) >= 0 {
			return nil
		} else {
			last = fmt.Errorf("node still reports voucher nonce %s, want %s", onChain, want)
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("node's voucher nonce did not catch up within %s (%w)", nonceSyncTimeout, last)
		}
		time.Sleep(nonceSyncPollInterval)
	}
}

// scheduleTiers creates one scheduled league per configured definition, in
// order, driving the EIP-712 voucher nonce from one local counter.
//
// The contract verifies voucher.nonce == _nonces[caller] exactly and increments
// it by one per successful createLeague. Re-reading GetNonce each iteration is
// subject to read-after-write lag — an eth_call against `latest` can return a
// stale value even after WaitMined confirmed the previous tx — which reverts a
// later league with InvalidNonce(). So the nonce is read once here and the local
// counter advances only after a tier reports tierMined, matching the contract, so
// a skipped or failed tier never desyncs the sequence.
//
// Two rules protect the rest of the wave:
//
//   - a correct local counter is not enough, because CreateLeague simulates
//     against the node before broadcasting; waitForNonceSync makes the node agree
//     first;
//   - only tierIndeterminate stops the wave. A tierFailed league is logged, the
//     wave carries on with the same nonce, and the aggregate is reported at the
//     end. planWave re-enters the wave on later ticks while enrollment is open.
func scheduleTiers(ctx context.Context, s store.Store, vs *gateway.VoucherService, auth *bind.TransactOpts, chain leagueChain, mints []plannedMint) error {
	// Every fire in this batch is already `claimed` — planOneJob claims before it
	// hands the batch over. `claimed` is the one status nothing settles later:
	// retryFailedFires steps past it and ClaimForManualMint refuses it as
	// on-the-wire. So an RPC blip on this read, which happens before any tier is
	// attempted, would strand the whole batch until somebody wrote an UPDATE.
	//
	// Nothing was signed, so settling them `failed` is honest and the next tick
	// retries each one with a fresh number.
	nonce, err := chain.GetNonce(auth.From)
	if err != nil {
		releaseUnattempted(ctx, s, mints, "the signer nonce read")
		return fmt.Errorf("failed to read signer nonce before scheduling batch: %w", err)
	}

	// Sponsored-league seed budget: `remaining` is the allocable pool, read once
	// from chain and tallied down by createOneTier as each sponsored league
	// consumes it. It is stateless across ticks; the next tick re-reads it. The
	// read is skipped unless a league carries a sponsor amount. A read failure
	// degrades the wave to unseeded rather than blocking league creation on a
	// treasury or RPC failure.
	anySponsored := false
	for _, m := range mints {
		if m.sponsorCents() > 0 {
			anySponsored = true
			break
		}
	}
	remaining := big.NewInt(0)
	if anySponsored {
		if allocable, aerr := chain.AllocablePrizepool(); aerr != nil {
			logErrorf("WARN: sponsored leagues: AllocablePrizepool read failed (%v) — creating this wave UNSEEDED; top up the Gateway and check the RPC\n", aerr)
		} else {
			remaining = allocable
		}
	}

	var failed []string
	var firstErr error
	for i, m := range mints {
		name := m.name()
		outcome, err := createOneTier(ctx, s, vs, auth, chain, nonce, m, remaining)

		// InvalidNonce says the counter this batch is driving is wrong, and
		// createOneTier already rolled this tier's rows back, so one re-read and
		// one retry are safe. Bounded at one: a second failure is contention
		// that the next tick's retryFailedFires answers, not something to spin on.
		if outcome == tierFailed && gateway.IsInvalidNonce(err) &&
			resyncVoucherNonce(chain, auth.From, nonce) {
			logErrorf("WARN: %s: the signer's voucher nonce had moved to %s — retrying once\n", name, nonce)
			outcome, err = createOneTier(ctx, s, vs, auth, chain, nonce, m, remaining)
		}

		switch outcome {
		case tierMined:
			// The contract advanced _nonces[auth.From]; mirror it locally before
			// the next tier signs, then make the node agree before that tier's
			// broadcast simulates against it.
			nonce.Add(nonce, big.NewInt(1))
			if i+1 < len(mints) {
				if serr := waitForNonceSync(chain, auth.From, nonce); serr != nil {
					logErrorf("WARN: after %s: %v — attempting the next league anyway\n", name, serr)
				}
			}
		case tierFailed:
			// This league provably did not consume the voucher nonce, so the rest
			// of the wave is still signable. The wave is retried while enrollment
			// stays open.
			logErrorf("ERROR: %s failed: %v — voucher nonce not consumed, continuing with the rest of the wave\n", name, err)
			failed = append(failed, name)
			if firstErr == nil {
				firstErr = err
			}
		case tierIndeterminate:
			// Only THIS tier's nonce state is unknown. The mints after it were
			// claimed and never attempted, and `claimed` is the one status
			// nothing can settle later: retryFailedFires skips it and
			// ClaimForManualMint refuses it, so leaving them would lose those
			// leagues permanently and need a hand-written UPDATE to recover.
			releaseUnattempted(ctx, s, mints[i+1:], name)
			return fmt.Errorf("aborting wave at %s (voucher nonce state unknown, %d league(s) released for the next tick): %w",
				name, len(mints)-i-1, err)
		}
	}

	if firstErr != nil {
		return fmt.Errorf("%d of %d scheduled league(s) failed this wave (%s); they are retried while enrollment is open; first error: %w",
			len(failed), len(mints), strings.Join(failed, ", "), firstErr)
	}

	return nil
}

// baseMinter is the Base creation path behind mintScheduled.
func baseMinter(s store.Store, vs *gateway.VoucherService, auth *bind.TransactOpts, gwClient *gateway.Client) func(context.Context, []plannedMint) error {
	return func(ctx context.Context, mints []plannedMint) error {
		return scheduleTiers(ctx, s, vs, auth, newGatewayChain(gwClient), mints)
	}
}

// releaseUnattempted settles mints an aborted wave never tried as `failed`, so
// the next tick can retry them while their enrollment window is open.
//
// `claimed` means a mint may be on the wire, and every recovery path refuses it
// for that reason. These were never broadcast, so the honest status is `failed`
// and the reason says which league stopped the wave.
func releaseUnattempted(ctx context.Context, s store.Store, mints []plannedMint, abortedAt string) {
	reason := fmt.Sprintf("not attempted: the wave aborted at %s", abortedAt)
	for _, m := range mints {
		if m.job.ID == uuid.Nil {
			continue // a wave-planner mint holds no fire row
		}
		if err := s.ScheduledJobFire().SetOutcome(ctx,
			m.job.ID, m.fire.FireAt, models.FireFailed, reason, nil, nil); err != nil {
			logErrorf("WARN: release %s at %s: %v\n",
				m.name(), m.fire.FireAt.Format(time.RFC3339), err)
		}
	}
}

// resyncVoucherNonce re-reads the signer's contract voucher nonce after an
// InvalidNonce revert, and reports whether the local counter was moved.
//
// It adopts the chain's value ONLY when that value is higher, and the
// direction is the whole point. Higher means something else consumed
// _nonces[from] since this batch read it — the deno suite creates leagues as
// the signer's own address, and any relayer or second process sharing the
// signer does the same on a box — so the local counter is stale and the rest
// of the wave would fail with it. Lower means the node is behind its own
// state, which is waitForNonceSync's case: the local counter is right and
// adopting the read would sign a nonce the contract has already used.
func resyncVoucherNonce(chain leagueChain, from common.Address, local *big.Int) bool {
	onChain, err := chain.GetNonce(from)
	if err != nil {
		logErrorf("WARN: voucher nonce re-read failed: %v\n", err)
		return false
	}
	if onChain.Cmp(local) <= 0 {
		return false
	}
	local.Set(onChain)
	return true
}

// settledAt stamps the moment a seed actually landed. A request that
// degraded to unseeded leaves it NULL, which is the alertable state and the
// one issue #160 asked to be able to find.
func settledAt(appliedCents uint) *time.Time {
	if appliedCents == 0 {
		return nil
	}
	now := time.Now().UTC()
	return &now
}

// sponsorSeedAtomic converts a sponsor seed in CENTS into the payment token's
// atomic units for voucher.initialPrizepool: cents * 10^decimals / 100.
//
// It takes cents rather than whole tokens so a sub-dollar seed survives the
// conversion. The multiplication happens before the division, so 199 cents at 6
// decimals is exactly 1_990_000 rather than one whole token.
func sponsorSeedAtomic(cents uint, decimals uint8) *big.Int {
	if cents == 0 {
		return big.NewInt(0)
	}
	shift := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	atomic := shift.Mul(shift, new(big.Int).SetUint64(uint64(cents)))
	return atomic.Div(atomic, big.NewInt(100))
}

// recordTierOutcome settles the fire row ClaimFire wrote. `claimed` is not
// terminal: it means "a mint may be on the wire", and ClaimForManualMint refuses
// it forever. tierIndeterminate keeps it, because there the transaction may
// still land.
func recordTierOutcome(ctx context.Context, s store.Store, m plannedMint, outcome tierOutcome, err error, skipReason string, pendingID *uuid.UUID) {
	var status, reason string
	switch outcome {
	case tierMined:
		status = models.FireMinted
	case tierFailed:
		status, reason, pendingID = models.FireFailed, fireOutcomeReason(err), nil
	case tierSkipped:
		status, reason, pendingID = models.FireSkipped, skipReason, nil
	default:
		return
	}
	if serr := s.ScheduledJobFire().SetOutcome(
		ctx, m.job.ID, m.fire.FireAt, status, reason, nil, pendingID); serr != nil {
		logErrorf("WARN: %s: recording fire %s as %s failed: %v\n",
			m.name(), m.fire.FireAt.Format(time.RFC3339), status, serr)
	}
}

// mintPrecheck returns an error for a stale display number and a skip reason for
// a fire whose enrollment window has closed.
//
// A name collision is a stale display number, not a replay. The replay guard is
// the fire row: this runs only after a fresh claim of (job_id, fire_at), so this
// fire has never minted. Skipping would be TERMINAL and would lose the calendar
// slot; failing lets the next tick retry the same fire with a fresh number.
//
// A league nobody can enter is never minted: it spends fees and, when
// sponsored, real treasury seed. The fire carries its OWN window, so a
// staggered slot is judged on its slot rather than on its wave, and a
// hand-minted catch-up passes because ManualFire opens a fresh window.
func mintPrecheck(ctx context.Context, s store.Store, m plannedMint) (string, error) {
	name := m.name()
	existsInMain, err := s.League().ExistsByName(ctx, name)
	if err != nil {
		return "", fmt.Errorf("failed to check league existence for %s: %w", name, err)
	}
	if existsInMain {
		return "", fmt.Errorf(
			"%s: a league already carries this name, so the display number is stale", name)
	}
	existsInPending, err := s.PendingLeague().ExistsByName(ctx, name)
	if err != nil {
		return "", fmt.Errorf("failed to check pending league existence for %s: %w", name, err)
	}
	if existsInPending {
		return "", fmt.Errorf(
			"%s: a pending league already carries this name, so the display number is stale", name)
	}
	if !time.Now().Before(m.fire.EnrollmentEnd) {
		logf("Skipping %s — its enrollment window already closed at %s\n",
			name, m.fire.EnrollmentEnd.UTC().Format(time.RFC3339))
		return "the enrollment window had already closed", nil
	}
	return "", nil
}

// wave is nil for a Discord-gated, unlisted, or excluded schedule, so its
// leagues count for no streak, as a private league does.
func (m plannedMint) wave() *uuid.UUID {
	return schedule.LeagueWave(m.job, m.waveID)
}

// pendingLeagueFor is the pending row of a planned mint. sponsorCents is the
// seed the treasury covered; the schedule's request is recorded beside it.
func pendingLeagueFor(m plannedMint, sponsorCents uint) models.PendingLeague {
	// The prize shape, carried from the schedule so the league keeps paying what
	// it was minted to pay even if an operator edits the schedule afterwards.
	winnerShareBps, payoutAlphaBps := m.ladder()
	deployment := m.job.DeploymentID
	return models.PendingLeague{
		DeploymentID:      &deployment,
		Name:              m.name(),
		EntryCode:         nil, // scheduled leagues are public; entry_code IS NULL means public
		CreatorUserID:     nil, // scheduled leagues have no creator
		EnrollmentStart:   m.fire.EnrollmentStart,
		EnrollmentEnd:     m.fire.EnrollmentEnd,
		StartTime:         m.fire.StartTime,
		EndTime:           m.fire.EndTime,
		EntryFee:          m.entryCents(),
		SupportedCoins:    m.coins,
		LeagueType:        "scheduled",
		SponsorAmountUSDT: sponsorCents, // 0 unless sponsored and budgeted
		// The INTENT, recorded whether or not the treasury could cover it.
		// Without this a league meant to carry 50 USDC that opened with zero
		// is indistinguishable from one that was never meant to carry any.
		SponsorRequestedUSDT: m.sponsorRequested(),
		SponsorSettledAt:     settledAt(sponsorCents),
		SuperSubs:            m.superSubs(),
		WaveID:               m.wave(),
		ScheduleJobID:        m.jobID(),
		ScheduledFireAt:      m.fireAt(),
		WinnerShareBps:       winnerShareBps,
		PayoutAlphaBps:       payoutAlphaBps,
		FixedPrizeSplitBps:   append([]int(nil), m.job.FixedPrizeSplitBps...),
		DiscordGuildID:       m.job.DiscordGuildID,
		DiscordGuildName:     m.job.DiscordGuildName,
		DiscordRoleIDs:       append([]string{}, m.job.DiscordRoleIDs...),
		DiscordRoleNames:     append([]string{}, m.job.DiscordRoleNames...),
		DiscordChannelID:     m.job.DiscordChannelID,
		DiscordInviteURL:     m.job.DiscordInviteURL,
		Unlisted:             m.job.Unlisted,
		MinXP:                m.job.MinXP,
		RoundDurationNs:      m.roundDuration(),
	}
}

// reserveSeed takes a league's treasury seed from the batch budget and returns it
// in atomic units with the cents it covers. When the budget cannot cover the
// schedule's seed, the league is created unseeded and the shortfall is logged;
// the pending row records the request beside the zero it applied, so the
// database never claims a seed the chain never got.
func reserveSeed(m plannedMint, remaining *big.Int, decimals uint8, topUp string) (*big.Int, uint) {
	perLeague := sponsorSeedAtomic(m.sponsorCents(), decimals)
	if perLeague.Sign() == 0 {
		return big.NewInt(0), 0
	}
	if remaining.Cmp(perLeague) < 0 {
		logErrorf("WARN: sponsored leagues: treasury budget %s < seed %s for %s — creating it UNSEEDED and recording the %d-cent intent; %s to top up\n",
			remaining.String(), perLeague.String(), m.name(), m.sponsorRequested(), topUp)
		return big.NewInt(0), 0
	}
	remaining.Sub(remaining, perLeague)
	return perLeague, m.sponsorCents()
}

// createOneTier creates, broadcasts, and confirms one scheduled league. Its
// return value is the wave's control signal — see tierOutcome for what each
// value promises about the signer's voucher nonce, the only state shared with
// the leagues after it. err is non-nil for every outcome except tierSkipped and
// tierMined, and the caller logs it.
//
//   - tierSkipped (already confirmed or pending): no tx sent.
//   - tierFailed (store or voucher error, pre-broadcast rejection, on-chain
//     revert): nonce untouched; the wave continues. Both broadcast-time paths
//     roll back the pending and voucher rows so the league is retryable.
//   - tierIndeterminate (WaitMined failed): nonce state unknown; the wave stops.
//     No rollback, because the tx may still mine.
//   - tierMined (success, no LeagueCreated log, or ConfirmFromPending failure):
//     nonce consumed. Off-chain promotion failures are logged and left to the WS
//     handler's fallback rather than retried or rolled back here.
func createOneTier(ctx context.Context, s store.Store, vs *gateway.VoucherService, auth *bind.TransactOpts, chain leagueChain, nonce *big.Int, m plannedMint, remaining *big.Int) (outcome tierOutcome, err error) {
	// "{def.Name} - #<waveNum>", for example "Free Money - #7". The distinct base
	// name lets same-price leagues coexist in a wave.
	name := m.name()
	logf("Creating %s\n", name)

	// The fire's row is settled before returning, on every path.
	var (
		pendingID  *uuid.UUID
		skipReason string
		// The rows a failed tier has to take back with it. createOneTier writes
		// the pending league before it signs, and six returns between there and
		// the broadcast left it behind: the next tick then skips the league as
		// already pending and burns a number per tick until the TTL sweep
		// expires the row. One defer, because two hand-placed copies is how six
		// paths came to have none.
		//
		// tierIndeterminate keeps both, for the reason it keeps the claim: the
		// transaction may still mine.
		rollbackPending *uuid.UUID
		rollbackVoucher string
	)
	defer func() {
		if outcome != tierFailed {
			return
		}
		if rollbackVoucher != "" {
			if delErr := s.Voucher().Delete(ctx, rollbackVoucher); delErr != nil {
				logf("WARN: %s rollback: delete voucher %s failed: %v\n", name, rollbackVoucher, delErr)
			}
		}
		if rollbackPending != nil {
			if delErr := s.PendingLeague().Delete(ctx, *rollbackPending); delErr != nil {
				logf("WARN: %s rollback: delete pending league %s failed: %v\n", name, *rollbackPending, delErr)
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

	// The skip checks above already returned, so only leagues that are actually
	// created consume the pool and the tally stays exact. A shortfall degrades to
	// an unseeded league rather than revert AllocablePoolInsufficient on-chain.
	seedAtomic, sponsorCents := reserveSeed(m, remaining, TokenDecimals, "send payment token to the Gateway")

	// A failed league does not end the wave, so its reserved seed must return to
	// the budget or it starves the sponsored leagues after it. tierIndeterminate
	// refunds too: it stops the wave, so nothing downstream can spend the budget.
	defer func() {
		if outcome != tierMined && seedAtomic.Sign() > 0 {
			remaining.Add(remaining, seedAtomic)
		}
	}()

	// 1. Create the pending league first, so handleLeagueCreated can link the
	//    event back to it.
	row := pendingLeagueFor(m, sponsorCents)
	row.SettlementMode, err = baseCreateMode()
	if err != nil {
		return tierFailed, err
	}
	if len(row.FixedPrizeSplitBps) > 0 && *row.SettlementMode != models.SettlementModeMerkle {
		return tierFailed, fmt.Errorf("fixed prize splits require Merkle settlement")
	}
	if row.DiscordGuildID != nil && *row.SettlementMode != models.SettlementModeMerkle {
		return tierFailed, fmt.Errorf("Discord gates require Merkle settlement")
	}
	pending, err := s.PendingLeague().Create(ctx, row)
	if err != nil {
		return tierFailed, fmt.Errorf("failed to create pending league %s: %w", name, err)
	}
	pendingID = &pending.ID
	rollbackPending = &pending.ID

	// 2. Issue the voucher. Pass the local nonce: a live re-read lags WaitMined
	//    and reverts later leagues in the wave.
	signed, err := signCreate(ctx, vs, auth.From, pending, nonce, seedAtomic)
	if err != nil {
		return tierFailed, fmt.Errorf("failed to create authorization voucher for %s: %w", name, err)
	}

	// 3. Save the voucher so handleLeagueCreated can find it when the event fires.
	//    Store canonical lowercase so the LOWER()-guarded lookups match; see
	//    pkg/wallet.
	walletAddr := wallet.Normalize(auth.From.Hex())
	dbVoucher := signed.row
	dbVoucher.WalletAddress = &walletAddr
	dbVoucher.LeagueID = &pending.ID
	if err := s.Voucher().Create(ctx, dbVoucher); err != nil {
		return tierFailed, fmt.Errorf("failed to save voucher for %s: %w", name, err)
	}
	rollbackVoucher = dbVoucher.Digest

	// 4. Submit the transaction.
	logf("Broadcasting %s for %s...\n", signed.function, name)
	signerMu.Lock()
	tx, err := signed.send(auth, chain)
	signerMu.Unlock()
	if err != nil {
		// The send errors before the node accepts the tx (nonce, gas, or RPC
		// rejection), so it was never broadcast. The defer takes the rows back.
		op := signerhealth.Operation{Name: signed.function, Gas: signerhealth.CreateLeague.Gas}
		err = signerhealth.Explain(ctx, chain, auth.From, op, err)
		return tierFailed, fmt.Errorf("failed to broadcast %s transaction: %w", signed.function, err)
	}

	// 5. Wait for mining, so the on-chain nonce advances before the next league in
	//    the wave signs.
	receipt, err := chain.WaitMined(ctx, tx)
	if err != nil {
		// The tx may still mine, so neither a rollback nor a claim about the
		// voucher nonce is safe. The wave stops here.
		return tierIndeterminate, fmt.Errorf("transaction %s failed to mine: %w", tx.Hash().Hex(), err)
	}
	if receipt.Status != 1 {
		// A reverted tx rolls the contract's nonce increment back with everything
		// else, so the nonce is untouched and the wave may continue.
		return tierFailed, fmt.Errorf("transaction %s reverted", tx.Hash().Hex())
	}

	// Past this point the league exists on chain, so the rows are not ours to
	// take back whatever happens to the promotion below.
	rollbackPending, rollbackVoucher = nil, ""

	// The tx mined and succeeded, so the contract already incremented
	// _nonces[auth.From]. Every return from here is tierMined so scheduleTiers
	// advances its local counter before the next league signs: the on-chain nonce
	// advanced on tx success whether or not the off-chain promotion below
	// succeeds. The failures above (broadcast error, mine error, revert) never
	// return tierMined, so the counter never advances for a league that did not
	// consume the nonce.

	// 6. The scheduler owns the pending->leagues mapping write. Parse the
	//    LeagueCreated log from the receipt — one tx, one log, unambiguous — then
	//    promote the pending row, mark the voucher consumed, and fire the
	//    league_confirmed pg_notify in one call. That removes the race with the WS
	//    subscription: by the time handleLeagueCreated sees the same event, the
	//    mapping is committed and the handler short-circuits on GetByContractID.
	//
	//    leagueCreatedFromReceipt decodes both event shapes. The legacy 2-param
	//    event carries no correlation id, and this path needs none: it promotes
	//    pending.ID from scope, which the WS handler can only infer. The receipt
	//    path is therefore exact under either shape.
	leagueCreatedEvent, decodeErr := leagueCreatedFromReceipt(chain, receipt.Logs)
	if decodeErr != nil {
		// The receipt holds a LeagueCreated log that does not decode. Treat it
		// like the missing-log case below: log it and leave the pending row for
		// the WS fallback, the only path that can still heal it.
		logErrorf("ERROR: createLeague tx %s mined successfully but its LeagueCreated log does not decode: %v — pending %s left for WS fallback\n",
			tx.Hash().Hex(), decodeErr, pending.ID)
		return tierMined, nil
	}
	if leagueCreatedEvent == nil {
		// The tx succeeded but the receipt carries no LeagueCreated log under
		// either topic, which a createLeague that mines cannot produce. Log
		// loudly and fall through to the WS handler's fallback, which recovers by
		// decoding the calldata. Do not delete the pending row or the voucher:
		// the next WS catch-up pass heals it.
		logErrorf("ERROR: createLeague tx %s mined successfully but receipt has no LeagueCreated log — pending %s left for WS fallback\n",
			tx.Hash().Hex(), pending.ID)
		return tierMined, nil
	}

	contractLeagueID := leagueCreatedEvent.LeagueId.Uint64()
	// promoteLeague (leaguecreated.go) confirms and announces in one call. Never
	// split it into a write here and an announce elsewhere; see its header.
	if _, err := promoteLeague(ctx, s, pending.ID, &contractLeagueID, baseDeploymentID, dbVoucher.Digest); err != nil {
		// ConfirmFromPending failed, for example on a tx-level deadlock or a name
		// UNIQUE violation from a stale duplicate. Log and continue to the next
		// league; the WS handler's fallback retries on the next catch-up. Leave the
		// pending row so that recovery needs no manual step.
		logErrorf("ERROR: ConfirmFromPending failed for pending %s (contract id %d, tx %s): %v — pending left for WS fallback\n",
			pending.ID, contractLeagueID, tx.Hash().Hex(), err)
		return tierMined, nil
	}

	// Show the treasury seed in the display prize_pool now rather than wait for the
	// 30-minute reconcile, which reads the authoritative getLeague().prizepool and
	// heals it anyway. Additive and best-effort, like the PlayerApplied credit: on
	// failure the pool under-displays until the next reconcile. The contract also
	// emits LeagueSeeded; that event must not be ingested as well, or the seed is
	// counted twice.
	if seedAtomic.Sign() > 0 {
		if err := s.League().CreditPrizePool(ctx, pending.ID, seedAtomic.String()); err != nil {
			logf("Warning: CreditPrizePool (seed) league %s by %s failed: %v\n", pending.ID, seedAtomic.String(), err)
		}
	}

	logf("Transaction %s mined for %s — confirmed by scheduler (contract id %d, seed %s)\n", tx.Hash().Hex(), name, contractLeagueID, seedAtomic.String())
	return tierMined, nil
}
