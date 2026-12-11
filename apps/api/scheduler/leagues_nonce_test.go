package main

import (
	"context"
	"encoding/json"
	"fmt"
	"math/big"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
)

// These tests cover the invariant that production can't exercise:
// scheduleTiers must drive the EIP-712 voucher nonce as a single local counter,
// advancing it by exactly one per *successfully broadcast-and-mined* tier and
// NOT at all for a skipped or failed tier. Only the $10 tier ships in
// EnabledEntryFees today, so the live deno suite runs the loop body once and
// never observes the cross-tier sequence — the precise path that would revert
// a later tier with InvalidNonce(). Here we run it with three tiers against a
// fake chain that records the nonce carried by each broadcast.

// --- fake leagueChain ---------------------------------------------------------

// fakeLeagueChain records the voucher nonce carried by each CreateLeague call and
// can be told to reject the broadcast on a chosen (1-based) tier. WaitMined +
// ParseLeagueCreated always report a successful mine with a synthetic
// LeagueCreated log, so every broadcast that isn't told to fail counts as a tier
// that consumed its nonce on-chain.
type fakeLeagueChain struct {
	startNonce      int64
	failBroadcastOn int   // 1-based index of the CreateLeague call to fail; 0 = never
	failMineOn      int   // 1-based index of the WaitMined call to fail; 0 = never
	failNonceRead   bool  // GetNonce errors, the RPC blip that used to strand a whole batch
	broadcastErr    error // what the failBroadcastOn call returns; nil = a generic rejection

	// balance and gasPrice are what the signer health reads return; nil = 0.
	balance, gasPrice *big.Int

	broadcastNonces []int64 // voucher.Nonce seen per CreateLeague, in call order

	// lastVoucherLeagueID is the voucher.LeagueId of the most recent
	// CreateLeague broadcast — the pending-league UUID the backend signs in as
	// the correlation id. ParseLeagueCreated echoes it back into the synthetic
	// event exactly as the contract does, so the fixture cannot drift into
	// testing a shape the chain never produces.
	lastVoucherLeagueID *big.Int

	// receiptTopic selects the topic[0] of the LeagueCreated log WaitMined puts
	// in the receipt. The zero value means the current 3-param event. A test sets
	// evtLeagueCreatedOld for the pre-upgrade shape, or any other hash for a log
	// the receipt loop must ignore.
	receiptTopic common.Hash

	// leadingTopic, when set, puts one log with this topic[0] before the
	// LeagueCreated log in the receipt. A receipt carries every log of the
	// transaction — a seeded create emits LeagueSeeded first — so the decode loop
	// has to skip what it does not recognize and keep scanning.
	leadingTopic common.Hash

	// lastContractID is the on-chain league id of the most recent mine. The
	// receipt log carries it in topic[1] and ParseLeagueCreated reports the same
	// value, so both decode paths agree on the id for one mine.
	lastContractID int64

	// Sponsored-league fields. allocable, when set, is what AllocablePrizepool
	// returns (else a large default so any seed fits); allocableErr forces the read
	// to fail. broadcastSeeds records the voucher.InitialPrizepool carried by each
	// CreateLeague, in call order, so a test can assert the per-tier seed decision.
	// broadcastV2 holds each createLeagueV2 tuple, in call order.
	broadcastV2 []gateway.IGatewayVoucherV2

	allocable      *big.Int
	allocableErr   error
	broadcastSeeds []*big.Int

	// Nonce-lag fields. mined counts successfully-mined createLeague txs, so
	// GetNonce models a node that keeps up with the contract by default. nonceLag
	// makes it model the production failure instead: after each mine the node
	// serves that many reads still showing the PRE-mine nonce — the read-after-write
	// lag that makes eth_estimateGas revert with InvalidNonce(). nonceReads
	// counts every GetNonce so a test can assert waitForNonceSync really polled.
	mined      int64
	mineCalls  int
	nonceLag   int
	lagLeft    int
	nonceReads int

	// stealNonceOn models the opposite direction of nonceLag: on those
	// (1-based) CreateLeague calls another caller has already consumed
	// _nonces[from] since this batch read it, so the contract refuses the
	// voucher with InvalidNonce and the node reports a HIGHER nonce than the
	// local counter. The deno suite creates leagues as the signer's own
	// address, which is how a wave lost three leagues to this.
	stealNonceOn []int
	stolen       int64
}

