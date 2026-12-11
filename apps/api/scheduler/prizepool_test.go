package main

import (
	"context"
	"errors"
	"log/slog"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
)

// --- claimable reconcile proxy-lineage partitioning ---------------------------
//
// The failure these tests lock down: `_claimables` lives in PROXY storage, so
// after a proxy swap reconcileClaimable compares pre-swap DB debt against a
// brand-new EMPTY mapping — a per-wallet "DRIFT … manual review required"
// ERROR every tick, for every debtor wallet, forever, with no acknowledgement
// state. The DB is substantively RIGHT; only the comparison target is wrong.
//
// Two properties must hold simultaneously:
//
//  1. pre-swap rows are recognised and collapsed into ONE aggregate WARN, and
//  2. SAME-proxy drift keeps its original loud per-wallet ERROR — that line is the
//     only alarm guarding real money on mainnet and must not be dulled.

// fakeClaimableReader is a claimableReader over an in-memory wallet →
// getClaimable(wallet) map, so the real reconcile logic runs with no RPC. A wallet
// absent from the map reads 0 — exactly what a freshly-swapped proxy returns for
// every pre-swap debtor, which is the whole bug.
type fakeClaimableReader struct {
	claimable map[string]*big.Int // lowercase wallet hex -> on-chain claimable
	calls     []string            // lowercase wallets actually queried, in order
	failFor   map[string]bool     // wallets whose eth_call should error
}

// lc is the lowercase hex form of an address — the shape both
// ListWalletsWithUnclaimedRewards and every reconcile log line use.
func lc(a common.Address) string { return strings.ToLower(a.Hex()) }

func newFakeClaimableReader() *fakeClaimableReader {
	return &fakeClaimableReader{claimable: map[string]*big.Int{}, failFor: map[string]bool{}}
}

func (f *fakeClaimableReader) set(wallet common.Address, amount uint64) {
	f.claimable[strings.ToLower(wallet.Hex())] = new(big.Int).SetUint64(amount)
}

func (f *fakeClaimableReader) GetClaimable(_ *bind.CallOpts, player common.Address) (*big.Int, error) {
	key := strings.ToLower(player.Hex())
	f.calls = append(f.calls, key)
	if f.failFor[key] {
		return nil, errors.New("fakeClaimableReader: simulated RPC failure")
	}
	if v, ok := f.claimable[key]; ok {
		return new(big.Int).Set(v), nil
	}
	return new(big.Int), nil // swapped-proxy default: nothing owed on this proxy
}

func (f *fakeClaimableReader) queried(wallet common.Address) bool {
	key := strings.ToLower(wallet.Hex())
	for _, c := range f.calls {
		if c == key {
			return true
		}
	}
	return false
}

// --- log capture -------------------------------------------------------------

// capturedLog is one slog record emitted during a captured section.
type capturedLog struct {
	level slog.Level
	msg   string
}

// captureSchedulerLogs redirects the process-wide slog default (which logf /
// logErrorf write through) into an in-memory sink for the duration of one test,
// restoring the previous default afterwards. Returns an accessor because the
// scheduler's log helpers are package-level free functions, so there is no
// narrower seam to inject.
func captureSchedulerLogs(t *testing.T) func() []capturedLog {
	t.Helper()
	prev := slog.Default()
	t.Cleanup(func() { slog.SetDefault(prev) })
	sink := &sliceHandler{}
	slog.SetDefault(slog.New(sink))
	return func() []capturedLog { return sink.records }
}

type sliceHandler struct{ records []capturedLog }

func (h *sliceHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *sliceHandler) Handle(_ context.Context, r slog.Record) error {
	h.records = append(h.records, capturedLog{level: r.Level, msg: r.Message})
	return nil
}
func (h *sliceHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *sliceHandler) WithGroup(string) slog.Handler      { return h }

// driftErrors returns every per-wallet money-correctness ERROR emitted.
func driftErrors(logs []capturedLog) []string {
	return matching(logs, "ERROR: claimable reconcile DRIFT")
}

// strandedWarns returns every aggregate pre-swap WARN emitted (there must be at
// most ONE per tick).
func strandedWarns(logs []capturedLog) []string {
	var out []string
	for _, l := range logs {
		if strings.HasPrefix(l.msg, "WARN: claimable reconcile:") && strings.Contains(l.msg, "stranded") {
			out = append(out, l.msg)
		}
	}
	return out
}

