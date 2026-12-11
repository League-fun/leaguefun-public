package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
)

// captureSchedulerOutput swaps the process-wide slog default for a buffer-backed
// JSON handler for the duration of fn, returning everything logf/logErrorf wrote.
// Mirrors initLogging's handler shape so the captured lines are byte-compatible
// with production output. (prizepool_test.go's captureSchedulerLogs is the
// structured sibling; this one returns raw text.)
func captureSchedulerOutput(t *testing.T, fn func()) string {
	t.Helper()
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, logHandlerOptions())))
	t.Cleanup(func() { slog.SetDefault(prev) })
	fn()
	return buf.String()
}

// gatewayTestAddr is the (arbitrary) gateway contract address the fakes expect
// BalanceOf to be queried against.
var gatewayTestAddr = common.HexToAddress("0x0443Dc971f0c5d2E36687Bd17F9E546C9E64E97a")

// --- fakeSolvencyChain ------------------------------------------------------

// fakeSolvencyChain is a hermetic stand-in for solvencyChainViews. It records
// the pinned block of EVERY read (so a test can prove every eth_call was made at
// latest−confirmations), takes per-id / per-wallet injectable returns and errors,
// and — critically — exposes a TotalReferralOutstanding method that is NOT part
// of solvencyChainViews, purely so a test can assert the solvency check never
// reaches for it (a non-custody outstanding figure must not enter the invariant).
type fakeSolvencyChain struct {
	paymentToken    common.Address
	paymentTokenErr error
	referralPool    *big.Int
	referralPoolErr error

	leagues    map[uint64]gateway.IGatewayLeague
	leagueErrs map[uint64]error

	merkle map[uint64]gateway.IGatewayMerkleLeague

	claimables    map[common.Address]*big.Int
	claimableErrs map[common.Address]error

	blocks []int64 // every CallOpts.BlockNumber seen (-1 == nil/latest, a bug)

	getLeagueCalls                map[uint64]int
	totalReferralOutstandingCalls int
}

func (c *fakeSolvencyChain) record(opts *bind.CallOpts) {
	if opts != nil && opts.BlockNumber != nil {
		c.blocks = append(c.blocks, opts.BlockNumber.Int64())
		return
	}
	c.blocks = append(c.blocks, -1)
}

func (c *fakeSolvencyChain) PaymentToken(opts *bind.CallOpts) (common.Address, error) {
	c.record(opts)
	if c.paymentTokenErr != nil {
		return common.Address{}, c.paymentTokenErr
	}
	return c.paymentToken, nil
}

func (c *fakeSolvencyChain) ReferralPool(opts *bind.CallOpts) (*big.Int, error) {
	c.record(opts)
	if c.referralPoolErr != nil {
		return nil, c.referralPoolErr
	}
	return c.referralPool, nil
}

func (c *fakeSolvencyChain) GetLeague(opts *bind.CallOpts, leagueId *big.Int) (gateway.IGatewayLeague, error) {
	c.record(opts)
	id := leagueId.Uint64()
	if c.getLeagueCalls == nil {
		c.getLeagueCalls = map[uint64]int{}
	}
	c.getLeagueCalls[id]++
	if err := c.leagueErrs[id]; err != nil {
		return gateway.IGatewayLeague{}, err
	}
	return c.leagues[id], nil
}

func (c *fakeSolvencyChain) MerkleLeague(opts *bind.CallOpts, leagueId *big.Int) (gateway.IGatewayMerkleLeague, error) {
	c.record(opts)
	return c.merkle[leagueId.Uint64()], nil
}

func (c *fakeSolvencyChain) GetClaimable(opts *bind.CallOpts, player common.Address) (*big.Int, error) {
	c.record(opts)
	if err := c.claimableErrs[player]; err != nil {
		return nil, err
	}
	return c.claimables[player], nil
}

// TotalReferralOutstanding is deliberately OUTSIDE solvencyChainViews. It exists
// only so TestCheckSolvency_KnownReferralShortfall can prove the check never
// consulted it — the interface omitting it is the compile-time guarantee, this
// counter is the belt-and-suspenders runtime one.
func (c *fakeSolvencyChain) TotalReferralOutstanding(_ *bind.CallOpts) (*big.Int, error) {
	c.totalReferralOutstandingCalls++
	return big.NewInt(0), nil
}