var _ leagueChain = (*fakeLeagueChain)(nil)

func (c *fakeLeagueChain) GetNonce(common.Address) (*big.Int, error) {
	c.nonceReads++
	if c.failNonceRead {
		return nil, fmt.Errorf("simulated RPC failure reading the signer nonce")
	}
	// The contract's nonce is startNonce + one per mined tx; a lagging node is
	// exactly one behind (it hasn't seen the newest tx yet), which is the only
	// value that trips _verifyVoucher's InvalidNonce() check.
	seen := c.startNonce + c.mined + c.stolen
	if c.lagLeft > 0 {
		seen--
		c.lagLeft--
	}
	return big.NewInt(seen), nil
}

func (c *fakeLeagueChain) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return orZero(c.balance), nil
}

func (c *fakeLeagueChain) SuggestGasPrice(context.Context) (*big.Int, error) {
	return orZero(c.gasPrice), nil
}

func orZero(v *big.Int) *big.Int {
	if v == nil {
		return new(big.Int)
	}
	return v
}

func (c *fakeLeagueChain) CreateLeague(_ *bind.TransactOpts, v gateway.IGatewayVoucher) (*types.Transaction, error) {
	c.broadcastNonces = append(c.broadcastNonces, v.Nonce.Int64())
	c.broadcastSeeds = append(c.broadcastSeeds, new(big.Int).Set(v.InitialPrizepool))
	c.lastVoucherLeagueID = new(big.Int).Set(v.LeagueId)
	if c.failBroadcastOn == len(c.broadcastNonces) {
		if c.broadcastErr != nil {
			return nil, c.broadcastErr
		}
		return nil, fmt.Errorf("simulated pre-broadcast rejection on call %d", c.failBroadcastOn)
	}
	if slices.Contains(c.stealNonceOn, len(c.broadcastNonces)) {
		c.stolen++
		// The rendering go-ethereum produces: estimateGas drops the revert
		// data, leaving the bare selector.
		return nil, fmt.Errorf(
			"failed to broadcast createLeague transaction: execution reverted: custom error 0x756688fe")
	}
	return types.NewTx(&types.LegacyTx{Gas: 21000, GasPrice: big.NewInt(1)}), nil
}

// CreateLeagueV2 records the tuple and shares CreateLeague's nonce and seed
// bookkeeping, so the nonce tests hold for either create function.
func (c *fakeLeagueChain) CreateLeagueV2(auth *bind.TransactOpts, v gateway.IGatewayVoucherV2) (*types.Transaction, error) {
	c.broadcastV2 = append(c.broadcastV2, v)
	return c.CreateLeague(auth, gateway.IGatewayVoucher{
		LeagueId: v.LeagueId, Nonce: v.Nonce, InitialPrizepool: v.InitialPrizepool,
	})
}

func (c *fakeLeagueChain) WaitMined(context.Context, *types.Transaction) (*types.Receipt, error) {
	c.mineCalls++
	if c.failMineOn == c.mineCalls {
		// Ambiguous by nature: the tx may still mine, which is why the caller must
		// treat this as an indeterminate nonce state.
		return nil, fmt.Errorf("simulated WaitMined failure on call %d", c.failMineOn)
	}
	c.mined++
	c.lagLeft = c.nonceLag // the node now trails the contract by one, for nonceLag reads
	c.lastContractID++
	return &types.Receipt{Status: 1, Logs: c.receiptLogs()}, nil
}

// receiptLogs is the log list of the mined transaction: the LeagueCreated log,
// preceded by leadingTopic's log when a test sets one.
func (c *fakeLeagueChain) receiptLogs() []*types.Log {
	if c.leadingTopic == (common.Hash{}) {
		return []*types.Log{c.receiptLog()}
	}
	leading := &types.Log{Topics: []common.Hash{
		c.leadingTopic,
		common.BigToHash(big.NewInt(999)),
		common.BytesToHash(fakeLeagueCreator.Bytes()),
	}}
	return []*types.Log{leading, c.receiptLog()}
}

