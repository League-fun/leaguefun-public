package kpireport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/ethclient"
	gethrpc "github.com/ethereum/go-ethereum/rpc"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

var (
	baseTestUSDC       = common.HexToAddress("0x1000000000000000000000000000000000000001")
	baseTestWalletA    = common.HexToAddress("0x2000000000000000000000000000000000000002")
	baseTestWalletB    = common.HexToAddress("0x3000000000000000000000000000000000000003")
	baseTestGateway    = common.HexToAddress("0x4000000000000000000000000000000000000004")
	baseTestOldGateway = common.HexToAddress("0x5000000000000000000000000000000000000005")
	baseTestExchange   = common.HexToAddress("0x6000000000000000000000000000000000000006")
	baseTestFee        = common.HexToAddress("0x7000000000000000000000000000000000000007")
	baseTestOldFee     = common.HexToAddress("0x8000000000000000000000000000000000000008")
	baseTestGenesis    = time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	baseTestLaunch     = baseTestGenesis.Add(100 * time.Second)
)

type baseLogReaderFake struct {
	logs          []types.Log
	finalized     uint64
	queries       []ethereum.FilterQuery
	headerHits    map[uint64]int
	finalizedHits int
	filterErr     func(ethereum.FilterQuery) error
}

func (f *baseLogReaderFake) FilterLogs(_ context.Context, query ethereum.FilterQuery) ([]types.Log, error) {
	f.queries = append(f.queries, query)
	if f.filterErr != nil {
		if err := f.filterErr(query); err != nil {
			return nil, err
		}
	}
	var matched []types.Log
	for _, entry := range f.logs {
		if baseLogMatches(entry, query) {
			matched = append(matched, entry)
		}
	}
	return matched, nil
}

func (f *baseLogReaderFake) HeaderByNumber(_ context.Context, number *big.Int) (*types.Header, error) {
	block := f.finalized
	if number.Sign() >= 0 {
		block = number.Uint64()
	} else {
		f.finalizedHits++
	}
	if f.headerHits == nil {
		f.headerHits = make(map[uint64]int)
	}
	f.headerHits[block]++
	return &types.Header{
		Number: new(big.Int).SetUint64(block),
		Time:   uint64(baseTestGenesis.Add(time.Duration(block) * time.Second).Unix()),
	}, nil
}

type baseGatewayReaderFake struct {
	feeRecipient common.Address
}

func (f baseGatewayReaderFake) FeeRecipient(*bind.CallOpts) (common.Address, error) {
	return f.feeRecipient, nil
}

