package main

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	ethereum "github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/google/uuid"
)

// countingFilterer records every FilterLogs call so a test can assert on the
// count and the query shape with no live RPC.
type countingFilterer struct {
	calls   int
	queries []ethereum.FilterQuery
	ret     []types.Log
}

func (c *countingFilterer) FilterLogs(_ context.Context, q ethereum.FilterQuery) ([]types.Log, error) {
	c.calls++
	c.queries = append(c.queries, q)
	return c.ret, nil
}

// TestFetchGatewayLogsIssuesExactlyOneFilterCall: eth_getLogs is billed per
// call, so a scan must issue exactly one batched FilterLogs. A refactor back
// to per-event filtering multiplies the metered spend, and nothing else would
// catch it.
func TestFetchGatewayLogsIssuesExactlyOneFilterCall(t *testing.T) {
	fake := &countingFilterer{}
	addr := common.HexToAddress("0x000000000000000000000000000000000000dEaD")

	if _, err := fetchGatewayLogsVia(context.Background(), fake, addr, nil, 100, 200); err != nil {
		t.Fatalf("fetchGatewayLogsVia: %v", err)
	}

	if fake.calls != 1 {
		t.Fatalf("fetchGatewayLogsVia made %d FilterLogs calls per scan, want exactly 1 (issue #214 batching regressed)", fake.calls)
	}

	// The one call must be the batched topic-OR over every ingested event id,
	// not an unfiltered query that would balloon the result set.
	q := fake.queries[0]
	if len(q.Topics) != 1 {
		t.Fatalf("query Topics has %d positions, want 1 (topic[0] OR-filter)", len(q.Topics))
	}
	if len(q.Topics[0]) != 12 {
		t.Fatalf("topic[0] OR-set has %d entries, want 12 (11 Gateway event IDs + the legacy LeagueCreated hash)", len(q.Topics[0]))
	}
	if len(q.Addresses) != 1 || q.Addresses[0] != addr {
		t.Fatalf("query Addresses = %v, want [%s]", q.Addresses, addr.Hex())
	}
	if q.FromBlock == nil || q.FromBlock.Uint64() != 100 || q.ToBlock == nil || q.ToBlock.Uint64() != 200 {
		t.Fatalf("query range = [%v, %v], want [100, 200]", q.FromBlock, q.ToBlock)
	}
}

// TestFetchGatewayLogsBatchesAcrossManyScans: N independent scans must make
// exactly N FilterLogs calls, one each.
func TestFetchGatewayLogsBatchesAcrossManyScans(t *testing.T) {
	fake := &countingFilterer{}
	addr := common.HexToAddress("0x000000000000000000000000000000000000dEaD")

	const scans = 4
	for i := 0; i < scans; i++ {
		if _, err := fetchGatewayLogsVia(context.Background(), fake, addr, nil, uint64(i*10), uint64(i*10+9)); err != nil {
			t.Fatalf("scan %d: %v", i, err)
		}
	}
	if fake.calls != scans {
		t.Fatalf("%d scans made %d FilterLogs calls, want %d (exactly one per scan)", scans, fake.calls, scans)
	}
}

func TestCadenceFor(t *testing.T) {
	// A dev chain needs a tight cadence, so the integration suite confirms
	// inside its 30s await window.
	dev := cadenceFor(0)
	if dev.heartbeat != 3*time.Second || dev.sweep != 3*time.Second || dev.probe != 10*time.Second {
		t.Fatalf("dev cadence = %+v, want heartbeat=3s sweep=3s probe=10s", dev)
	}

	// A metered provider needs a lazy cadence, the same at any positive depth,
	// so eth_getLogs is not billed every few seconds.
	for _, conf := range []uint64{1, 5, 12} {
		lazy := cadenceFor(conf)
		if lazy.heartbeat != 15*time.Second || lazy.sweep != 60*time.Second || lazy.probe != 60*time.Second {
			t.Fatalf("metered cadence (conf=%d) = %+v, want heartbeat=15s sweep=60s probe=60s", conf, lazy)
		}
	}
}

func TestCadenceForMeteredIsLazierThanDev(t *testing.T) {
	dev := cadenceFor(0)
	metered := cadenceFor(5)
	if metered.sweep <= dev.sweep || metered.probe <= dev.probe || metered.heartbeat <= dev.heartbeat {
		t.Fatalf("metered cadence must be strictly lazier than dev: dev=%+v metered=%+v", dev, metered)
	}
}