// fakeLeagueCreator is the creator address every fixture log carries. It is the
// dedraft signer, the same address leaguecreated_test.go uses.
var fakeLeagueCreator = common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138")

// receiptLog builds the LeagueCreated log for the current mine, with a REAL
// topic[0]. The fixture used an empty types.Log before, which every decode
// accepted and no topic dispatch could reject — the reason issue #156 shipped
// with the whole API suite green.
func (c *fakeLeagueChain) receiptLog() *types.Log {
	if err := ensureGatewayEventIDs(); err != nil {
		panic("fakeLeagueChain.receiptLog: " + err.Error())
	}
	topic := c.receiptTopic
	if topic == (common.Hash{}) {
		topic = evtLeagueCreated
	}
	lg := &types.Log{Topics: []common.Hash{
		topic,
		common.BigToHash(big.NewInt(c.lastContractID)),
		common.BytesToHash(fakeLeagueCreator.Bytes()),
	}}
	if topic == evtLeagueCreated {
		// voucherLeagueId is the only non-indexed parameter of the 3-param
		// event, so it is the whole data section. The legacy event has none.
		correlation := c.lastVoucherLeagueID
		if correlation == nil {
			correlation = new(big.Int)
		}
		lg.Data = common.BigToHash(correlation).Bytes()
	}
	return lg
}

// ParseLeagueCreated mirrors the contract's `emit LeagueCreated(leagueId,
// msg.sender, voucher.leagueId)`: the on-chain id of this mine plus the
// voucher's own leagueId echoed back verbatim as the correlation id. It stands
// in for the abigen decoder, which the receipt loop reaches only for a
// current-topic log.
func (c *fakeLeagueChain) ParseLeagueCreated(lg types.Log) (*gateway.GatewayLeagueCreated, error) {
	// The abigen decoder rejects every log whose topic[0] is not the current
	// event id (bind.UnpackLog reports "event signature mismatch"). The fixture
	// enforces the same rule, because that rejection IS issue #156: without it
	// the fake accepts a legacy-topic log that production cannot decode.
	if err := ensureGatewayEventIDs(); err != nil {
		return nil, err
	}
	if len(lg.Topics) == 0 || lg.Topics[0] != evtLeagueCreated {
		return nil, fmt.Errorf("event signature mismatch")
	}
	var voucherLeagueID *big.Int
	if c.lastVoucherLeagueID != nil {
		voucherLeagueID = new(big.Int).Set(c.lastVoucherLeagueID)
	}
	return &gateway.GatewayLeagueCreated{
		LeagueId:        big.NewInt(c.lastContractID),
		VoucherLeagueId: voucherLeagueID,
	}, nil
}

// AllocablePrizepool returns the configured excess (allocableErr forces a read
// failure). Unset allocable defaults to a large excess so any seed fits. The
// nonce tests run with SponsorAmount=0, so createOneTier never calls this; the
// sponsor tests set allocable/allocableErr to exercise the budget path.
func (c *fakeLeagueChain) AllocablePrizepool() (*big.Int, error) {
	if c.allocableErr != nil {
		return nil, c.allocableErr
	}
	if c.allocable != nil {
		return new(big.Int).Set(c.allocable), nil
	}
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(30), nil), nil
}

// --- fake store (embedded-nil-interface: only the methods createOneTier calls
// are implemented; any other call nil-panics, surfacing an unexpected access) --

type nonceFakeStore struct {
	store.Store
	leagueRepo       *nonceFakeLeagueRepo
	pendingRepo      *nonceFakePendingRepo
	voucherRepo      *nonceFakeVoucherRepo
	notificationRepo *nonceFakeNotificationRepo
	telegramRepo     *nonceFakeTelegramRepo
	fireRepo         *nonceFakeFireRepo
}