func matching(logs []capturedLog, prefix string) []string {
	var out []string
	for _, l := range logs {
		if strings.HasPrefix(l.msg, prefix) {
			out = append(out, l.msg)
		}
	}
	return out
}

// assertLevel checks every record whose message starts with prefix was emitted at
// want. The drift ERRORs go through logErrorf so an operator can filter on
// level, and so the Error forwarder reports them to Sentry. The stranded WARN
// is Info because it reports to Sentry through its own fingerprinted capture.
func assertLevel(t *testing.T, logs []capturedLog, prefix string, want slog.Level) {
	t.Helper()
	found := false
	for _, l := range logs {
		if !strings.HasPrefix(l.msg, prefix) {
			continue
		}
		found = true
		if l.level != want {
			t.Errorf("log %q emitted at level %s, want %s", l.msg, l.level, want)
		}
	}
	if !found {
		t.Errorf("no log line with prefix %q was emitted", prefix)
	}
}

// --- seeding -----------------------------------------------------------------

// seedRewardOn appends one unclaimed league_rewards row for wallet, attributed to
// the given Gateway proxy. A nil gateway means NULL gateway_address (a row written
// before the column existed).
func seedRewardOn(fs *fakeStore, wallet common.Address, amount uint64, gateway *common.Address) {
	block := uint64(1000)
	var gwHex *string
	if gateway != nil {
		h := strings.ToLower(gateway.Hex())
		gwHex = &h
	}
	fs.rewards = append(fs.rewards, models.LeagueReward{
		LeagueID:       models.LeagueID(uuid.New()),
		UserID:         "did:privy:test",
		WalletAddress:  wallet.Hex(),
		AmountBps:      10000,
		AmountUSDT:     new(big.Int).SetUint64(amount).String(),
		Claimed:        false,
		BlockNumber:    &block,
		GatewayAddress: gwHex,
	})
}

// --- tests -------------------------------------------------------------------

// TestReconcileClaimable_ExactMatch_SameProxy — the clean steady state: DB debt on
// the CURRENT proxy equals getClaimable(). Zero drift, zero alarms.
func TestReconcileClaimable_ExactMatch_SameProxy(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	wallet := common.HexToAddress("0x5c2f2Cc00da19C69D6877df89954C1F554565147")
	seedRewardOn(fs, wallet, 22_800_000, &testCurrentProxy)
	seedRewardOn(fs, wallet, 13_360_800, &testCurrentProxy)

	reader := newFakeClaimableReader()
	reader.set(wallet, 36_160_800)

	reconcileClaimableTwice(fs, reader)

	if got := driftErrors(logs()); len(got) != 0 {
		t.Errorf("exact same-proxy match produced %d DRIFT ERROR(s): %v", len(got), got)
	}
	if got := strandedWarns(logs()); len(got) != 0 {
		t.Errorf("exact same-proxy match produced %d stranded WARN(s): %v", len(got), got)
	}
	if !reader.queried(wallet) {
		t.Errorf("current-proxy wallet was not compared against chain at all")
	}
}

// TestReconcileClaimable_Mismatch_SameProxy_StaysLoudPerWallet locks in the
// same-proxy behavior. Same-proxy disagreement is a real money-correctness gap
// (a reorged-out Claimed/PrizeDistributed), and the lineage partition must not
// soften it: one ERROR per affected wallet, naming both totals.
func TestReconcileClaimable_Mismatch_SameProxy_StaysLoudPerWallet(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	walletA := common.HexToAddress("0x5c2f2Cc00da19C69D6877df89954C1F554565147")
	walletB := common.HexToAddress("0x4317ce7F342Fb186B56A6fa0582748C732C3Dc54")
	seedRewardOn(fs, walletA, 36_160_800, &testCurrentProxy)
	seedRewardOn(fs, walletB, 28_500_000, &testCurrentProxy)

	reader := newFakeClaimableReader()
	reader.set(walletA, 36_160_799) // off by one unit
	reader.set(walletB, 0)          // chain says nothing owed

	reconcileClaimableTwice(fs, reader)

	got := driftErrors(logs())
	if len(got) != 2 {
		t.Fatalf("same-proxy mismatch produced %d DRIFT ERROR(s), want exactly 1 per wallet (2): %v", len(got), got)
	}
	// The reconcile iterates the DISTINCT LOWERCASED wallet set, so log lines
	// carry lowercase addresses.
	joined := strings.Join(got, "\n")
	for _, w := range []common.Address{walletA, walletB} {
		if !strings.Contains(joined, lc(w)) {
			t.Errorf("DRIFT ERRORs do not name wallet %s:\n%s", lc(w), joined)
		}
	}
	if !strings.Contains(joined, "db_unclaimed=36160800") || !strings.Contains(joined, "on_chain_claimable=36160799") {
		t.Errorf("DRIFT ERROR lost its db/chain totals:\n%s", joined)
	}
	assertLevel(t, logs(), "ERROR: claimable reconcile DRIFT", slog.LevelError)
	if n := len(strandedWarns(logs())); n != 0 {
		t.Errorf("same-proxy mismatch must not be reported as stranded, got %d WARN(s)", n)
	}
}