// --- fakeTokenBalance -------------------------------------------------------

type fakeTokenBalance struct {
	balance *big.Int
	err     error
	blocks  []int64
	account common.Address // records the account BalanceOf was last asked for
}

func (t *fakeTokenBalance) BalanceOf(opts *bind.CallOpts, account common.Address) (*big.Int, error) {
	if opts != nil && opts.BlockNumber != nil {
		t.blocks = append(t.blocks, opts.BlockNumber.Int64())
	} else {
		t.blocks = append(t.blocks, -1)
	}
	t.account = account
	if t.err != nil {
		return nil, t.err
	}
	return t.balance, nil
}

// --- store fakes ------------------------------------------------------------

// solvencyLeagueRepo embeds the package fakeLeagueRepo (for the full LeagueRepo
// surface as panic stubs) and overrides only List, which the solvency enumeration
// calls with LeagueFilter{}.
type solvencyLeagueRepo struct {
	*fakeLeagueRepo
	leagues []models.League
	listErr error
}

func (r *solvencyLeagueRepo) List(_ context.Context, _ store.LeagueFilter, _ *models.User) ([]models.League, error) {
	if r.listErr != nil {
		return nil, r.listErr
	}
	return r.leagues, nil
}

type solvencyRewardRepo struct {
	*fakeRewardRepo
	wallets []string
	listErr error
}

func (r *solvencyRewardRepo) ListWalletsWithUnclaimedRewards(_ context.Context) ([]string, error) {
	if r.listErr != nil {
		return nil, r.listErr
	}
	return r.wallets, nil
}

type solvencyStore struct {
	*fakeStore
	lr *solvencyLeagueRepo
	rr *solvencyRewardRepo
}

func (s *solvencyStore) League() store.LeagueRepo { return s.lr }
func (s *solvencyStore) Reward() store.RewardRepo { return s.rr }

func newSolvencyStore(leagues []models.League, wallets []string) *solvencyStore {
	fs := newFakeStore()
	return &solvencyStore{
		fakeStore: fs,
		lr:        &solvencyLeagueRepo{fakeLeagueRepo: &fakeLeagueRepo{fs}, leagues: leagues},
		rr:        &solvencyRewardRepo{fakeRewardRepo: &fakeRewardRepo{fs}, wallets: wallets},
	}
}

// --- helpers ----------------------------------------------------------------

const (
	solvencyTestLatest        = uint64(1000)
	solvencyTestConfirmations = uint64(5)
	solvencyTestPinnedBlock   = int64(995) // latest − confirmations
)

func solvencyLeague(contractID uint64) models.League {
	id := contractID
	return models.League{ID: uuid.New(), ContractLeagueID: &id}
}

func activeLeague(contractID uint64, prizepool int64) gateway.IGatewayLeague {
	return gateway.IGatewayLeague{
		Id:        new(big.Int).SetUint64(contractID),
		Prizepool: big.NewInt(prizepool),
		Status:    solvencyLeagueStatusActive,
	}
}

func distributedLeague(contractID uint64, prizepool int64) gateway.IGatewayLeague {
	lg := activeLeague(contractID, prizepool)
	lg.Status = 1 // DISTRIBUTED
	return lg
}

// solvencyTestDeps wires the fakes into a solvencyDeps at the standard pinned
// block. Individual tests mutate the returned struct's seams where they need to
// force a chain-head or token-bind failure.
func solvencyTestDeps(chain *fakeSolvencyChain, token *fakeTokenBalance) solvencyDeps {
	return solvencyDeps{
		chain:         chain,
		gatewayAddr:   gatewayTestAddr,
		confirmations: solvencyTestConfirmations,
		latestBlock:   func(context.Context) (uint64, error) { return solvencyTestLatest, nil },
		newTokenView:  func(common.Address) (tokenBalanceView, error) { return token, nil },
	}
}