func newNonceFakeStore() *nonceFakeStore {
	return &nonceFakeStore{
		leagueRepo:       &nonceFakeLeagueRepo{},
		pendingRepo:      &nonceFakePendingRepo{},
		voucherRepo:      &nonceFakeVoucherRepo{},
		notificationRepo: &nonceFakeNotificationRepo{},
		telegramRepo:     &nonceFakeTelegramRepo{},
		fireRepo:         &nonceFakeFireRepo{},
	}
}

func (f *nonceFakeStore) League() store.LeagueRepo               { return f.leagueRepo }
func (f *nonceFakeStore) PendingLeague() store.PendingLeagueRepo { return f.pendingRepo }
func (f *nonceFakeStore) Voucher() store.VoucherRepo             { return f.voucherRepo }
func (f *nonceFakeStore) Notification() store.NotificationRepo   { return f.notificationRepo }
func (f *nonceFakeStore) Telegram() store.TelegramRepo           { return f.telegramRepo }
func (f *nonceFakeStore) DiscordPost() store.DiscordPostRepo     { panic("nonceFakeStore: DiscordPost") }
func (f *nonceFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	return f.fireRepo
}
func (f *nonceFakeStore) Notify(context.Context, string, string) error {
	return nil
}

// nonceFakeTelegramRepo backs the Telegram dedup call inside
// announcePublishedLeague. MarkAnnounced mirrors the real gorm
// implementation's ON-CONFLICT-DO-NOTHING semantics (true once per league,
// false on any later call for the same one); the other methods panic since
// nothing in this file's tests drives the webhook handler.
type nonceFakeTelegramRepo struct {
	mu        sync.Mutex
	announced map[models.LeagueID]bool
}

func (r *nonceFakeTelegramRepo) UpsertChat(context.Context, int64, string, string, time.Time) error {
	panic("nonceFakeTelegramRepo: UpsertChat not implemented")
}
func (r *nonceFakeTelegramRepo) RemoveChat(context.Context, int64, time.Time) error {
	panic("nonceFakeTelegramRepo: RemoveChat not implemented")
}
func (r *nonceFakeTelegramRepo) ListActiveChats(context.Context) ([]models.TelegramChat, error) {
	panic("nonceFakeTelegramRepo: ListActiveChats not implemented")
}

func (r *nonceFakeTelegramRepo) MarkAnnounced(_ context.Context, leagueID models.LeagueID) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.announced == nil {
		r.announced = make(map[models.LeagueID]bool)
	}
	if r.announced[leagueID] {
		return false, nil
	}
	r.announced[leagueID] = true
	return true, nil
}

type nonceFakeLeagueRepo struct {
	store.LeagueRepo
	// existsByName, when set, decides the ExistsByName result per call so a test
	// can mark a specific tier as already-confirmed (skipped).
	existsByName func(name string) (bool, error)
	// enrollmentStart is returned on every confirmed league — see
	// ConfirmFromPending below.
	enrollmentStart time.Time

	mu        sync.Mutex
	announced map[models.LeagueID]bool
	// confirmed records every promotion, in call order, so a receipt-path test
	// can assert WHICH contract id the scheduler wrote.
	confirmed []nonceFakeConfirmCall
}

// nonceFakeConfirmCall is one ConfirmFromPending call.
type nonceFakeConfirmCall struct {
	pendingID  models.LeagueID
	contractID uint64
}

// MarkAnnouncedIfNull mirrors the real gorm implementation's WHERE-NULL-guard
// semantics (true once per league, false on any later call for the same
// one) — the same claim contract as nonceFakeTelegramRepo.MarkAnnounced
// above, just gating the push/inbox side instead of the Telegram side.
func (r *nonceFakeLeagueRepo) MarkAnnouncedIfNull(_ context.Context, leagueID models.LeagueID) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.announced == nil {
		r.announced = make(map[models.LeagueID]bool)
	}
	if r.announced[leagueID] {
		return false, nil
	}
	r.announced[leagueID] = true
	return true, nil
}

func (r *nonceFakeLeagueRepo) ExistsByName(_ context.Context, name string) (bool, error) {
	if r.existsByName != nil {
		return r.existsByName(name)
	}
	return false, nil
}