// TestReconcileClaimable_PreSwapRows_OneAggregateWarn is the core assertion:
// rows stamped with a RETIRED proxy produce ZERO per-wallet ERRORs and EXACTLY ONE
// aggregate WARN carrying the correct wallet count and summed total — and the
// fully-stranded wallets are not even queried on chain.
func TestReconcileClaimable_PreSwapRows_OneAggregateWarn(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	wallets := []common.Address{
		common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810"),
		common.HexToAddress("0x5c2f2Cc00da19C69D6877df89954C1F554565147"),
		common.HexToAddress("0x4317ce7F342Fb186B56A6fa0582748C732C3Dc54"),
	}
	amounts := []uint64{65_196_600, 36_160_800, 28_500_000}
	var wantTotal uint64
	for i, w := range wallets {
		seedRewardOn(fs, w, amounts[i], &testRetiredProxy)
		wantTotal += amounts[i]
	}

	reader := newFakeClaimableReader() // every wallet reads 0 — the swapped-proxy reality

	reconcileClaimableVia(context.Background(), fs, reader, nil)

	if got := driftErrors(logs()); len(got) != 0 {
		t.Fatalf("pre-swap rows produced %d DRIFT ERROR(s), want 0 — this IS issue #301: %v", len(got), got)
	}
	warns := strandedWarns(logs())
	if len(warns) != 1 {
		t.Fatalf("pre-swap rows produced %d aggregate WARN(s), want exactly 1 per tick: %v", len(warns), warns)
	}
	if !strings.Contains(warns[0], "3 wallet(s)") {
		t.Errorf("aggregate WARN wallet count wrong, want 3: %s", warns[0])
	}
	if !strings.Contains(warns[0], new(big.Int).SetUint64(wantTotal).String()) {
		t.Errorf("aggregate WARN total wrong, want %d: %s", wantTotal, warns[0])
	}
	if len(reader.calls) != 0 {
		t.Errorf("fully-stranded wallets must skip their getClaimable eth_call, got %d call(s): %v", len(reader.calls), reader.calls)
	}
}

// TestReconcileClaimable_MixedDriftAndStranded — a wallet owed money on BOTH
// proxies. The retired share must not contaminate the on-chain comparison (or
// every mixed wallet would false-positive), and both conditions must be reported
// INDEPENDENTLY: the same-proxy gap loudly per wallet, the pre-swap debt once in
// aggregate.
func TestReconcileClaimable_MixedDriftAndStranded(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	// mixed: 10,000,000 stranded on the old proxy + 5,000,000 live on the new one
	mixed := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	seedRewardOn(fs, mixed, 10_000_000, &testRetiredProxy)
	seedRewardOn(fs, mixed, 5_000_000, &testCurrentProxy)
	// clean current-proxy wallet — must stay silent
	clean := common.HexToAddress("0x01EefD2C7937E8e5DD1298B7B6e055eC8a300c62")
	seedRewardOn(fs, clean, 7_000_000, &testCurrentProxy)

	reader := newFakeClaimableReader()
	reader.set(mixed, 4_000_000) // real same-proxy drift: live=5,000,000
	reader.set(clean, 7_000_000)

	reconcileClaimableTwice(fs, reader)

	drifts := driftErrors(logs())
	if len(drifts) != 1 {
		t.Fatalf("want exactly 1 DRIFT ERROR (the mixed wallet's same-proxy gap), got %d: %v", len(drifts), drifts)
	}
	if !strings.Contains(drifts[0], "db_unclaimed=5000000") {
		t.Errorf("mixed wallet's DRIFT compared the WRONG total (stranded debt leaked into the comparison): %s", drifts[0])
	}
	if strings.Contains(drifts[0], lc(clean)) {
		t.Errorf("clean wallet was reported as drift: %s", drifts[0])
	}
	warns := strandedWarns(logs())
	if len(warns) != 2 {
		t.Fatalf("want exactly 1 aggregate stranded WARN per tick (2), got %d: %v", len(warns), warns)
	}
	if !strings.Contains(warns[0], "1 wallet(s)") || !strings.Contains(warns[0], "10000000") {
		t.Errorf("aggregate WARN should report 1 wallet / 10000000 units: %s", warns[0])
	}
	// The mixed wallet still has live debt, so it MUST be compared on chain.
	if !reader.queried(mixed) {
		t.Errorf("mixed wallet's live share was never compared against chain")
	}
}

// TestReconcileClaimable_NullGatewayAddress_WithLineage — a NULL row is
// stranded once a lineage is declared. The post-migrate hook stamps every NULL
// row on the configured Base deployment, so a NULL left belongs to an older one.
func TestReconcileClaimable_NullGatewayAddress_WithLineage(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	wallet := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	seedRewardOn(fs, wallet, 65_196_600, nil) // NULL gateway_address

	reconcileClaimableVia(context.Background(), fs, newFakeClaimableReader(), nil)

	if got := driftErrors(logs()); len(got) != 0 {
		t.Errorf("NULL-gateway legacy row with a declared lineage produced %d DRIFT ERROR(s), want 0: %v", len(got), got)
	}
	warns := strandedWarns(logs())
	if len(warns) != 1 {
		t.Fatalf("want 1 aggregate stranded WARN for the legacy NULL row, got %d: %v", len(warns), warns)
	}
	if !strings.Contains(warns[0], "65196600") {
		t.Errorf("aggregate WARN total wrong: %s", warns[0])
	}
}

// TestReconcileClaimable_NullGatewayAddress_NoLineage_UnchangedBehavior is the
// no-silent-change guarantee. With previous_gateway_addresses empty (a server
// that never swapped its proxy) a NULL gateway_address must still be compared
// against chain and still produce the loud per-wallet ERROR on mismatch.
// Nothing may quietly mute an alarm on such a server.
func TestReconcileClaimable_NullGatewayAddress_NoLineage_UnchangedBehavior(t *testing.T) {
	withRetiredGateways(t) // explicitly NO lineage
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	drifting := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	matching := common.HexToAddress("0x01EefD2C7937E8e5DD1298B7B6e055eC8a300c62")
	seedRewardOn(fs, drifting, 65_196_600, nil)
	seedRewardOn(fs, matching, 7_000_000, nil)

	reader := newFakeClaimableReader()
	reader.set(matching, 7_000_000) // drifting reads 0

	reconcileClaimableTwice(fs, reader)

	drifts := driftErrors(logs())
	if len(drifts) != 1 {
		t.Fatalf("no-lineage NULL rows must behave exactly as before: want 1 DRIFT ERROR, got %d: %v", len(drifts), drifts)
	}
	if !strings.Contains(drifts[0], lc(drifting)) || !strings.Contains(drifts[0], "db_unclaimed=65196600") {
		t.Errorf("DRIFT ERROR shape changed: %s", drifts[0])
	}
	if n := len(strandedWarns(logs())); n != 0 {
		t.Errorf("no lineage configured must never classify a row as stranded, got %d WARN(s)", n)
	}
	// Both wallets must still be compared on chain — no CU-saving skip may apply.
	if !reader.queried(drifting) || !reader.queried(matching) {
		t.Errorf("with no lineage every owed wallet must still be queried, got calls=%v", reader.calls)
	}
}