func TestBaseDepositFromOutside(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 100, logs: []types.Log{
		baseTransferLog(100, 0, baseTestExchange, baseTestWalletA, 10_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}

	rows := baseTransfersForUsers(t, db, userIDs)
	if len(rows) != 1 {
		t.Fatalf("transfers = %+v, want one deposit", rows)
	}
	if rows[0].Direction != "deposit" || rows[0].Amount != 10_000_000 || rows[0].Counterparty != wallet.Normalize(baseTestExchange.Hex()) {
		t.Fatalf("deposit = %+v", rows[0])
	}
}

func TestBaseJoinIsNotAWithdrawal(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 100, logs: []types.Log{
		baseTransferLog(100, 0, baseTestWalletA, baseTestGateway, 10_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	if rows := baseTransfersForUsers(t, db, userIDs); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
}

func TestBaseClaimIsNotADeposit(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 100, logs: []types.Log{
		baseTransferLog(100, 0, baseTestGateway, baseTestWalletA, 10_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	if rows := baseTransfersForUsers(t, db, userIDs); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
}

func TestBaseFeeRecipientHistoryExcludesOldAndNewRecipients(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 105, logs: []types.Log{
		baseFeeRecipientUpdatedLog(101, baseTestOldGateway, baseTestOldFee, baseTestFee),
		baseTransferLog(104, 0, baseTestWalletA, baseTestOldFee, 5_000_000),
	}}
	exclusions, err := LoadBaseExclusions(context.Background(), baseGatewayReaderFake{feeRecipient: baseTestFee}, rpc, db,
		baseTestGateway.Hex(), []string{baseTestOldGateway.Hex()}, baseTestLaunch, 2)
	if err != nil {
		t.Fatalf("LoadBaseExclusions: %v", err)
	}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, exclusions, baseTestLaunch, 20); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	if rows := baseTransfersForUsers(t, db, userIDs); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
	for _, address := range []common.Address{baseTestGateway, baseTestOldGateway, baseTestFee, baseTestOldFee} {
		if !exclusions.Addresses[address] {
			t.Errorf("address %s is not excluded", address.Hex())
		}
	}
	assertQueryWidths(t, rpc.queries, baseFeeRecipientUpdatedTopic, 2)
}

func TestBaseFeeRecipientHistoryResumesAndKeepsRecipients(t *testing.T) {
	db, _ := baseTransferTestDB(t)
	rpc := &baseLogReaderFake{finalized: 105, logs: []types.Log{
		baseFeeRecipientUpdatedLog(101, baseTestOldGateway, baseTestOldFee, baseTestFee),
	}}
	if _, err := LoadBaseExclusions(t.Context(), baseGatewayReaderFake{feeRecipient: baseTestFee}, rpc, db,
		baseTestGateway.Hex(), []string{baseTestOldGateway.Hex()}, baseTestLaunch, 20); err != nil {
		t.Fatal(err)
	}

	rpc.finalized = 110
	rpc.logs = append(rpc.logs, baseFeeRecipientUpdatedLog(108, baseTestGateway, baseTestFee, baseTestExchange))
	rpc.queries = nil
	exclusions, err := LoadBaseExclusions(t.Context(), baseGatewayReaderFake{feeRecipient: baseTestExchange}, rpc, db,
		baseTestGateway.Hex(), []string{baseTestOldGateway.Hex()}, baseTestLaunch, 20)
	if err != nil {
		t.Fatal(err)
	}
	if !exclusions.Addresses[baseTestOldFee] || !exclusions.Addresses[baseTestExchange] {
		t.Fatalf("exclusions = %v, want old and new fee recipients", exclusions.Addresses)
	}
	if got := queryRanges(rpc.queries, baseFeeRecipientUpdatedTopic); !reflect.DeepEqual(got, [][2]uint64{{106, 110}}) {
		t.Fatalf("second scan ranges = %v, want [[106 110]]", got)
	}
}

func TestBaseWalletToWalletIsStoredThenExcludedAtCompute(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 100, logs: []types.Log{
		baseTransferLog(100, 0, baseTestWalletA, baseTestWalletB, 3_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}

	rows := baseTransfersForUsers(t, db, userIDs)
	if len(rows) != 1 || rows[0].Direction != "withdrawal" || rows[0].Counterparty != wallet.Normalize(baseTestWalletB.Hex()) {
		t.Fatalf("transfers = %+v, want the stored withdrawal to wallet B", rows)
	}
	baseInsertWallet(t, db, baseTestWalletB)
	window := newDayWindow(baseBlockTimestamp(100))
	transfers, err := loadTransferMetrics(t.Context(), db, window)
	if err != nil {
		t.Fatal(err)
	}
	if transfers.WithdrawalCount.Base != 0 || transfers.WithdrawalVolume.Base != 0 {
		t.Fatalf("computed withdrawals = %+v, want wallet-to-wallet row excluded", transfers)
	}
	users, err := loadUserMetrics(t.Context(), db, window)
	if err != nil {
		t.Fatal(err)
	}
	if users.TransactingDAUBase != 0 || users.TransactingDAUTotal != 0 {
		t.Fatalf("computed transacting DAU = %+v, want wallet-to-wallet row excluded", users)
	}
}

func TestBaseSelfTransferIsSkipped(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 100, logs: []types.Log{
		baseTransferLog(100, 0, baseTestWalletA, baseTestWalletA, 3_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	if rows := baseTransfersForUsers(t, db, userIDs); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
}

func TestBaseStartBlockIsFoundAndCached(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 120}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("first IndexBaseTransfers: %v", err)
	}
	firstHeaderReads := totalHeaderReads(rpc.headerHits)
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("second IndexBaseTransfers: %v", err)
	}

	assertBaseCursor(t, db, baseStartBlockCursor, "100")
	if got := totalHeaderReads(rpc.headerHits) - firstHeaderReads; got != 1 {
		t.Fatalf("second run header reads = %d, want only the finalized header", got)
	}
}

func TestBaseUsesOnlyFinalizedBlocks(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 102, logs: []types.Log{
		baseTransferLog(103, 0, baseTestExchange, baseTestWalletA, 1_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}

	if rows := baseTransfersForUsers(t, db, userIDs); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want no unfinalized transfer", rows)
	}
	assertBaseCursor(t, db, baseBlockCursor, "102")
	assertTransferQueryRanges(t, rpc.queries, [][2]uint64{{100, 102}, {100, 102}})
}

func TestBaseNewWalletBackfillsBeforeGlobalCursor(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 105, logs: []types.Log{
		baseTransferLog(101, 0, baseTestExchange, baseTestWalletB, 1_000_000),
	}}
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 2); err != nil {
		t.Fatalf("index wallet A: %v", err)
	}

	userIDs = append(userIDs, baseInsertWallet(t, db, baseTestWalletB))
	failed := false
	rpc.filterErr = func(query ethereum.FilterQuery) error {
		if !failed && query.FromBlock.Uint64() == 102 {
			failed = true
			return errors.New("RPC unavailable")
		}
		return nil
	}
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 2); err == nil {
		t.Fatal("backfill succeeded after its second range failed")
	}

	rows := baseTransfersForUsers(t, db, userIDs)
	if len(rows) != 1 || rows[0].Wallet != wallet.Normalize(baseTestWalletB.Hex()) {
		t.Fatalf("transfers = %+v, want wallet B's backfilled deposit", rows)
	}
	assertBaseCursor(t, db, baseWalletCursorKey(baseTestWalletB), "101")
	assertBaseCursor(t, db, baseIndexedThroughCursor, baseBlockTimestamp(101).Format(time.RFC3339))

	rpc.filterErr = nil
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 2); err != nil {
		t.Fatalf("finish wallet B backfill: %v", err)
	}
	assertBaseCursor(t, db, baseWalletCursorKey(baseTestWalletB), "105")
	assertBaseCursor(t, db, baseIndexedThroughCursor, baseBlockTimestamp(105).Format(time.RFC3339))
}

func TestBaseRPCErrorInSecondRangeKeepsFirstRangeCursor(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 103}
	rpc.filterErr = func(query ethereum.FilterQuery) error {
		if query.FromBlock.Uint64() == 102 {
			return errors.New("RPC unavailable")
		}
		return nil
	}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 2); err == nil {
		t.Fatal("IndexBaseTransfers succeeded after its second range failed")
	}
	assertBaseCursor(t, db, baseBlockCursor, "101")
	assertBaseCursor(t, db, baseWalletCursorKey(baseTestWalletA), "101")
	assertBaseCursor(t, db, baseIndexedThroughCursor, baseBlockTimestamp(101).Format(time.RFC3339))
}

func TestBaseRangeLimitErrorHalvesAndRetries(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 107}
	rpc.filterErr = func(query ethereum.FilterQuery) error {
		if query.ToBlock.Uint64()-query.FromBlock.Uint64()+1 > 2 {
			return errors.New("query range too large")
		}
		return nil
	}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 8); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	assertBaseCursor(t, db, baseBlockCursor, "107")
	assertTransferQueryRangesPrefix(t, rpc.queries, [][2]uint64{{100, 107}, {100, 103}, {100, 101}})
}

func TestBaseRangeLimitWithBlockNumber429StillHalves(t *testing.T) {
	var attempts [][2]uint64
	err := scanBaseRanges(t.Context(), 34_290_000, 34_290_007, 8, func(start, end uint64) error {
		attempts = append(attempts, [2]uint64{start, end})
		if end-start+1 > 2 {
			return fmt.Errorf("read Base logs for blocks %d-%d: %w", start, end, errors.New("query range too large"))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	want := [][2]uint64{{34_290_000, 34_290_007}, {34_290_000, 34_290_003}, {34_290_000, 34_290_001}}
	if len(attempts) < len(want) {
		t.Fatalf("range attempts = %v, want prefix %v", attempts, want)
	}
	if !reflect.DeepEqual(attempts[:len(want)], want) {
		t.Fatalf("range attempts = %v, want prefix %v", attempts, want)
	}
}

func TestBaseRangeLimitMatcherRejectsRateLimits(t *testing.T) {
	tests := []error{
		errors.New("rate limit exceeded"),
		errors.New("too many requests"),
		errors.New("HTTP 429"),
		fmt.Errorf("filter logs: %w", gethrpc.HTTPError{
			StatusCode: http.StatusTooManyRequests,
			Status:     "upstream rejected request",
			Body:       []byte("query range too large"),
		}),
	}
	for _, err := range tests {
		if isBaseRangeLimitError(err) {
			t.Errorf("%q matched a block-range limit", err)
		}
	}
}

func baseTestTimeout() error {
	return &url.Error{Op: "Post", URL: "https://base.example/rpc", Err: context.DeadlineExceeded}
}

func TestBaseTimeoutHalvesRangeAndRetries(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 100 + 16_000 - 1}
	rpc.filterErr = func(query ethereum.FilterQuery) error {
		if query.ToBlock.Uint64()-query.FromBlock.Uint64()+1 > 4_000 {
			return baseTestTimeout()
		}
		return nil
	}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 16_000); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	assertBaseCursor(t, db, baseBlockCursor, "16099")
	assertTransferQueryRangesPrefix(t, rpc.queries, [][2]uint64{{100, 16_099}, {100, 8_099}, {100, 4_099}})
}

func TestBaseTimeoutStopsHalvingAtTheFloor(t *testing.T) {
	var widths []uint64
	err := scanBaseRanges(t.Context(), 100, 100+16_000-1, 16_000, func(start, end uint64) error {
		widths = append(widths, end-start+1)
		return fmt.Errorf("read Base logs: %w", baseTestTimeout())
	})
	if err == nil {
		t.Fatal("scanBaseRanges succeeded with an endpoint that never answers")
	}
	want := []uint64{16_000, 8_000, 4_000, baseTimeoutRangeFloor}
	if !reflect.DeepEqual(widths, want) {
		t.Fatalf("range widths = %v, want %v", widths, want)
	}

	widths = nil
	err = scanBaseRanges(t.Context(), 100, 100+5_000-1, 5_000, func(start, end uint64) error {
		widths = append(widths, end-start+1)
		return baseTestTimeout()
	})
	if err == nil || !reflect.DeepEqual(widths, []uint64{5_000, 2_500, baseTimeoutRangeFloor}) {
		t.Fatalf("range widths = %v, error = %v; want the last attempt at the floor", widths, err)
	}
}

func TestBaseTimeoutAfterTheStepEndsDoesNotHalve(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	attempts := 0
	err := scanBaseRanges(ctx, 100, 100+16_000-1, 16_000, func(uint64, uint64) error {
		attempts++
		cancel()
		return baseTestTimeout()
	})
	if err == nil || attempts != 1 {
		t.Fatalf("attempts = %d, error = %v; want one attempt and its error", attempts, err)
	}
}

func TestBaseStalledEndpointHalvesRange(t *testing.T) {
	release := make(chan struct{})
	var mu sync.Mutex
	var widths []uint64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		var call struct {
			ID     json.RawMessage `json:"id"`
			Params []struct {
				FromBlock string `json:"fromBlock"`
				ToBlock   string `json:"toBlock"`
			} `json:"params"`
		}
		if err := json.NewDecoder(request.Body).Decode(&call); err != nil || len(call.Params) != 1 {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		from, _ := strconv.ParseUint(strings.TrimPrefix(call.Params[0].FromBlock, "0x"), 16, 64)
		to, _ := strconv.ParseUint(strings.TrimPrefix(call.Params[0].ToBlock, "0x"), 16, 64)
		mu.Lock()
		widths = append(widths, to-from+1)
		mu.Unlock()
		if to-from+1 > 4_000 {
			select {
			case <-release:
			case <-request.Context().Done():
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":[]}`, call.ID)
	}))
	defer server.Close()
	defer close(release)
	rpcClient, err := gethrpc.DialOptions(t.Context(), server.URL, gethrpc.WithHTTPClient(&http.Client{Timeout: 100 * time.Millisecond}))
	if err != nil {
		t.Fatal(err)
	}
	client := ethclient.NewClient(rpcClient)
	defer client.Close()

	err = scanBaseRanges(t.Context(), 100, 100+16_000-1, 16_000, func(start, end uint64) error {
		_, filterErr := client.FilterLogs(t.Context(), ethereum.FilterQuery{
			FromBlock: new(big.Int).SetUint64(start), ToBlock: new(big.Int).SetUint64(end),
		})
		if filterErr != nil {
			return fmt.Errorf("read Base USDC transfer logs for blocks %d-%d: %w", start, end, filterErr)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("scanBaseRanges: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	// Each range after the first starts wide again.
	want := []uint64{16_000, 8_000, 4_000, 12_000, 6_000, 3_000, 9_000, 4_500, 2_250, 6_750, 3_375, 3_375}
	if !reflect.DeepEqual(widths, want) {
		t.Fatalf("range widths = %v, want %v", widths, want)
	}
}

func TestBaseRangeMatchers(t *testing.T) {
	timeouts := []error{
		baseTestTimeout(),
		fmt.Errorf("read Base logs: %w", context.DeadlineExceeded),
		gethrpc.HTTPError{StatusCode: http.StatusGatewayTimeout, Status: "504 Gateway Timeout"},
		errors.New("query timeout exceeded"),
		errors.New("request timed out"),
	}
	for _, err := range timeouts {
		if !isBaseTimeoutError(err) {
			t.Errorf("%q did not match a timeout", err)
		}
		if isBaseRangeLimitError(err) {
			t.Errorf("%q matched a block-range limit, so it has no floor", err)
		}
	}
	for _, err := range []error{
		errors.New("RPC unavailable"),
		gethrpc.HTTPError{StatusCode: http.StatusTooManyRequests, Status: "429", Body: []byte("request timed out")},
	} {
		if isBaseTimeoutError(err) {
			t.Errorf("%q matched a timeout", err)
		}
	}
	for _, err := range []error{
		errors.New("Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range"),
		errors.New("query exceeds max results 20000"),
		errors.New("response is too large"),
	} {
		if !isBaseRangeLimitError(err) {
			t.Errorf("%q did not match a response-size limit", err)
		}
	}
}

func TestBaseNewWalletStartsOneDayBeforeUserCreation(t *testing.T) {
	createdAt := baseTestLaunch.Add(24*time.Hour + 100*time.Second)
	db, userIDs := baseTransferTestDBAt(t, createdAt, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 205, logs: []types.Log{
		baseTransferLog(199, 0, baseTestExchange, baseTestWalletA, 1_000_000),
		baseTransferLog(200, 0, baseTestExchange, baseTestWalletA, 2_000_000),
	}}

	if err := IndexBaseTransfers(t.Context(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 20); err != nil {
		t.Fatal(err)
	}
	rows := baseTransfersForUsers(t, db, userIDs)
	if len(rows) != 1 || rows[0].Amount != 2_000_000 {
		t.Fatalf("transfers = %+v, want only the transfer at the user cutoff", rows)
	}
	if got := queryRanges(rpc.queries, baseTransferTopic); len(got) == 0 || got[0][0] != 200 {
		t.Fatalf("transfer ranges = %v, want first range at block 200", got)
	}
}

func baseTestWalletSet(count int) []common.Address {
	addresses := make([]common.Address, count)
	for i := range addresses {
		addresses[i] = common.BigToAddress(big.NewInt(int64(1_000 + i)))
	}
	return addresses
}

func transferTopicCounts(queries []ethereum.FilterQuery) []int {
	var counts []int
	for _, query := range queries {
		if isQueryForTopic(query, baseTransferTopic) {
			counts = append(counts, transferWalletTopicCount(query))
		}
	}
	return counts
}

func TestBaseOneRequestHoldsOneThousandWallets(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletSet(1_001)...)
	rpc := &baseLogReaderFake{finalized: 100}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	if got, want := transferTopicCounts(rpc.queries), []int{1_000, 1_000, 1, 1}; !reflect.DeepEqual(got, want) {
		t.Fatalf("wallet topic batch sizes = %v, want %v", got, want)
	}
}

func TestBaseRefusedWalletListHalvesAndRetries(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletSet(450)...)
	rpc := &baseLogReaderFake{finalized: 100}
	rpc.filterErr = func(query ethereum.FilterQuery) error {
		if transferWalletTopicCount(query) > 120 {
			return gethrpc.HTTPError{StatusCode: http.StatusRequestEntityTooLarge, Status: "413 Request Entity Too Large"}
		}
		return nil
	}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	// Each accepted list is read in the two directions. The 450 wallets are 4 lists of 112 and one of 2.
	want := []int{450, 225, 112, 112, 112, 112, 112, 112, 112, 112, 2, 2}
	if got := transferTopicCounts(rpc.queries); !reflect.DeepEqual(got, want) {
		t.Fatalf("wallet topic batch sizes = %v, want %v", got, want)
	}
	assertBaseCursor(t, db, baseBlockCursor, "100")
}

func TestBaseRefusedWalletListStopsHalvingAtTheFloor(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletSet(450)...)
	rpc := &baseLogReaderFake{finalized: 100}
	rpc.filterErr = func(query ethereum.FilterQuery) error {
		if isQueryForTopic(query, baseTransferTopic) {
			return errors.New("exceeded max topics")
		}
		return nil
	}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err == nil {
		t.Fatal("IndexBaseTransfers succeeded with every wallet list refused")
	}
	want := []int{450, 225, 112, baseWalletTopicBatchFloor}
	if got := transferTopicCounts(rpc.queries); !reflect.DeepEqual(got, want) {
		t.Fatalf("wallet topic batch sizes = %v, want %v", got, want)
	}
}

func TestBaseRangeRefusalAndTimeoutKeepTheWalletList(t *testing.T) {
	for name, refusal := range map[string]error{
		"range":   errors.New("query range too large"),
		"timeout": baseTestTimeout(),
	} {
		t.Run(name, func(t *testing.T) {
			db, _ := baseTransferTestDB(t, baseTestWalletSet(150)...)
			rpc := &baseLogReaderFake{finalized: 100 + 8_000 - 1}
			rpc.filterErr = func(query ethereum.FilterQuery) error {
				if query.ToBlock.Uint64()-query.FromBlock.Uint64()+1 > 4_000 {
					return refusal
				}
				return nil
			}
			if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 8_000); err != nil {
				t.Fatalf("IndexBaseTransfers: %v", err)
			}
			assertTransferQueryRangesPrefix(t, rpc.queries, [][2]uint64{{100, 8_099}, {100, 4_099}})
			for _, count := range transferTopicCounts(rpc.queries) {
				if count != 150 {
					t.Fatalf("wallet topic batch sizes = %v, want 150 in each request", transferTopicCounts(rpc.queries))
				}
			}
		})
	}
}

func TestBaseTopicLimitMatcher(t *testing.T) {
	for _, err := range []error{
		gethrpc.HTTPError{StatusCode: http.StatusRequestEntityTooLarge, Status: "413"},
		gethrpc.HTTPError{StatusCode: http.StatusBadRequest, Status: "400 Bad Request"},
		fmt.Errorf("read Base USDC transfer logs for blocks 1-2: %w", &baseTestRPCError{code: -32602, message: "invalid params"}),
		errors.New("exceeded max topics"),
		errors.New("topics limit exceeded"),
		errors.New("request body too large"),
	} {
		if !isBaseTopicLimitError(err) {
			t.Errorf("%q did not match a wallet-list refusal", err)
		}
	}
	for _, err := range []error{
		&baseTestRPCError{code: -32602, message: "Log response size exceeded"},
		gethrpc.HTTPError{StatusCode: http.StatusTooManyRequests, Status: "429"},
		baseTestTimeout(),
		errors.New("RPC unavailable"),
	} {
		if isBaseTopicLimitError(err) {
			t.Errorf("%q matched a wallet-list refusal", err)
		}
	}
}

type baseTestRPCError struct {
	code    int
	message string
}

func (e *baseTestRPCError) Error() string  { return e.message }
func (e *baseTestRPCError) ErrorCode() int { return e.code }

func TestBaseEmptyWalletSetAdvancesIndexedThroughCursor(t *testing.T) {
	db, _ := baseTransferTestDB(t)
	rpc := &baseLogReaderFake{finalized: 105}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	assertBaseCursorMissing(t, db, baseBlockCursor)
	assertBaseCursor(t, db, baseIndexedThroughCursor, baseBlockTimestamp(105).Format(time.RFC3339))
	if len(rpc.queries) != 0 {
		t.Fatalf("log queries = %d, want none", len(rpc.queries))
	}
}

func TestBaseFinalizedBlockBeforeStartAdvancesIndexedThroughCursor(t *testing.T) {
	db, _ := baseTransferTestDB(t)
	rpc := &baseLogReaderFake{finalized: 99}
	if err := IndexBaseTransfers(t.Context(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("IndexBaseTransfers: %v", err)
	}
	assertBaseCursor(t, db, baseIndexedThroughCursor, baseBlockTimestamp(99).Format(time.RFC3339))
}

func TestBaseHeadBehindCursorDoesNothing(t *testing.T) {
	db, _ := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 102}
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("first IndexBaseTransfers: %v", err)
	}

	rpc.finalized = 101
	rpc.queries = nil
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 10); err != nil {
		t.Fatalf("second IndexBaseTransfers: %v", err)
	}
	assertBaseCursor(t, db, baseBlockCursor, "102")
	if len(rpc.queries) != 0 {
		t.Fatalf("log queries = %d, want none", len(rpc.queries))
	}
}