// ConfirmFromPending returns enrollmentStart on the confirmed league —
// promoteLeague's timing gate reads it directly off this return value, so a
// test drives that gate by setting enrollmentStart before calling
// scheduleTiers. Zero value (the default) is in the past, matching
// production's ColdStartImmediate dev seam and keeping every test that
// doesn't care about the gate on the pre-existing "announces inline" path.
func (r *nonceFakeLeagueRepo) ConfirmFromPending(_ context.Context, pendingID models.LeagueID, contractLeagueID *uint64, _ *string, _ string) (models.League, error) {
	r.mu.Lock()
	r.confirmed = append(r.confirmed, nonceFakeConfirmCall{pendingID: pendingID, contractID: *contractLeagueID})
	r.mu.Unlock()
	return models.League{EnrollmentStart: r.enrollmentStart}, nil
}

// GetByID backs announcePublishedLeague's re-read after ConfirmFromPending.
// Public (no EntryCode) and un-owned (no CreatorUserID) by default, matching
// the batch-scheduled leagues these tests cover — a custom league's own
// creator-exclusion and private-league gating are covered where custom
// leagues are actually created, not here.
func (r *nonceFakeLeagueRepo) GetByID(_ context.Context, id models.LeagueID, _ *models.User) (models.League, error) {
	return models.League{ID: id}, nil
}

// CreditPrizePool is a no-op: the seeded-league path credits the display
// prize_pool after confirmation; these tests assert the on-chain seed (the
// broadcast voucher), not the DB side effect.
func (r *nonceFakeLeagueRepo) CreditPrizePool(context.Context, models.LeagueID, string) error {
	return nil
}

func (r *nonceFakeLeagueRepo) SeedPrizePool(context.Context, models.LeagueID, string) error {
	return nil
}

type nonceFakePendingRepo struct {
	store.PendingLeagueRepo
	created []models.PendingLeague
}

func (r *nonceFakePendingRepo) ExistsByName(context.Context, string) (bool, error) { return false, nil }

func (r *nonceFakePendingRepo) Create(_ context.Context, l models.PendingLeague) (models.PendingLeague, error) {
	l.ID = uuid.New()
	r.created = append(r.created, l)
	return l, nil
}

func (r *nonceFakePendingRepo) Delete(context.Context, models.LeagueID) error { return nil }

type nonceFakeVoucherRepo struct {
	store.VoucherRepo
	created []models.Voucher
}

func (r *nonceFakeVoucherRepo) Create(_ context.Context, v models.Voucher) error {
	r.created = append(r.created, v)
	return nil
}
func (r *nonceFakeVoucherRepo) Delete(context.Context, string) error { return nil }

// nonceFakeNotificationRepo records every CreateBroadcast call so a test can
// assert league_published actually fired from createOneTier's own confirm —
// not just from handleLeagueCreated's crash-recovery fallback, which is all
// leaguepublished_test.go exercises.
type nonceFakeNotificationRepo struct {
	store.NotificationRepo
	broadcasts []nonceFakeBroadcastCall
}

type nonceFakeBroadcastCall struct {
	t       models.NotificationType
	payload string
	exclude []models.UserID
}

func (r *nonceFakeNotificationRepo) CreateBroadcast(_ context.Context, t models.NotificationType, payload string, exclude []models.UserID) ([]models.UserID, error) {
	r.broadcasts = append(r.broadcasts, nonceFakeBroadcastCall{t: t, payload: payload, exclude: exclude})
	return nil, nil
}

// --- test fixtures ------------------------------------------------------------

func newNonceTestSigner(t *testing.T) (*gateway.VoucherService, *bind.TransactOpts) {
	t.Helper()
	// Deterministic throwaway key (hardhat account #0); no funds, test-only. The
	// stub client supplies only .Address — the WithNonce signing path never reads
	// the client otherwise.
	stubClient := &gateway.Client{Address: common.HexToAddress("0x5FbDB2315678afecb367f032d93F642f64180aa3")}
	vs, err := gateway.NewVoucherService(
		"ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
		stubClient, big.NewInt(31337), time.Hour, "",
	)
	if err != nil {
		t.Fatalf("build voucher service: %v", err)
	}
	return vs, &bind.TransactOpts{From: vs.SignerAddress}
}