// TestGatewayEventTopics: The resolved topic[0] hashes must match the bound
// ABI's event ids: a typo in an event name drops that event type from every
// scan, silently.
func TestGatewayEventTopics(t *testing.T) {
	topics, err := gatewayEventTopics()
	if err != nil {
		t.Fatalf("gatewayEventTopics: %v", err)
	}
	if len(topics) != 12 {
		t.Fatalf("got %d topics, want 12 (11 current event IDs + the legacy LeagueCreated hash)", len(topics))
	}

	abiData, err := gateway.GatewayMetaData.GetAbi()
	if err != nil {
		t.Fatalf("GetAbi: %v", err)
	}
	want := map[string]common.Hash{
		"LeagueCreated":       abiData.Events["LeagueCreated"].ID,
		"PlayerApplied":       abiData.Events["PlayerApplied"].ID,
		"PrizeDistributed":    abiData.Events["PrizeDistributed"].ID,
		"Claimed":             abiData.Events["Claimed"].ID,
		"ProBought":           abiData.Events["ProBought"].ID,
		"ReferralAccrued":     abiData.Events["ReferralAccrued"].ID,
		"ReferralClaimed":     abiData.Events["ReferralClaimed"].ID,
		"LeagueSponsored":     abiData.Events["LeagueSponsored"].ID,
		"LeagueCancelled":     abiData.Events["LeagueCancelled"].ID,
		"SettlementPublished": abiData.Events["SettlementPublished"].ID,
		"SettlementClaimed":   abiData.Events["SettlementClaimed"].ID,
	}
	got := map[string]common.Hash{
		"LeagueCreated":       evtLeagueCreated,
		"PlayerApplied":       evtPlayerApplied,
		"PrizeDistributed":    evtPrizeDistributed,
		"Claimed":             evtClaimed,
		"ProBought":           evtProBought,
		"ReferralAccrued":     evtReferralAccrued,
		"ReferralClaimed":     evtReferralClaimed,
		"LeagueSponsored":     evtLeagueSponsored,
		"LeagueCancelled":     evtLeagueCancelled,
		"SettlementPublished": evtSettlementPub,
		"SettlementClaimed":   evtSettlementClaim,
	}
	for name, w := range want {
		if (w == common.Hash{}) {
			t.Fatalf("ABI event %q has zero ID — name mismatch in ABI?", name)
		}
		if got[name] != w {
			t.Errorf("evt%s = %s, want %s", name, got[name], w)
		}
	}

	// The legacy signature is gone from the ABI, so its hash is checked against
	// the frozen keccak of that signature.
	got["LeagueCreated(legacy)"] = evtLeagueCreatedOld
	if want := crypto.Keccak256Hash([]byte("LeagueCreated(uint256,address)")); evtLeagueCreatedOld != want {
		t.Errorf("evtLeagueCreatedOld = %s, want %s (keccak of the pre-upgrade 2-param signature)", evtLeagueCreatedOld, want)
	}

	// All topic ids must be distinct, or the demux misroutes.
	seen := map[common.Hash]string{}
	for name, h := range got {
		if prev, dup := seen[h]; dup {
			t.Errorf("topic collision: %q and %q share id %s", prev, name, h)
		}
		seen[h] = name
	}

	// Both LeagueCreated hashes must be in the OR-filter, or the scan goes blind
	// to one side of the upgrade.
	inFilter := map[common.Hash]bool{}
	for _, h := range topics {
		inFilter[h] = true
	}
	if !inFilter[evtLeagueCreated] {
		t.Errorf("current LeagueCreated topic missing from the eth_getLogs filter")
	}
	if !inFilter[evtLeagueCreatedOld] {
		t.Errorf("legacy LeagueCreated topic missing from the eth_getLogs filter — pre-upgrade leagues would never be indexed")
	}
}