func TestBaseCursorAdvancesAndRerunIsIdempotent(t *testing.T) {
	db, userIDs := baseTransferTestDB(t, baseTestWalletA)
	rpc := &baseLogReaderFake{finalized: 102, logs: []types.Log{
		baseTransferLog(101, 0, baseTestExchange, baseTestWalletA, 1_000_000),
	}}

	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 2); err != nil {
		t.Fatalf("first IndexBaseTransfers: %v", err)
	}
	if err := IndexBaseTransfers(context.Background(), rpc, db, baseTestUSDC, baseTestExclusions(), baseTestLaunch, 2); err != nil {
		t.Fatalf("second IndexBaseTransfers: %v", err)
	}

	if rows := baseTransfersForUsers(t, db, userIDs); len(rows) != 1 {
		t.Fatalf("transfers = %+v, want one idempotent row", rows)
	}
	assertBaseCursor(t, db, baseBlockCursor, "102")
	assertBaseCursor(t, db, baseWalletCursorKey(baseTestWalletA), "102")
	assertBaseCursor(t, db, baseIndexedThroughCursor, baseBlockTimestamp(102).Format(time.RFC3339))
	if rpc.headerHits[101] != 1 {
		t.Errorf("block 101 header reads = %d, want 1", rpc.headerHits[101])
	}
}

func baseTransferTestDB(t *testing.T, addresses ...common.Address) (*gorm.DB, []models.UserID) {
	return baseTransferTestDBAt(t, baseTestLaunch, addresses...)
}

func baseTransferTestDBAt(t *testing.T, createdAt time.Time, addresses ...common.Address) (*gorm.DB, []models.UserID) {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the Base transfer test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := st.(interface{ Gorm() *gorm.DB }).Gorm().DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	if err := db.Exec("SELECT pg_advisory_xact_lock(?)", int64(4_807_202_611)).Error; err != nil {
		t.Fatal(err)
	}
	globalKeys := []string{baseStartBlockCursor, baseBlockCursor, baseIndexedThroughCursor, baseFeeRecipientsCursor, baseFeeRecipientsBlock}
	if err := db.Where("key IN ? OR key LIKE ?", globalKeys, baseWalletCursorPrefix+"%").Delete(&models.KPICursor{}).Error; err != nil {
		t.Fatal(err)
	}
	userIDs := make([]models.UserID, 0, len(addresses))
	for _, address := range addresses {
		userIDs = append(userIDs, baseInsertWalletAt(t, db, address, createdAt))
	}
	return db, userIDs
}

func baseInsertWallet(t *testing.T, db *gorm.DB, address common.Address) models.UserID {
	return baseInsertWalletAt(t, db, address, baseTestLaunch)
}

func baseInsertWalletAt(t *testing.T, db *gorm.DB, address common.Address, createdAt time.Time) models.UserID {
	t.Helper()
	userID := models.UserID("did:privy:kpi-base-" + uuid.NewString())
	if err := db.Exec(
		"INSERT INTO users (privy_user_id, username, created_at, updated_at) VALUES (?, ?, ?, ?)",
		userID, "kpi-base-"+uuid.NewString(), createdAt, createdAt,
	).Error; err != nil {
		t.Fatal(err)
	}
	row := models.KPIWallet{
		UserID: userID, Family: uint8(chainidentity.FamilyEVM), Address: address.Hex(), SyncedAt: baseTestLaunch,
	}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return userID
}

func baseTransfersForUsers(t *testing.T, db *gorm.DB, userIDs []models.UserID) []models.KPITransfer {
	t.Helper()
	var rows []models.KPITransfer
	if err := db.Where("user_id IN ?", userIDs).Order("direction, wallet").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	return rows
}

func baseTestExclusions() BaseExclusions {
	return BaseExclusions{Addresses: map[common.Address]bool{baseTestGateway: true}}
}

func baseTransferLog(block uint64, index uint, from, to common.Address, amount int64) types.Log {
	return types.Log{
		Address:     baseTestUSDC,
		Topics:      []common.Hash{baseTransferTopic, addressTopic(from), addressTopic(to)},
		Data:        common.LeftPadBytes(big.NewInt(amount).Bytes(), 32),
		BlockNumber: block,
		TxHash:      common.BigToHash(new(big.Int).SetUint64(block*100 + uint64(index) + 1)),
		Index:       index,
	}
}

func baseFeeRecipientUpdatedLog(block uint64, gatewayAddress, oldRecipient, newRecipient common.Address) types.Log {
	return types.Log{
		Address: gatewayAddress,
		Topics: []common.Hash{
			baseFeeRecipientUpdatedTopic,
			addressTopic(oldRecipient),
			addressTopic(newRecipient),
		},
		BlockNumber: block,
	}
}

func addressTopic(address common.Address) common.Hash {
	return common.BytesToHash(common.LeftPadBytes(address.Bytes(), common.HashLength))
}

func baseLogMatches(entry types.Log, query ethereum.FilterQuery) bool {
	if query.FromBlock != nil && entry.BlockNumber < query.FromBlock.Uint64() {
		return false
	}
	if query.ToBlock != nil && entry.BlockNumber > query.ToBlock.Uint64() {
		return false
	}
	if len(query.Addresses) > 0 && !containsAddress(query.Addresses, entry.Address) {
		return false
	}
	for i, alternatives := range query.Topics {
		if len(alternatives) == 0 {
			continue
		}
		if i >= len(entry.Topics) || !containsHash(alternatives, entry.Topics[i]) {
			return false
		}
	}
	return true
}

func containsAddress(addresses []common.Address, want common.Address) bool {
	for _, address := range addresses {
		if address == want {
			return true
		}
	}
	return false
}

func containsHash(hashes []common.Hash, want common.Hash) bool {
	for _, hash := range hashes {
		if hash == want {
			return true
		}
	}
	return false
}

func assertBaseCursor(t *testing.T, db *gorm.DB, key, want string) {
	t.Helper()
	var cursor models.KPICursor
	if err := db.First(&cursor, "key = ?", key).Error; err != nil {
		t.Fatal(err)
	}
	if cursor.Value != want {
		t.Fatalf("cursor %s = %q, want %q", key, cursor.Value, want)
	}
}

func assertBaseCursorMissing(t *testing.T, db *gorm.DB, key string) {
	t.Helper()
	var cursor models.KPICursor
	err := db.First(&cursor, "key = ?", key).Error
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("cursor %s error = %v, want record not found", key, err)
	}
}

func assertTransferQueryRanges(t *testing.T, queries []ethereum.FilterQuery, want [][2]uint64) {
	t.Helper()
	got := queryRanges(queries, baseTransferTopic)
	if len(got) != len(want) {
		t.Fatalf("transfer query ranges = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("transfer query ranges = %v, want %v", got, want)
		}
	}
}

func assertTransferQueryRangesPrefix(t *testing.T, queries []ethereum.FilterQuery, want [][2]uint64) {
	t.Helper()
	got := queryRanges(queries, baseTransferTopic)
	if len(got) < len(want) {
		t.Fatalf("transfer query ranges = %v, want prefix %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("transfer query ranges = %v, want prefix %v", got, want)
		}
	}
}

func queryRanges(queries []ethereum.FilterQuery, topic common.Hash) [][2]uint64 {
	var got [][2]uint64
	for _, query := range queries {
		if isQueryForTopic(query, topic) {
			got = append(got, [2]uint64{query.FromBlock.Uint64(), query.ToBlock.Uint64()})
		}
	}
	return got
}

func assertQueryWidths(t *testing.T, queries []ethereum.FilterQuery, topic common.Hash, maxWidth uint64) {
	t.Helper()
	for _, blocks := range queryRanges(queries, topic) {
		if blocks[1]-blocks[0]+1 > maxWidth {
			t.Fatalf("query range = %v, want width at most %d", blocks, maxWidth)
		}
	}
}

func isQueryForTopic(query ethereum.FilterQuery, topic common.Hash) bool {
	return len(query.Topics) > 0 && len(query.Topics[0]) > 0 && query.Topics[0][0] == topic
}

func transferWalletTopicCount(query ethereum.FilterQuery) int {
	if len(query.Topics) == 2 {
		return len(query.Topics[1])
	}
	return len(query.Topics[2])
}

func totalHeaderReads(hits map[uint64]int) int {
	total := 0
	for _, count := range hits {
		total += count
	}
	return total
}

func baseBlockTimestamp(block uint64) time.Time {
	return baseTestGenesis.Add(time.Duration(block) * time.Second)
}