// nonceTestMints builds distinct-named mints from entry fees (no sponsor). The
// broadcast loop reads only the name, the fee, the windows and the coins, so
// these carry the legacy shape the wave planner still uses.
func nonceTestMints(fees ...uint) []plannedMint {
	return mintsFrom(fees, make([]uint, len(fees)))
}

func mintsFrom(fees, sponsors []uint) []plannedMint {
	wave := uuid.New()
	// Anchored to now, not to the epoch: createOneTier refuses to mint a league
	// whose enrollment window has already closed, because one nobody can enter
	// spends gas and, when sponsored, real treasury seed.
	start := time.Now().UTC()
	end := start.Add(36 * time.Hour)
	mints := make([]plannedMint, len(fees))
	for i := range fees {
		mints[i] = plannedMint{
			job: models.ScheduledJob{
				ID:                 uuid.New(),
				DisplayName:        fmt.Sprintf("League %c", rune('A'+i)),
				EntryFeeCents:      int(fees[i]) * 100,
				SponsorAmountCents: int(sponsors[i]) * 100,
			},
			index:  1,
			waveID: wave,
			coins:  []models.CoinID{"btc", "eth"},
			fire: schedule.PlannedFire{
				FireAt: start, EnrollmentStart: start, EnrollmentEnd: end,
				StartTime: end, EndTime: end.Add(72 * time.Hour),
			},
		}
	}
	return mints
}

// --- tests --------------------------------------------------------------------

// A wave whose voucher nonce moves under it heals inside the same batch.
//
// Measured on the local stack: three of four leagues reverted with
// InvalidNonce because another caller created a league with the same signer
// address between the batch's single GetNonce read and the next tier's
// broadcast. Without the re-read every later tier carries the same stale
// number, so one foreign transaction costs the whole wave.
func TestScheduleTiers_RecoversWhenTheVoucherNonceMovesUnderTheBatch(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5, stealNonceOn: []int{2}}

	err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20, 50))
	if err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	// 5 mines. 6 is refused, because the foreign call took it. The re-read
	// finds 7, the retry carries it, and the last tier follows at 8.
	want := []int64{5, 6, 7, 8}
	if !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v", chain.broadcastNonces, want)
	}
}

// The retry is bounded at one. A signer under continuous contention must not
// spin inside a tick; the failed fire is retried on the next one, while its
// enrollment window is still open.
func TestScheduleTiers_RetriesAStolenNonceOnlyOnce(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5, stealNonceOn: []int{1, 2}}

	err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10))
	if err == nil {
		t.Fatal("a tier that lost the nonce twice reported success")
	}
	if len(chain.broadcastNonces) != 2 {
		t.Errorf("CreateLeague called %d times, want 2 (the tier and its one retry)",
			len(chain.broadcastNonces))
	}
}

// The re-read adopts a HIGHER nonce only. A node behind its own state is
// waitForNonceSync's case, and adopting its read would sign a nonce the
// contract has already consumed.
func TestResyncVoucherNonce_NeverMovesTheCounterBackwards(t *testing.T) {
	_, auth := newNonceTestSigner(t)

	ahead := &fakeLeagueChain{startNonce: 9}
	local := big.NewInt(7)
	if !resyncVoucherNonce(ahead, auth.From, local) {
		t.Error("a chain ahead of the counter did not move it")
	}
	if local.Int64() != 9 {
		t.Errorf("local = %s, want 9", local)
	}

	behind := &fakeLeagueChain{startNonce: 4}
	local = big.NewInt(7)
	if resyncVoucherNonce(behind, auth.From, local) {
		t.Error("a lagging read moved the counter")
	}
	if local.Int64() != 7 {
		t.Errorf("local = %s, want 7 — the lagging read was adopted", local)
	}
}

func TestScheduleTiers_NonceAdvancesPerTier(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5}

	err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20, 50))
	if err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	want := []int64{5, 6, 7}
	if !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v (each tier must carry the previous +1, #38)", chain.broadcastNonces, want)
	}
}