// TestParseGatewayLogsDemuxesBothLeagueCreatedTopics: An indexer that knows
// only one topic[0] for LeagueCreated drops every event carrying the other
// one. One log of each shape must land in out.leagues, in scan order, with the
// correlation id present on the current one and nil — not zero — on the legacy
// one.
func TestParseGatewayLogsDemuxesBothLeagueCreatedTopics(t *testing.T) {
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("ensureGatewayEventIDs: %v", err)
	}

	addr := common.HexToAddress("0x000000000000000000000000000000000000dEaD")
	binding, err := gateway.NewGateway(addr, nil)
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	client := &gateway.Client{Address: addr, Gateway: binding}

	creator := common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138")
	pendingID := uuid.New()
	voucherLeagueID := new(big.Int).SetBytes(pendingID[:])

	// Legacy: both params indexed, empty data.
	legacyLog := types.Log{
		Address:     addr,
		BlockNumber: 10,
		Index:       0,
		Topics: []common.Hash{
			evtLeagueCreatedOld,
			common.BigToHash(big.NewInt(41)),
			common.BytesToHash(creator.Bytes()),
		},
	}
	// Current: leagueId + creator indexed, voucherLeagueId in the data section.
	currentLog := types.Log{
		Address:     addr,
		BlockNumber: 11,
		Index:       0,
		Topics: []common.Hash{
			evtLeagueCreated,
			common.BigToHash(big.NewInt(42)),
			common.BytesToHash(creator.Bytes()),
		},
		Data: common.BigToHash(voucherLeagueID).Bytes(),
	}

	got, err := parseGatewayLogs(client, []types.Log{legacyLog, currentLog})
	if err != nil {
		t.Fatalf("parseGatewayLogs: %v", err)
	}
	if len(got.leagues) != 2 {
		t.Fatalf("demux produced %d LeagueCreated events, want 2 (one per topic)", len(got.leagues))
	}

	legacy, current := got.leagues[0], got.leagues[1]
	if legacy.LeagueId.Uint64() != 41 || legacy.Creator != creator {
		t.Errorf("legacy event decoded as id=%s creator=%s, want 41 / %s", legacy.LeagueId, legacy.Creator.Hex(), creator.Hex())
	}
	if legacy.VoucherLeagueId != nil {
		t.Errorf("legacy event must have NO correlation id (nil), got %s — a zero value would be mistaken for the nil UUID", legacy.VoucherLeagueId)
	}
	if current.LeagueId.Uint64() != 42 || current.Creator != creator {
		t.Errorf("current event decoded as id=%s creator=%s, want 42 / %s", current.LeagueId, current.Creator.Hex(), creator.Hex())
	}
	if current.VoucherLeagueId == nil || current.VoucherLeagueId.Cmp(voucherLeagueID) != 0 {
		t.Fatalf("current event correlation id = %v, want %s", current.VoucherLeagueId, voucherLeagueID)
	}
	if decoded, ok := pendingIDFromVoucherLeagueID(current.VoucherLeagueId); !ok || decoded != pendingID {
		t.Errorf("correlation id did not round-trip to the pending UUID: got %s ok=%v, want %s", decoded, ok, pendingID)
	}
}

// TestParseLegacyLeagueCreatedRejectsMalformed: A log carrying the legacy
// topic but not the legacy shape must be reported, not decoded into garbage.
// The WS path logs and drops it; catch-up surfaces it.
func TestParseLegacyLeagueCreatedRejectsMalformed(t *testing.T) {
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("ensureGatewayEventIDs: %v", err)
	}
	_, err := parseLegacyLeagueCreated(types.Log{Topics: []common.Hash{evtLeagueCreatedOld}})
	if err == nil {
		t.Fatalf("expected an error for a legacy log missing its indexed topics")
	}
}

// TestParseLegacyLeagueCreatedRejectsAForeignTopic keeps the decoder safe for
// every caller rather than every call site. An ERC20 Transfer carries 3 topics,
// exactly like the legacy event, so a topic-count check alone would decode one
// into a league with the recipient read as a league id. Each caller filters on
// topic[0] first; this makes that filter defense in depth, not the only guard.
func TestParseLegacyLeagueCreatedRejectsAForeignTopic(t *testing.T) {
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("ensureGatewayEventIDs: %v", err)
	}
	transfer := types.Log{Topics: []common.Hash{
		common.HexToHash("0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"),
		common.BigToHash(big.NewInt(1)),
		common.BytesToHash(common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138").Bytes()),
	}}
	if _, err := parseLegacyLeagueCreated(transfer); err == nil {
		t.Fatal("expected an error for an ERC20 Transfer log, which has the legacy topic COUNT but not its topic[0]")
	}
}