// TestReconcileClaimable_TestServerSevenWalletFixture reproduces the post-swap
// symptom at scale: seven debtor wallets, every one reading
// on_chain_claimable=0 against a non-zero DB debt. The fixture must yield ZERO
// ERRORs and one acknowledgeable summary.
//
// Amounts are representative magnitudes; what is pinned here is the SHAPE:
// N debtor wallets, chain reads 0 for all of them, zero alarms.
func TestReconcileClaimable_TestServerSevenWalletFixture(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	fixture := []struct {
		wallet string
		amount uint64
	}{
		{"0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810", 65_196_600},
		{"0x5c2f2Cc00da19C69D6877df89954C1F554565147", 36_160_800},
		{"0x4317ce7F342Fb186B56A6fa0582748C732C3Dc54", 28_500_000},
		{"0x01EefD2C7937E8e5DD1298B7B6e055eC8a300c62", 22_800_000},
		{"0x57EE9d4a6ED17B2817C686917089948363F00138", 14_740_200},
		{"0xFEED1234567890ABCDEFfeed1234567890ABCDEF", 13_759_800},
		{"0x9999999999999999999999999999999999999999", 9_500_000},
	}
	var wantTotal uint64
	for _, f := range fixture {
		seedRewardOn(fs, common.HexToAddress(f.wallet), f.amount, &testRetiredProxy)
		wantTotal += f.amount
	}

	// Fresh proxy: getClaimable returns 0 for all seven.
	reconcileClaimableVia(context.Background(), fs, newFakeClaimableReader(), nil)

	if got := driftErrors(logs()); len(got) != 0 {
		t.Fatalf("the 7-wallet test-server case still produces %d DRIFT ERROR(s) — issue #301 NOT fixed:\n%s",
			len(got), strings.Join(got, "\n"))
	}
	warns := strandedWarns(logs())
	if len(warns) != 1 {
		t.Fatalf("want exactly 1 aggregate WARN for the whole tick, got %d: %v", len(warns), warns)
	}
	if !strings.Contains(warns[0], "7 wallet(s)") {
		t.Errorf("aggregate WARN should report all 7 wallets: %s", warns[0])
	}
	if !strings.Contains(warns[0], new(big.Int).SetUint64(wantTotal).String()) {
		t.Errorf("aggregate WARN total should be %d: %s", wantTotal, warns[0])
	}
	if !strings.Contains(warns[0], testRetiredProxy.Hex()) {
		t.Errorf("aggregate WARN should name the retired proxy so an operator can tell history from misconfiguration: %s", warns[0])
	}
	assertLevel(t, logs(), "WARN: claimable reconcile:", slog.LevelInfo)
}

// The stranded count and total change when a player withdraws on the retired
// proxy. The lineage does not, so the Sentry issue must not change either.
// The Error forwarder is installed as in production, so an Error-level line
// would add a second event grouped on its text.
func TestReconcileClaimable_StrandedFingerprintIgnoresCountAndTotal(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	captureSchedulerLogs(t)
	tr := &recordingTransport{}
	teardown, err := errtrack.EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)
	slog.SetDefault(slog.New(errtrack.NewSlogHandler(slog.Default().Handler())))

	first, second := newFakeStore(), newFakeStore()
	seedRewardOn(first, common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810"), 65_196_600, &testRetiredProxy)
	seedRewardOn(first, common.HexToAddress("0x5c2f2Cc00da19C69D6877df89954C1F554565147"), 36_160_800, &testRetiredProxy)
	seedRewardOn(second, common.HexToAddress("0x5c2f2Cc00da19C69D6877df89954C1F554565147"), 36_160_800, &testRetiredProxy)

	reconcileClaimableVia(context.Background(), first, newFakeClaimableReader(), nil)
	reconcileClaimableVia(context.Background(), second, newFakeClaimableReader(), nil)
	errtrack.Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 2 {
		t.Fatalf("expected 2 captured events (one per tick), got %d", len(events))
	}
	if events[0].Message == events[1].Message {
		t.Fatalf("the two ticks' messages should differ in count and total, got the same: %q", events[0].Message)
	}
	want := []string{"claimable-stranded", testRetiredProxy.Hex()}
	for i, e := range events {
		if !equalStrings(e.Fingerprint, want) {
			t.Errorf("tick %d fingerprint = %v, want %v", i+1, e.Fingerprint, want)
		}
	}
}

// TestSplitByGatewayLineage_Classification is the unit-level truth table behind
// the partition, including the NULL-vs-lineage rule and case-insensitive matching
// of a checksummed stored value.
func TestSplitByGatewayLineage_Classification(t *testing.T) {
	retiredLower := strings.ToLower(testRetiredProxy.Hex())
	retiredChecksummed := testRetiredProxy.Hex()
	currentLower := strings.ToLower(testCurrentProxy.Hex())

	rowsFor := func(gw *string, amount string) models.LeagueReward {
		return models.LeagueReward{ID: uuid.New(), AmountUSDT: amount, GatewayAddress: gw}
	}

	t.Run("lineage declared", func(t *testing.T) {
		withRetiredGateways(t, testRetiredProxy)
		live, stranded := splitByGatewayLineage([]models.LeagueReward{
			rowsFor(&currentLower, "100"),
			rowsFor(&retiredLower, "10"),
			rowsFor(&retiredChecksummed, "5"), // case-insensitive match
			rowsFor(nil, "1"),                 // legacy NULL -> stranded
		})
		if live.String() != "100" {
			t.Errorf("live = %s, want 100", live)
		}
		if stranded.String() != "16" {
			t.Errorf("stranded = %s, want 16 (10 + 5 + legacy 1)", stranded)
		}
	})

	t.Run("no lineage", func(t *testing.T) {
		withRetiredGateways(t)
		live, stranded := splitByGatewayLineage([]models.LeagueReward{
			rowsFor(&currentLower, "100"),
			rowsFor(&retiredLower, "10"), // no lineage => not retired
			rowsFor(nil, "1"),
		})
		if live.String() != "111" {
			t.Errorf("live = %s, want 111 (everything comparable when no lineage is declared)", live)
		}
		if stranded.Sign() != 0 {
			t.Errorf("stranded = %s, want 0", stranded)
		}
	})

	t.Run("unparseable amount is skipped not mis-totalled", func(t *testing.T) {
		withRetiredGateways(t)
		live, stranded := splitByGatewayLineage([]models.LeagueReward{
			rowsFor(&currentLower, "not-a-number"),
			rowsFor(&currentLower, "7"),
		})
		if live.String() != "7" || stranded.Sign() != 0 {
			t.Errorf("live=%s stranded=%s, want 7/0", live, stranded)
		}
	})
}

// --- prize_pool reconcile ----------------------------------------------------

// fakeLeagueReader answers getLeague(id).prizepool from a contract id → atomic map.
type fakeLeagueReader map[uint64]int64

func (f fakeLeagueReader) GetLeague(_ *bind.CallOpts, leagueID *big.Int) (gateway.IGatewayLeague, error) {
	pool, ok := f[leagueID.Uint64()]
	if !ok {
		return gateway.IGatewayLeague{}, errors.New("fakeLeagueReader: unknown league")
	}
	return gateway.IGatewayLeague{Id: leagueID, Prizepool: big.NewInt(pool)}, nil
}

func seedOngoingLeague(fs *fakeStore, contractID uint64, pool string) models.LeagueID {
	id := models.LeagueID(uuid.New())
	fs.leagues[id] = models.League{
		ID:               id,
		Name:             "Send It Season - #16",
		ContractLeagueID: &contractID,
		EndTime:          time.Now().Add(72 * time.Hour),
		PrizePool:        pool,
	}
	return id
}

func poolOf(fs *fakeStore, id models.LeagueID) string {
	return fs.leagues[id].PrizePool
}

// A join is on chain as soon as it is mined, and in the database only once the
// confirmation gate commits it. A reconcile between the two must not write the
// chain value, or the gate's credit counts the join twice. The amounts and the
// order are league 51 on mainnet: 4 players at 4.75 USDC net, shown as 23.75.
func TestReconcilePrizePools_AJoinTheGateHasNotCommittedIsNotCountedTwice(t *testing.T) {
	logs := captureSchedulerLogs(t)
	fs := newFakeStore()
	id := seedOngoingLeague(fs, 51, "9500000")
	chain := fakeLeagueReader{51: 14_250_000}

	drift := reconcilePrizePoolsVia(context.Background(), fs, chain, nil)
	if got := poolOf(fs, id); got != "9500000" {
		t.Fatalf("pool after the reconcile = %s, want 9500000: the join is still waiting for the gate", got)
	}

	if err := fs.League().CreditPrizePool(context.Background(), id, "4750000"); err != nil {
		t.Fatal(err)
	}
	chain[51] = 19_000_000
	if err := fs.League().CreditPrizePool(context.Background(), id, "4750000"); err != nil {
		t.Fatal(err)
	}

	reconcilePrizePoolsVia(context.Background(), fs, chain, drift)
	if got := poolOf(fs, id); got != "19000000" {
		t.Fatalf("pool = %s, want 19000000 (4 × 4.75 USDC)", got)
	}
	if got := matching(logs(), "WARN: prize_pool reconcile DRIFT"); len(got) != 0 {
		t.Errorf("a join in flight was reported and corrected as drift: %v", got)
	}
}

// A credit the indexer missed shows the same disagreement on two runs, and the
// second run corrects it.
func TestReconcilePrizePools_TheSameDriftOnTwoRunsIsCorrected(t *testing.T) {
	logs := captureSchedulerLogs(t)
	fs := newFakeStore()
	id := seedOngoingLeague(fs, 51, "9500000")
	chain := fakeLeagueReader{51: 14_250_000}

	drift := reconcilePrizePoolsVia(context.Background(), fs, chain, nil)
	reconcilePrizePoolsVia(context.Background(), fs, chain, drift)

	if got := poolOf(fs, id); got != "14250000" {
		t.Fatalf("pool = %s, want the on-chain 14250000 after two runs agree", got)
	}
	warns := matching(logs(), "WARN: prize_pool reconcile DRIFT")
	if len(warns) != 1 || !strings.Contains(warns[0], "db=9500000 on_chain=14250000") {
		t.Errorf("want one DRIFT warning naming both values, got %v", warns)
	}
	assertLevel(t, logs(), "WARN: prize_pool reconcile DRIFT", slog.LevelError)
}

// A join in flight at two runs in a row reads as drift both times, with
// different values. Correcting on that would count the second join twice.
func TestReconcilePrizePools_DriftThatMovedBetweenRunsIsNotCorrected(t *testing.T) {
	fs := newFakeStore()
	id := seedOngoingLeague(fs, 51, "9500000")
	chain := fakeLeagueReader{51: 14_250_000}

	drift := reconcilePrizePoolsVia(context.Background(), fs, chain, nil)
	if err := fs.League().CreditPrizePool(context.Background(), id, "4750000"); err != nil {
		t.Fatal(err)
	}
	chain[51] = 19_000_000
	reconcilePrizePoolsVia(context.Background(), fs, chain, drift)

	if got := poolOf(fs, id); got != "14250000" {
		t.Fatalf("pool = %s, want 14250000: the fourth join is still waiting for the gate", got)
	}
}

// creditingReader commits a credit while the reconcile waits on its eth_call,
// and answers from a node that has not seen that credit's block yet.
type creditingReader struct {
	fakeLeagueReader
	fs     *fakeStore
	league models.LeagueID
	credit string
}

func (r creditingReader) GetLeague(opts *bind.CallOpts, leagueID *big.Int) (gateway.IGatewayLeague, error) {
	if err := r.fs.League().CreditPrizePool(context.Background(), r.league, r.credit); err != nil {
		return gateway.IGatewayLeague{}, err
	}
	return r.fakeLeagueReader.GetLeague(opts, leagueID)
}

// The correction writes values read before the eth_call returns. A credit that
// commits in between must survive the write.
func TestReconcilePrizePools_ACreditDuringTheReadIsNotOverwritten(t *testing.T) {
	fs := newFakeStore()
	id := seedOngoingLeague(fs, 51, "9500000")
	previous := map[models.LeagueID]poolReading{id: {db: "9500000", onchain: "14250000"}}
	reader := creditingReader{fakeLeagueReader: fakeLeagueReader{51: 14_250_000}, fs: fs, league: id, credit: "25000000"}

	reconcilePrizePoolsVia(context.Background(), fs, reader, previous)

	if got := poolOf(fs, id); got != "34500000" {
		t.Fatalf("pool = %s, want 34500000: the 25 USDC credit that landed during the read was overwritten", got)
	}
}

// TestReconcileClaimable_DuplicateContractWalletsStillSkipped guards the
// duplicate-contract carve-out: wallets touching a duplicate-affected contract
// id are known-divergent by design and must stay skipped — not reclassified as
// stranded, and never queried on chain.
func TestReconcileClaimable_DuplicateContractWalletsStillSkipped(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	fs.hasDuplicateParticipation = true
	wallet := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	seedRewardOn(fs, wallet, 65_196_600, &testRetiredProxy)

	reader := newFakeClaimableReader()
	reconcileClaimableVia(context.Background(), fs, reader, nil)

	if got := driftErrors(logs()); len(got) != 0 {
		t.Errorf("duplicate-contract wallet produced %d DRIFT ERROR(s), want 0: %v", len(got), got)
	}
	if got := strandedWarns(logs()); len(got) != 0 {
		t.Errorf("duplicate-contract wallet must be skipped BEFORE the stranded partition, got %d WARN(s): %v", len(got), got)
	}
	if len(reader.calls) != 0 {
		t.Errorf("duplicate-contract wallet must not be queried on chain, got %v", reader.calls)
	}
}

// reconcileClaimableTwice runs two reconcile ticks against one chain state, the
// way a drift that has not closed by itself is seen.
func reconcileClaimableTwice(fs *fakeStore, reader claimableReader) {
	seen := reconcileClaimableVia(context.Background(), fs, reader, nil)
	reconcileClaimableVia(context.Background(), fs, reader, seen)
}

// A claim is on chain once it is mined, and the rows turn claimed only once the
// confirmation gate commits the Claimed event. A tick between the two must not
// alert. The amount is the first mainnet BACKEND-11 event.
func TestReconcileClaimable_AClaimTheGateHasNotCommittedIsNotDrift(t *testing.T) {
	withRetiredGateways(t)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	wallet := common.HexToAddress("0xe5ccf75b0000000000000000000000000000d74f")
	seedRewardOn(fs, wallet, 13_397_375, &testCurrentProxy)
	reader := newFakeClaimableReader() // claimed on chain: getClaimable reads 0

	seen := reconcileClaimableVia(context.Background(), fs, reader, nil)
	if got := driftErrors(logs()); len(got) != 0 {
		t.Fatalf("a claim waiting for the gate alerted as drift: %v", got)
	}

	if _, err := fs.Reward().MarkClaimedByWallet(context.Background(), lc(wallet), "0xclaim", time.Now(), nil); err != nil {
		t.Fatal(err)
	}
	reconcileClaimableVia(context.Background(), fs, reader, seen)
	if got := driftErrors(logs()); len(got) != 0 {
		t.Errorf("a claim the gate has since committed alerted as drift: %v", got)
	}
}

// A gap that moved between ticks is not yet confirmed: the second tick reports
// it only as pending.
func TestReconcileClaimable_DriftThatMovedBetweenTicksDoesNotAlert(t *testing.T) {
	withRetiredGateways(t)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	wallet := common.HexToAddress("0x2818c69300000000000000000000000000000543")
	seedRewardOn(fs, wallet, 10_352_625, &testCurrentProxy)
	reader := newFakeClaimableReader()

	seen := reconcileClaimableVia(context.Background(), fs, reader, nil)
	reader.set(wallet, 1)
	reconcileClaimableVia(context.Background(), fs, reader, seen)
	if got := driftErrors(logs()); len(got) != 0 {
		t.Errorf("a gap that changed between ticks alerted: %v", got)
	}
}

// A failed read on the confirming tick keeps the mismatch, so the next tick
// still confirms it.
func TestReconcileClaimable_AFailedReadDoesNotResetTheConfirmation(t *testing.T) {
	withRetiredGateways(t)
	logs := captureSchedulerLogs(t)

	fs := newFakeStore()
	wallet := common.HexToAddress("0x2818c69300000000000000000000000000000543")
	seedRewardOn(fs, wallet, 10_352_625, &testCurrentProxy)
	reader := newFakeClaimableReader()

	seen := reconcileClaimableVia(context.Background(), fs, reader, nil)
	reader.failFor[lc(wallet)] = true
	seen = reconcileClaimableVia(context.Background(), fs, reader, seen)
	reader.failFor[lc(wallet)] = false
	reconcileClaimableVia(context.Background(), fs, reader, seen)
	if got := driftErrors(logs()); len(got) != 1 {
		t.Errorf("want 1 DRIFT ERROR after the read recovers, got %d: %v", len(got), got)
	}
}