// TestScheduleTiers_AnnouncesImmediatelyWhenEnrollmentAlreadyOpen guards
// against league_published only firing from handleLeagueCreated's
// crash-recovery fallback (leaguecreated.go), which is a no-op on every
// ordinary confirmation — the scheduler's own direct ConfirmFromPending here
// (createOneTier) is what actually promotes a league on the path every
// batch-scheduled league takes, so it must call the announce helper.
// Otherwise broadcasts stays empty even though every player watching
// /settings/notifications for "New leagues" is owed a push the moment a
// league becomes joinable.
//
// enrollmentStart is left at its zero value (the past), so this covers the
// promoteLeague branch where confirming and becoming joinable are the SAME
// moment — the common custom-league case (owner, 2026-09-03) and dev's own
// ColdStartImmediate seam. The opposite branch, where enrollment opens later,
// is TestScheduleTiers_DoesNotAnnounceBeforeEnrollmentOpens below.
func TestScheduleTiers_AnnouncesImmediatelyWhenEnrollmentAlreadyOpen(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5}
	st := newNonceFakeStore()

	err := scheduleTiers(context.Background(), st, vs, auth, chain, nonceTestMints(10, 20, 50))
	if err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	broadcasts := st.notificationRepo.broadcasts
	if len(broadcasts) != 3 {
		t.Fatalf("CreateBroadcast called %d times, want 3 (one per confirmed tier)", len(broadcasts))
	}
	// Distinct league ids, not just a count of 3: nonceFakePendingRepo.Create
	// mints a fresh uuid per tier, so three broadcasts for the SAME league
	// (e.g. a bug that re-announced tier A's id for B and C) would still
	// pass a count-only assertion.
	seen := make(map[string]bool, 3)
	for i, b := range broadcasts {
		if b.t != models.NotifLeaguePublished {
			t.Errorf("broadcast %d type = %s, want %s", i, b.t, models.NotifLeaguePublished)
		}
		var payload notifications.LeaguePublishedPayload
		if err := json.Unmarshal([]byte(b.payload), &payload); err != nil {
			t.Fatalf("broadcast %d payload: %v", i, err)
		}
		id := payload.LeagueID.String()
		if seen[id] {
			t.Errorf("broadcast %d re-announced league %s — every tier must announce its OWN league", i, id)
		}
		seen[id] = true
	}
}

// TestScheduleTiers_DoesNotAnnounceBeforeEnrollmentOpens pins the announce
// timing: scheduleEnrollment anchors a new wave at the PREVIOUS wave's last
// slot's enrollment_end (leagues.go), so at confirm time a scheduled league's
// enrollment_start is typically 12-36+ hours in the future. Announcing then
// means every push and Telegram post links to a league whose card still says
// "Not open yet" — and because idx_notifications_league_published_once is a
// PERMANENT unique index, that premature announce could never be corrected by
// firing again later. So promoteLeague must skip the inline announce entirely
// when EnrollmentStart is still ahead of now, leaving it for the deferred
// tick (runAnnounceOpenLeagues) to pick up once the window actually opens —
// see
// TestRunAnnounceOpenLeagues_AnnouncesOnceWhenTheWindowOpens in
// leaguepublished_test.go for that half.
func TestScheduleTiers_DoesNotAnnounceBeforeEnrollmentOpens(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5}
	st := newNonceFakeStore()
	st.leagueRepo.enrollmentStart = time.Now().Add(24 * time.Hour)

	err := scheduleTiers(context.Background(), st, vs, auth, chain, nonceTestMints(10, 20, 50))
	if err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	if got := len(st.notificationRepo.broadcasts); got != 0 {
		t.Fatalf("CreateBroadcast called %d times, want 0 — enrollment does not open for another 24h", got)
	}
}

func TestScheduleTiers_SkippedTierDoesNotConsumeNonce(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5}
	st := newNonceFakeStore()

	// Close the FIRST tier's enrollment window. A league nobody can enter is
	// not minted, and the skip happens before any signing, so the next tier
	// still gets the starting nonce.
	mints := nonceTestMints(10, 20, 50)
	mints[0].fire.EnrollmentEnd = time.Now().UTC().Add(-time.Minute)

	err := scheduleTiers(context.Background(), st, vs, auth, chain, mints)
	if err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	// Tier 1 skipped (no broadcast); tiers 2 and 3 broadcast with 5 then 6.
	want := []int64{5, 6}
	if !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v (a skipped tier must not consume the nonce)", chain.broadcastNonces, want)
	}
}