// TestParseGatewayLogsIgnoresUnrelated: The topic filter should exclude a non-
// Gateway or malformed log, but parse must still skip an unknown or topic-less
// one without panicking or erroring.
func TestParseGatewayLogsIgnoresUnrelated(t *testing.T) {
	logs := []types.Log{
		{Topics: nil}, // topic-less (anonymous) log — skipped
		{Topics: []common.Hash{common.HexToHash("0xdead")}}, // unknown event signature — skipped
	}
	got, err := parseGatewayLogs(&gateway.Client{}, logs)
	if err != nil {
		t.Fatalf("unrelated logs: unexpected error %v", err)
	}
	if n := len(got.leagues) + len(got.players) + len(got.prizes) + len(got.claims) + len(got.pros) + len(got.referralAccrued) + len(got.referralClaimed); n != 0 {
		t.Fatalf("unrelated logs produced %d events: %+v", n, got)
	}
}

// testCurrentProxy and testRetiredProxy are the real test-server proxy lineage:
// 0x9eb1… was retired in favor of 0xbe65….
var (
	testCurrentProxy = common.HexToAddress("0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7")
	testRetiredProxy = common.HexToAddress("0x9eb13b37a67A922A804539e56E712F739Bc88bfC")
)

// withRetiredGateways installs a retired-proxy lineage for one test and restores
// the previous, normally empty, lineage afterwards, so the package-level default
// every other test relies on cannot leak between tests.
func withRetiredGateways(t *testing.T, addrs ...common.Address) {
	t.Helper()
	prevAddrs, prevSet := retiredGatewayAddresses, retiredGatewayHexSet
	t.Cleanup(func() {
		retiredGatewayAddresses, retiredGatewayHexSet = prevAddrs, prevSet
	})
	hexes := make([]string, 0, len(addrs))
	for _, a := range addrs {
		hexes = append(hexes, a.Hex())
	}
	ApplyGatewayLineage(hexes)
}

// TestFetchGatewayLogsRetiredProxiesAreCuNeutral: Scanning the retired lineage
// must stay cost-neutral: eth_getLogs takes an address array, so N addresses
// are one billed call. A refactor that loops per address multiplies the bill
// with nothing else to catch it. Also pins the address order as [current,
// ...retired], so the query shape is deterministic.
func TestFetchGatewayLogsRetiredProxiesAreCuNeutral(t *testing.T) {
	fake := &countingFilterer{}
	retiredA := common.HexToAddress("0x9eb13b37a67A922A804539e56E712F739Bc88bfC")
	retiredB := common.HexToAddress("0xc5a4a9E86670e4D3b03e030a6247E16015b26B86")

	if _, err := fetchGatewayLogsVia(context.Background(), fake, testCurrentProxy,
		[]common.Address{retiredA, retiredB}, 100, 200); err != nil {
		t.Fatalf("fetchGatewayLogsVia: %v", err)
	}

	if fake.calls != 1 {
		t.Fatalf("scan with 2 retired proxies made %d FilterLogs calls, want exactly 1 (retired-lineage scanning must be CU-neutral)", fake.calls)
	}
	q := fake.queries[0]
	want := []common.Address{testCurrentProxy, retiredA, retiredB}
	if len(q.Addresses) != len(want) {
		t.Fatalf("query Addresses = %v, want %v", q.Addresses, want)
	}
	for i := range want {
		if q.Addresses[i] != want[i] {
			t.Fatalf("query Addresses[%d] = %s, want %s (order must be [current, ...retired])", i, q.Addresses[i].Hex(), want[i].Hex())
		}
	}
	// The address widening must leave the topic OR-filter untouched: 11 current
	// Gateway event ids plus the legacy LeagueCreated hash.
	if len(q.Topics) != 1 || len(q.Topics[0]) != 12 {
		t.Fatalf("query Topics = %v, want one position with 12 event IDs", q.Topics)
	}
}

// TestFetchGatewayLogsNoLineageIsUnchanged: With no lineage configured the
// production entry point must build a single-address query.
func TestFetchGatewayLogsNoLineageIsUnchanged(t *testing.T) {
	withRetiredGateways(t) // explicitly empty
	fake := &countingFilterer{}
	current := common.HexToAddress("0x000000000000000000000000000000000000dEaD")

	if _, err := fetchGatewayLogsVia(context.Background(), fake, current, retiredGatewayAddresses, 1, 2); err != nil {
		t.Fatalf("fetchGatewayLogsVia: %v", err)
	}
	q := fake.queries[0]
	if len(q.Addresses) != 1 || q.Addresses[0] != current {
		t.Fatalf("no-lineage query Addresses = %v, want exactly [%s]", q.Addresses, current.Hex())
	}
}

// newTestGatewayBinding returns an ABI-bound *gateway.Gateway over a nil
// backend. Parse* touches only the ABI through UnpackLog, never the backend, so
// this exercises the real decode path. A regression that stops dropping retired
// non-settle logs then surfaces as a decode attempt, not a nil-pointer panic.
func newTestGatewayBinding(t *testing.T) *gateway.Client {
	t.Helper()
	g, err := gateway.NewGateway(testCurrentProxy, nil)
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	return &gateway.Client{Gateway: g, Address: testCurrentProxy}
}

// claimedLog builds a valid Claimed log: Claimed(address indexed player, uint256 amount).
func claimedLog(t *testing.T, emitter common.Address, player common.Address, amount uint64, block uint64) types.Log {
	t.Helper()
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("ensureGatewayEventIDs: %v", err)
	}
	return types.Log{
		Address:     emitter,
		Topics:      []common.Hash{evtClaimed, common.BytesToHash(player.Bytes())},
		Data:        common.LeftPadBytes(new(big.Int).SetUint64(amount).Bytes(), 32),
		BlockNumber: block,
		TxHash:      common.HexToHash("0x2393d69ffdd74eea8be2c77de98c38f20f3bb0246ee3126544e1487a79c84387"),
	}
}

// referralClaimedLog builds a valid ReferralClaimed log:
// ReferralClaimed(address indexed referrer, uint256 amount).
func referralClaimedLog(t *testing.T, emitter common.Address, referrer common.Address, amount uint64, block uint64) types.Log {
	t.Helper()
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("ensureGatewayEventIDs: %v", err)
	}
	return types.Log{
		Address:     emitter,
		Topics:      []common.Hash{evtReferralClaimed, common.BytesToHash(referrer.Bytes())},
		Data:        common.LeftPadBytes(new(big.Int).SetUint64(amount).Bytes(), 32),
		BlockNumber: block,
		TxHash:      common.HexToHash("0xabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabcabca"),
	}
}

// leagueCreatedLog builds a valid current-topic LeagueCreated log:
// LeagueCreated(uint256 indexed leagueId, address indexed creator, uint256
// voucherLeagueId), so the correlation id sits in the data section.
func leagueCreatedLog(emitter common.Address, leagueID uint64, creator common.Address, block uint64) types.Log {
	return types.Log{
		Address:     emitter,
		Topics:      []common.Hash{evtLeagueCreated, common.BigToHash(new(big.Int).SetUint64(leagueID)), common.BytesToHash(creator.Bytes())},
		Data:        common.BigToHash(big.NewInt(0)).Bytes(), // voucherLeagueId (non-indexed)
		BlockNumber: block,
		TxHash:      common.HexToHash("0x1111111111111111111111111111111111111111111111111111111111111111"),
	}
}

// playerAppliedLog builds a valid PlayerApplied log:
// PlayerApplied(uint256 indexed leagueId, address indexed player, uint256 fee, uint256 prizePoolContribution).
func playerAppliedLog(emitter common.Address, leagueID uint64, player common.Address, fee, contribution uint64, block uint64) types.Log {
	data := append(
		common.LeftPadBytes(new(big.Int).SetUint64(fee).Bytes(), 32),
		common.LeftPadBytes(new(big.Int).SetUint64(contribution).Bytes(), 32)...,
	)
	return types.Log{
		Address:     emitter,
		Topics:      []common.Hash{evtPlayerApplied, common.BigToHash(new(big.Int).SetUint64(leagueID)), common.BytesToHash(player.Bytes())},
		Data:        data,
		BlockNumber: block,
		TxHash:      common.HexToHash("0x2222222222222222222222222222222222222222222222222222222222222222"),
	}
}

// TestParseGatewayLogsDropsRetiredNonSettleEvents: The old proxy's logs reach
// parseGatewayLogs, and the old proxy has its own league-id counter. Ingesting
// a retired LeagueCreated or PlayerApplied would promote a pending league, or
// confirm a participation, against a colliding contract_league_id. Only
// Claimed and ReferralClaimed, which remove debt, pass.
func TestParseGatewayLogsDropsRetiredNonSettleEvents(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	gw := newTestGatewayBinding(t)
	player := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")

	logs := []types.Log{
		leagueCreatedLog(testRetiredProxy, 7, player, 1000),
		playerAppliedLog(testRetiredProxy, 7, player, 20_000_000, 19_000_000, 1001),
	}
	got, err := parseGatewayLogs(gw, logs)
	if err != nil {
		t.Fatalf("retired non-settle logs: unexpected error %v", err)
	}
	if len(got.leagues) != 0 {
		t.Errorf("retired-proxy LeagueCreated was INGESTED (%d) — would corrupt contract_league_id promotion", len(got.leagues))
	}
	if len(got.players) != 0 {
		t.Errorf("retired-proxy PlayerApplied was INGESTED (%d) — would confirm participation against a colliding league id", len(got.players))
	}
}

// TestParseGatewayLogsKeepsRetiredSettleEvents: A user who withdraws stranded
// funds from the retired proxy must still be settled, so a Claimed or
// ReferralClaimed from a retired address must survive the drop gate and decode
// normally.
func TestParseGatewayLogsKeepsRetiredSettleEvents(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	gw := newTestGatewayBinding(t)
	player := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")

	logs := []types.Log{
		claimedLog(t, testRetiredProxy, player, 65_196_600, 44778183),
		referralClaimedLog(t, testRetiredProxy, player, 250_000, 44778184),
	}
	got, err := parseGatewayLogs(gw, logs)
	if err != nil {
		t.Fatalf("retired settle logs: unexpected error %v", err)
	}
	if len(got.claims) != 1 {
		t.Fatalf("retired-proxy Claimed count = %d, want 1 (a real withdrawal from the old proxy must still settle)", len(got.claims))
	}
	if got.claims[0].Player != player || got.claims[0].Amount.Uint64() != 65_196_600 {
		t.Errorf("retired Claimed decoded as player=%s amount=%s, want %s / 65196600",
			got.claims[0].Player.Hex(), got.claims[0].Amount, player.Hex())
	}
	if got.claims[0].Raw.Address != testRetiredProxy {
		t.Errorf("retired Claimed Raw.Address = %s, want %s (the probe needs the emitter to stay intact)",
			got.claims[0].Raw.Address.Hex(), testRetiredProxy.Hex())
	}
	if len(got.referralClaimed) != 1 {
		t.Fatalf("retired-proxy ReferralClaimed count = %d, want 1", len(got.referralClaimed))
	}
}

// TestParseGatewayLogsCurrentProxyUnaffected: The drop gate looks only at
// retired emitters: the current proxy's non-settle events keep flowing,
// lineage configured or not.
func TestParseGatewayLogsCurrentProxyUnaffected(t *testing.T) {
	withRetiredGateways(t, testRetiredProxy)
	gw := newTestGatewayBinding(t)
	player := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")

	got, err := parseGatewayLogs(gw, []types.Log{
		leagueCreatedLog(testCurrentProxy, 42, player, 2000),
		playerAppliedLog(testCurrentProxy, 42, player, 20_000_000, 19_000_000, 2001),
	})
	if err != nil {
		t.Fatalf("current-proxy logs: unexpected error %v", err)
	}
	if len(got.leagues) != 1 || len(got.players) != 1 {
		t.Fatalf("current-proxy events were dropped: leagues=%d players=%d, want 1/1", len(got.leagues), len(got.players))
	}
	if got.leagues[0].LeagueId.Uint64() != 42 {
		t.Errorf("current-proxy LeagueCreated leagueId = %s, want 42", got.leagues[0].LeagueId)
	}
}

// TestParseGatewayLogsNoLineageKeepsEverything: With no retired lineage
// declared, no log is dropped, whatever its emitter.
func TestParseGatewayLogsNoLineageKeepsEverything(t *testing.T) {
	withRetiredGateways(t) // explicitly empty
	gw := newTestGatewayBinding(t)
	player := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")

	got, err := parseGatewayLogs(gw, []types.Log{
		leagueCreatedLog(testRetiredProxy, 7, player, 1000),
		claimedLog(t, testRetiredProxy, player, 1, 1001),
	})
	if err != nil {
		t.Fatalf("no-lineage logs: unexpected error %v", err)
	}
	if len(got.leagues) != 1 || len(got.claims) != 1 {
		t.Fatalf("no-lineage parse dropped events: leagues=%d claims=%d, want 1/1 (empty lineage must change nothing)", len(got.leagues), len(got.claims))
	}
}