// run is for a check that completes, with or without a deficit: it fails the
// test when checkSolvency returns an error. A deficit is not a failed run.
func run(t *testing.T, s store.Store, deps solvencyDeps) string {
	t.Helper()
	out, err := runErr(t, s, deps)
	if err != nil {
		t.Errorf("checkSolvency returned %v; a completed check must return nil", err)
	}
	return out
}

// runErr is for a check that aborts. The caller asserts the error.
func runErr(t *testing.T, s store.Store, deps solvencyDeps) (string, error) {
	t.Helper()
	var err error
	out := captureSchedulerOutput(t, func() {
		err = checkSolvency(context.Background(), s, deps)
	})
	return out, err
}

// requireAbortError checks that an aborted check returns an error that carries
// the WARN line's text, so the cron monitor records the same cause.
func requireAbortError(t *testing.T, out string, err error) {
	t.Helper()
	if err == nil {
		t.Fatalf("an aborted solvency check must return an error, got nil; output: %s", out)
	}
	if !strings.Contains(err.Error(), "solvency check aborted") || !strings.Contains(out, err.Error()) {
		t.Errorf("error %q must match the WARN line, got output: %s", err, out)
	}
}

// --- 1. solvent → OK, no alert ---------------------------------------------

func TestCheckSolvency_Solvent(t *testing.T) {
	w := common.HexToAddress("0x00000000000000000000000000000000000000A1")
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(100),
		leagues:      map[uint64]gateway.IGatewayLeague{7: activeLeague(7, 300)},
		claimables:   map[common.Address]*big.Int{w: big.NewInt(50)},
	}
	// obligations = 300 + 50 + 100 = 450; balance 500 → surplus 50.
	token := &fakeTokenBalance{balance: big.NewInt(500)}
	s := newSolvencyStore([]models.League{solvencyLeague(7)}, []string{w.Hex()})

	out := run(t, s, solvencyTestDeps(chain, token))

	if strings.Contains(out, "ALERT") {
		t.Errorf("solvent scenario must not ALERT, got: %s", out)
	}
	if !strings.Contains(out, "solvency: OK") || !strings.Contains(out, "surplus=50") {
		t.Errorf("expected OK line with surplus=50, got: %s", out)
	}
	if token.account != gatewayTestAddr {
		t.Errorf("balance queried for %s, want gateway %s", token.account.Hex(), gatewayTestAddr.Hex())
	}
}

// --- 2. insolvent by exactly 1 unit → one ALERT with correct deficit -------

func TestCheckSolvency_InsolventByOne(t *testing.T) {
	w := common.HexToAddress("0x00000000000000000000000000000000000000A2")
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(100),
		leagues:      map[uint64]gateway.IGatewayLeague{7: activeLeague(7, 300)},
		claimables:   map[common.Address]*big.Int{w: big.NewInt(50)},
	}
	// obligations = 450; balance 449 → deficit 1.
	token := &fakeTokenBalance{balance: big.NewInt(449)}
	s := newSolvencyStore([]models.League{solvencyLeague(7)}, []string{w.Hex()})

	out := run(t, s, solvencyTestDeps(chain, token))

	if !strings.Contains(out, "ALERT") || !strings.Contains(out, "VIOLATED") {
		t.Errorf("expected a SOLVENCY ALERT, got: %s", out)
	}
	if !strings.Contains(out, "deficit=1") {
		t.Errorf("expected deficit=1, got: %s", out)
	}
	if !strings.Contains(out, "manual") {
		t.Errorf("alert must instruct manual reconciliation, got: %s", out)
	}
	if strings.Contains(out, "solvency: OK") {
		t.Errorf("must not also print OK, got: %s", out)
	}
	if n := strings.Count(out, "ALERT"); n != 1 {
		t.Errorf("expected exactly ONE alert line, got %d: %s", n, out)
	}
}

// --- 3. dust surplus (balance == obligations) → no alert -------------------

func TestCheckSolvency_DustSurplusExactCover(t *testing.T) {
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(1),
		leagues:      map[uint64]gateway.IGatewayLeague{7: activeLeague(7, 1)},
		claimables:   map[common.Address]*big.Int{},
	}
	// obligations = 1 + 0 + 1 = 2; balance exactly 2 → surplus 0, no alert.
	token := &fakeTokenBalance{balance: big.NewInt(2)}
	s := newSolvencyStore([]models.League{solvencyLeague(7)}, nil)

	out := run(t, s, solvencyTestDeps(chain, token))

	if strings.Contains(out, "ALERT") {
		t.Errorf("exact-cover must not ALERT (tolerance 0 alerts only on a true deficit), got: %s", out)
	}
	if !strings.Contains(out, "solvency: OK") || !strings.Contains(out, "surplus=0") {
		t.Errorf("expected OK with surplus=0, got: %s", out)
	}
}

// --- 4. known referral shortfall → NO alert, TotalReferralOutstanding unread -

func TestCheckSolvency_KnownReferralShortfall(t *testing.T) {
	// The pool is fully funded and the balance covers it; a hypothetical
	// outstanding-referral figure above the pool is not custody money and must
	// NOT enter this invariant (the Gateway funds referral shares atomically, so
	// the fake's extra view exists purely to prove the check never reads it).
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(100), // funded pool the gateway custodies
		leagues:      map[uint64]gateway.IGatewayLeague{},
		claimables:   map[common.Address]*big.Int{},
	}
	// obligations = referralPool 100; balance 100 → no deficit.
	token := &fakeTokenBalance{balance: big.NewInt(100)}
	s := newSolvencyStore(nil, nil)

	out := run(t, s, solvencyTestDeps(chain, token))

	if strings.Contains(out, "ALERT") {
		t.Errorf("a funded pool must not ALERT even with referral debt above it, got: %s", out)
	}
	if chain.totalReferralOutstandingCalls != 0 {
		t.Errorf("TotalReferralOutstanding must NEVER be consulted by the solvency check, got %d calls", chain.totalReferralOutstandingCalls)
	}
}

// --- 5. mid-flight distribution (Status != Active) → prizepool excluded -----

func TestCheckSolvency_MidDistributionNoDoubleCount(t *testing.T) {
	w := common.HexToAddress("0x00000000000000000000000000000000000000A5")
	// League 7 has distributed: on-chain Status=1, prizepool STILL nonzero (300),
	// and its claimable is now credited to the wallet (300). Counting BOTH would
	// be a 300 double-count → a false 300 deficit. Status gating excludes the
	// prizepool, so only the claimable counts.
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{7: distributedLeague(7, 300)},
		claimables:   map[common.Address]*big.Int{w: big.NewInt(300)},
	}
	// obligations should be claimable 300 only; balance 300 → no alert.
	token := &fakeTokenBalance{balance: big.NewInt(300)}
	s := newSolvencyStore([]models.League{solvencyLeague(7)}, []string{w.Hex()})

	out := run(t, s, solvencyTestDeps(chain, token))

	if strings.Contains(out, "ALERT") {
		t.Errorf("distributed prizepool must be excluded (no double-count), got: %s", out)
	}
	if !strings.Contains(out, "prizepools=0") {
		t.Errorf("expected prizepools=0 (distributed league excluded), got: %s", out)
	}
	if !strings.Contains(out, "claimables=300") {
		t.Errorf("expected claimables=300, got: %s", out)
	}
}

// --- 6. duplicate ContractLeagueID → getLeague called exactly once ----------

func TestCheckSolvency_DuplicateContractIDReadOnce(t *testing.T) {
	// Three DB rows share contract id 7 (the CODE-03 duplicate shape). Without
	// dedupe the prizepool would be counted three times → a false 600 over-count.
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{7: activeLeague(7, 300)},
		claimables:   map[common.Address]*big.Int{},
	}
	token := &fakeTokenBalance{balance: big.NewInt(300)} // covers a SINGLE prizepool only
	s := newSolvencyStore([]models.League{solvencyLeague(7), solvencyLeague(7), solvencyLeague(7)}, nil)

	out := run(t, s, solvencyTestDeps(chain, token))

	if got := chain.getLeagueCalls[7]; got != 1 {
		t.Errorf("getLeague(7) called %d times, want exactly 1 (deduped by contract id)", got)
	}
	if strings.Contains(out, "ALERT") {
		t.Errorf("dedupe must prevent a triple-count false alarm, got: %s", out)
	}
	if !strings.Contains(out, "prizepools=300") {
		t.Errorf("expected prizepools=300 (counted once), got: %s", out)
	}
}

// --- 7. core read fails → WARN abort, no ALERT / no OK ----------------------

func TestCheckSolvency_CoreReadFailsAborts(t *testing.T) {
	cases := []struct {
		name      string
		mutClient func(*fakeSolvencyChain)
		mutToken  func(*fakeTokenBalance)
		mutDeps   func(*solvencyDeps)
	}{
		{name: "chain head", mutDeps: func(d *solvencyDeps) {
			d.latestBlock = func(context.Context) (uint64, error) { return 0, errors.New("rpc down") }
		}},
		{name: "payment token", mutClient: func(c *fakeSolvencyChain) { c.paymentTokenErr = errors.New("boom") }},
		{name: "token bind", mutDeps: func(d *solvencyDeps) {
			d.newTokenView = func(common.Address) (tokenBalanceView, error) { return nil, errors.New("bind failed") }
		}},
		{name: "balance", mutToken: func(t *fakeTokenBalance) { t.err = errors.New("balance rpc failed") }},
		{name: "referral pool", mutClient: func(c *fakeSolvencyChain) { c.referralPoolErr = errors.New("pool rpc failed") }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			chain := &fakeSolvencyChain{referralPool: big.NewInt(0), leagues: map[uint64]gateway.IGatewayLeague{}}
			token := &fakeTokenBalance{balance: big.NewInt(100)}
			if tc.mutClient != nil {
				tc.mutClient(chain)
			}
			if tc.mutToken != nil {
				tc.mutToken(token)
			}
			deps := solvencyTestDeps(chain, token)
			if tc.mutDeps != nil {
				tc.mutDeps(&deps)
			}
			s := newSolvencyStore(nil, nil)

			out, err := runErr(t, s, deps)

			requireAbortError(t, out, err)
			if !strings.Contains(out, "WARN") {
				t.Errorf("%s: expected WARN abort, got: %s", tc.name, out)
			}
			if strings.Contains(out, "ALERT") {
				t.Errorf("%s: must not ALERT on partial data, got: %s", tc.name, out)
			}
			if strings.Contains(out, "solvency: OK") {
				t.Errorf("%s: must not print OK after a core-read abort, got: %s", tc.name, out)
			}
		})
	}
}

// --- 7b. enumeration (DB) fails → WARN abort, no ALERT / no OK --------------

func TestCheckSolvency_EnumerationFailsAborts(t *testing.T) {
	base := func() (*fakeSolvencyChain, *fakeTokenBalance) {
		return &fakeSolvencyChain{referralPool: big.NewInt(0), leagues: map[uint64]gateway.IGatewayLeague{}},
			&fakeTokenBalance{balance: big.NewInt(100)}
	}

	t.Run("wallets", func(t *testing.T) {
		chain, token := base()
		s := newSolvencyStore(nil, nil)
		s.rr.listErr = errors.New("db: list wallets failed")
		out, err := runErr(t, s, solvencyTestDeps(chain, token))
		requireAbortError(t, out, err)
		if !strings.Contains(out, "WARN") || strings.Contains(out, "ALERT") || strings.Contains(out, "solvency: OK") {
			t.Errorf("wallet enumeration failure must WARN-abort without ALERT/OK, got: %s", out)
		}
	})

	t.Run("leagues", func(t *testing.T) {
		chain, token := base()
		s := newSolvencyStore(nil, nil)
		s.lr.listErr = errors.New("db: list leagues failed")
		out, err := runErr(t, s, solvencyTestDeps(chain, token))
		requireAbortError(t, out, err)
		if !strings.Contains(out, "WARN") || strings.Contains(out, "ALERT") || strings.Contains(out, "solvency: OK") {
			t.Errorf("league enumeration failure must WARN-abort without ALERT/OK, got: %s", out)
		}
	})
}

// --- 8. per-wallet read fails → skip + count, still asserts on lower bound ---

func TestCheckSolvency_PerWalletReadSkipsAndCounts(t *testing.T) {
	good := common.HexToAddress("0x00000000000000000000000000000000000000B1")
	bad := common.HexToAddress("0x00000000000000000000000000000000000000B2")
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{},
		claimables:   map[common.Address]*big.Int{good: big.NewInt(1000)},
		claimableErrs: map[common.Address]error{
			bad: errors.New("getClaimable rpc failed"),
		},
	}
	// Only `good` (1000) is priced; `bad` is skipped. obligations lower-bound =
	// 1000. balance 900 < 1000 → still a real deficit; assert fires on the
	// partial RHS and reports the skip count.
	token := &fakeTokenBalance{balance: big.NewInt(900)}
	s := newSolvencyStore(nil, []string{good.Hex(), bad.Hex()})

	out := run(t, s, solvencyTestDeps(chain, token))

	if !strings.Contains(out, "ALERT") {
		t.Errorf("a deficit against the lower-bound RHS must still ALERT, got: %s", out)
	}
	if !strings.Contains(out, "deficit=100") {
		t.Errorf("expected deficit=100 against the partial RHS, got: %s", out)
	}
	if !strings.Contains(out, "1 wallet(s)") {
		t.Errorf("expected the skipped-wallet count in the alert, got: %s", out)
	}
}

// --- 8b. per-league read fails → skip + count, OK on the lower bound --------

func TestCheckSolvency_PerLeagueReadSkipsAndCounts(t *testing.T) {
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{7: activeLeague(7, 200)},
		leagueErrs:   map[uint64]error{9: errors.New("getLeague(9) rpc failed")},
		claimables:   map[common.Address]*big.Int{},
	}
	// League 9 is skipped, so prizepools lower-bound = 200. balance 200 covers it
	// → OK, and the skip count is surfaced.
	token := &fakeTokenBalance{balance: big.NewInt(200)}
	s := newSolvencyStore([]models.League{solvencyLeague(7), solvencyLeague(9)}, nil)

	out := run(t, s, solvencyTestDeps(chain, token))

	if strings.Contains(out, "ALERT") {
		t.Errorf("balance covering the lower-bound RHS must not ALERT, got: %s", out)
	}
	if !strings.Contains(out, "1 league(s)") {
		t.Errorf("expected the skipped-league count, got: %s", out)
	}
	if !strings.Contains(out, "prizepools=200") {
		t.Errorf("expected prizepools=200 (only the readable league), got: %s", out)
	}
}

// --- 9. block pinning: every read pinned to latest − confirmations ----------

func TestCheckSolvency_PinsEveryReadToConfirmationBlock(t *testing.T) {
	w := common.HexToAddress("0x00000000000000000000000000000000000000C1")
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{7: activeLeague(7, 10)},
		claimables:   map[common.Address]*big.Int{w: big.NewInt(5)},
	}
	token := &fakeTokenBalance{balance: big.NewInt(1000)}
	s := newSolvencyStore([]models.League{solvencyLeague(7)}, []string{w.Hex()})

	out := run(t, s, solvencyTestDeps(chain, token))

	if !strings.Contains(out, "at block 995") {
		t.Errorf("expected the pinned block 995 in the log line, got: %s", out)
	}
	if len(chain.blocks) == 0 {
		t.Fatalf("expected chain reads to be recorded")
	}
	for i, b := range chain.blocks {
		if b != solvencyTestPinnedBlock {
			t.Errorf("chain read #%d pinned to block %d, want %d (nil/latest is a bug)", i, b, solvencyTestPinnedBlock)
		}
	}
	if len(token.blocks) == 0 {
		t.Fatalf("expected a token BalanceOf read to be recorded")
	}
	for i, b := range token.blocks {
		if b != solvencyTestPinnedBlock {
			t.Errorf("token read #%d pinned to block %d, want %d", i, b, solvencyTestPinnedBlock)
		}
	}
}

// --- shallow chain head (latest < confirmations) → WARN abort ---------------

func TestCheckSolvency_ShallowChainAborts(t *testing.T) {
	chain := &fakeSolvencyChain{referralPool: big.NewInt(0), leagues: map[uint64]gateway.IGatewayLeague{}}
	token := &fakeTokenBalance{balance: big.NewInt(100)}
	deps := solvencyTestDeps(chain, token)
	deps.latestBlock = func(context.Context) (uint64, error) { return 3, nil } // < confirmations (5)
	s := newSolvencyStore(nil, nil)

	out, err := runErr(t, s, deps)

	requireAbortError(t, out, err)
	if !strings.Contains(out, "WARN") || !strings.Contains(out, "shallower") {
		t.Errorf("a chain head shallower than the confirmation depth must WARN-abort, got: %s", out)
	}
	if strings.Contains(out, "ALERT") || strings.Contains(out, "solvency: OK") {
		t.Errorf("must not ALERT/OK when it cannot pin a confirmations-deep block, got: %s", out)
	}
	if len(chain.blocks) != 0 {
		t.Errorf("must not issue any pinned read when block pinning is impossible, got %d", len(chain.blocks))
	}
}

// --- nil balance from a "successful" read → WARN abort (defensive) ----------

func TestCheckSolvency_NilBalanceAborts(t *testing.T) {
	chain := &fakeSolvencyChain{referralPool: big.NewInt(10), leagues: map[uint64]gateway.IGatewayLeague{}}
	token := &fakeTokenBalance{balance: nil} // successful call, nil value
	s := newSolvencyStore(nil, nil)

	out, err := runErr(t, s, solvencyTestDeps(chain, token))

	requireAbortError(t, out, err)
	if !strings.Contains(out, "WARN") {
		t.Errorf("a nil balance must WARN-abort rather than panic, got: %s", out)
	}
	if strings.Contains(out, "ALERT") || strings.Contains(out, "solvency: OK") {
		t.Errorf("must not ALERT/OK on a nil balance, got: %s", out)
	}
}

// An aborted check returns an error that wraps the RPC cause, so the reconcile
// cron monitor records a failed run. The WARN line keeps its text.
func TestCheckSolvency_RPCOutageReturnsTheCause(t *testing.T) {
	chain := &fakeSolvencyChain{referralPool: big.NewInt(0), leagues: map[uint64]gateway.IGatewayLeague{}}
	token := &fakeTokenBalance{balance: big.NewInt(100)}
	deps := solvencyTestDeps(chain, token)
	rpcErr := errors.New("429 Too Many Requests")
	deps.latestBlock = func(context.Context) (uint64, error) { return 0, rpcErr }

	out, err := runErr(t, newSolvencyStore(nil, nil), deps)

	if !errors.Is(err, rpcErr) {
		t.Fatalf("checkSolvency returned %v; want an error that wraps the RPC error", err)
	}
	if !strings.Contains(out, "WARN: solvency check aborted: read chain head failed: 429 Too Many Requests") {
		t.Errorf("the WARN line changed, got: %s", out)
	}
}

// --- prod adapter wiring: solvencyDepsFrom + its newTokenView closure --------

func TestSolvencyDepsFrom_WiresReadOnlySeams(t *testing.T) {
	gw := &gateway.Client{Address: gatewayTestAddr}
	deps := solvencyDepsFrom(gw, solvencyTestConfirmations)

	if deps.confirmations != solvencyTestConfirmations {
		t.Errorf("confirmations = %d, want %d", deps.confirmations, solvencyTestConfirmations)
	}
	if deps.gatewayAddr != gatewayTestAddr {
		t.Errorf("gatewayAddr = %s, want %s", deps.gatewayAddr.Hex(), gatewayTestAddr.Hex())
	}
	if deps.latestBlock == nil || deps.newTokenView == nil {
		t.Fatal("latestBlock/newTokenView seams must be wired")
	}
	// The token binding is constructed lazily (no RPC at construction), so the
	// closure resolves to a real read-only *gateway.ERC20 view.
	tv, err := deps.newTokenView(common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"))
	if err != nil {
		t.Fatalf("newTokenView: %v", err)
	}
	if tv == nil {
		t.Fatal("newTokenView must return a non-nil tokenBalanceView")
	}
}

// --- 10. type-level money safety: the view interfaces carry no transactor ----

// The var _ assertions in solvency.go already prove the production bindings
// satisfy the read-only interfaces at compile time. This test is the runtime
// companion: a value typed purely as the injected seams cannot be asserted back
// to any transactor, so the check provably cannot move funds.
func TestCheckSolvency_ViewsAreReadOnly(t *testing.T) {
	var chain solvencyChainViews = &fakeSolvencyChain{}
	if _, ok := chain.(interface {
		Distribute(*bind.TransactOpts, *big.Int, []common.Address, []*big.Int) (interface{}, error)
	}); ok {
		t.Fatal("solvencyChainViews must expose no Distribute transactor")
	}

	var token tokenBalanceView = &fakeTokenBalance{}
	if _, ok := token.(interface {
		Transfer(*bind.TransactOpts, common.Address, *big.Int) (interface{}, error)
	}); ok {
		t.Fatal("tokenBalanceView must expose no Transfer transactor")
	}

	// Also assert the concrete production bindings are accepted as these
	// read-only seams (mirrors the file-level var _ proof).
	var _ solvencyChainViews = (*gateway.Gateway)(nil)
	var _ tokenBalanceView = (*gateway.ERC20)(nil)
}

// --- Merkle leagues -----------------------------------------------------------

func merkleSolvencyLeague(contractID uint64) models.League {
	lg := solvencyLeague(contractID)
	mode := models.SettlementModeMerkle
	lg.SettlementMode = &mode
	return lg
}

// A cancelled Merkle league keeps its pool until the refund list is published,
// and a published list owes its unpaid total. Both are obligations.
func TestCheckSolvency_CountsMerkleEscrowAndUnpaidLists(t *testing.T) {
	cancelled := activeLeague(8, 100)
	cancelled.Status = leagueStatusCancelled
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{8: cancelled, 9: distributedLeague(9, 0)},
		merkle: map[uint64]gateway.IGatewayMerkleLeague{
			8: {Total: big.NewInt(0), Paid: big.NewInt(0)},
			9: {Settled: true, Total: big.NewInt(70), Paid: big.NewInt(20)},
		},
	}
	// obligations = 100 escrowed + 50 unpaid = 150; balance 149.
	token := &fakeTokenBalance{balance: big.NewInt(149)}
	s := newSolvencyStore([]models.League{merkleSolvencyLeague(8), merkleSolvencyLeague(9)}, nil)

	out := run(t, s, solvencyTestDeps(chain, token))
	if !strings.Contains(out, "ALERT") || !strings.Contains(out, "merkle=150") || !strings.Contains(out, "deficit=1") {
		t.Fatalf("expected an ALERT for merkle=150 deficit=1, got: %s", out)
	}
}

// A published refund list of a cancelled league owes its unpaid total, not
// its pool: the publish released the rest.
func TestCheckSolvency_PublishedRefundListCountsOnlyItsTotal(t *testing.T) {
	cancelled := activeLeague(8, 100)
	cancelled.Status = leagueStatusCancelled
	chain := &fakeSolvencyChain{
		referralPool: big.NewInt(0),
		leagues:      map[uint64]gateway.IGatewayLeague{8: cancelled},
		merkle:       map[uint64]gateway.IGatewayMerkleLeague{8: {Settled: true, Total: big.NewInt(60), Paid: big.NewInt(0)}},
	}
	token := &fakeTokenBalance{balance: big.NewInt(60)}
	s := newSolvencyStore([]models.League{merkleSolvencyLeague(8)}, nil)

	out := run(t, s, solvencyTestDeps(chain, token))
	if !strings.Contains(out, "solvency: OK") || !strings.Contains(out, "merkle=60") {
		t.Fatalf("expected OK with merkle=60, got: %s", out)
	}
}