// A broadcast failure must NOT abort the batch, or one rejection costs the rest
// of the wave. The invariant: a pre-broadcast rejection consumes no nonce,
// therefore the wave continues with the SAME nonce and every later league still
// gets its shot.
func TestScheduleTiers_BroadcastFailureContinuesWithoutAdvancing(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	// Fail the SECOND broadcast: tier 1 mines (nonce 5, counter → 6), tier 2's
	// broadcast is rejected pre-mempool (nonce NOT consumed), so tier 3 must be
	// attempted and must reuse nonce 6.
	chain := &fakeLeagueChain{startNonce: 5, failBroadcastOn: 2}

	err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20, 50))
	if err == nil {
		t.Fatal("scheduleTiers returned nil; want the failed league reported in the aggregate error")
	}

	want := []int64{5, 6, 6}
	if !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v (tier 1 at 5, tier 2 at 6 failed, tier 3 RETRIES 6)", chain.broadcastNonces, want)
	}
}

// A WaitMined failure leaves the nonce state unknown — unlike a pre-broadcast
// rejection, the tx may still mine — so it must stop the wave rather than sign
// the rest against a nonce that could be about to become stale.
func TestScheduleTiers_MineFailureAbortsWave(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5, failMineOn: 2}

	err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20, 50))
	if err == nil {
		t.Fatal("scheduleTiers returned nil; want an indeterminate-nonce error to abort the wave")
	}

	want := []int64{5, 6}
	if !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v (tier 3 must NOT be attempted after an unknown nonce state)", chain.broadcastNonces, want)
	}
}

// The production failure mode: the node's view of the voucher nonce lags the
// contract, so the next league's eth_estimateGas reverts with InvalidNonce().
// scheduleTiers must wait for the node to catch up before broadcasting the
// next league.
func TestScheduleTiers_WaitsForNodeNonceToCatchUp(t *testing.T) {
	restore := shrinkNonceSync(t)
	defer restore()

	vs, auth := newNonceTestSigner(t)
	// nonceLag=2: after tier 1 mines, the node reports a stale nonce for two
	// reads before agreeing. The fake never rejects a broadcast, so the assertion
	// is on the polling itself.
	chain := &fakeLeagueChain{startNonce: 5, nonceLag: 2}

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	// 1 initial batch read + at least 2 polls to burn the lag + 1 agreeing read.
	if chain.nonceReads < 4 {
		t.Errorf("GetNonce called %d time(s); want >= 4 (the post-mine sync must poll until the node catches up)", chain.nonceReads)
	}
	if want := []int64{5, 6}; !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v", chain.broadcastNonces, want)
	}
}

// A node that never catches up must NOT cost us the league: the locally-tracked
// nonce is authoritative, so after the timeout we broadcast anyway.
func TestScheduleTiers_NonceSyncTimeoutStillBroadcasts(t *testing.T) {
	restore := shrinkNonceSync(t)
	defer restore()

	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5, nonceLag: 1_000_000} // never catches up

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	if want := []int64{5, 6}; !equalInt64s(chain.broadcastNonces, want) {
		t.Errorf("broadcast nonces = %v; want %v (a sync timeout must not skip the league)", chain.broadcastNonces, want)
	}
}

// shrinkNonceSync makes the post-mine nonce wait finish in milliseconds instead
// of seconds, and returns a func restoring the production values.
func shrinkNonceSync(t *testing.T) func() {
	t.Helper()
	oldTimeout, oldPoll := nonceSyncTimeout, nonceSyncPollInterval
	nonceSyncTimeout, nonceSyncPollInterval = 50*time.Millisecond, time.Millisecond
	return func() { nonceSyncTimeout, nonceSyncPollInterval = oldTimeout, oldPoll }
}

func equalInt64s(a, b []int64) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func (f *nonceFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }
