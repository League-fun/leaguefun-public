package kpireport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"net"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	gethrpc "github.com/ethereum/go-ethereum/rpc"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

const (
	baseStartBlockCursor     = "base:start_block"
	baseBlockCursor          = "base:block"
	baseIndexedThroughCursor = "base:indexed_through"
	baseWalletCursorPrefix   = "base:wallet:"
	baseFeeRecipientsCursor  = "base:fee_recipients"
	baseFeeRecipientsBlock   = "base:fee_recipients_block"
	// docs/DECISIONS.md, 2026-11-16, "KPI reporter RPC cost", row 3.
	baseWalletTopicBatch      = 1000
	baseWalletTopicBatchFloor = 100
	// A timeout does not prove that the range is too wide: the endpoint can be
	// down. 2,000 blocks is the range that the first production backfill read.
	baseTimeoutRangeFloor uint64 = 2000
)

var (
	baseTransferTopic            = crypto.Keccak256Hash([]byte("Transfer(address,address,uint256)"))
	baseFeeRecipientUpdatedTopic = crypto.Keccak256Hash([]byte("FeeRecipientUpdated(address,address)"))
	baseRateLimitStatusPattern   = regexp.MustCompile(`\b(?:http(?: status)?|status(?: code)?)\s*:?\s*429\b|\b429\s+too many requests\b`)
)

type GatewayReader interface {
	FeeRecipient(opts *bind.CallOpts) (common.Address, error)
}

type LogReader interface {
	FilterLogs(ctx context.Context, query ethereum.FilterQuery) ([]types.Log, error)
	HeaderByNumber(ctx context.Context, number *big.Int) (*types.Header, error)
}

type BaseExclusions struct {
	Addresses map[common.Address]bool
}

type baseWalletState struct {
	row       models.KPIWallet
	createdAt *time.Time
	address   common.Address
	topic     common.Hash
	cursor    uint64
	cursorSet bool
}

func LoadBaseExclusions(
	ctx context.Context,
	gw GatewayReader,
	rpc LogReader,
	db *gorm.DB,
	gatewayAddress string,
	previousGatewayAddresses []string,
	launch time.Time,
	maxRange uint64,
) (BaseExclusions, error) {
	if maxRange == 0 {
		return BaseExclusions{}, fmt.Errorf("load Base exclusions: max range must be positive")
	}
	addresses, err := configuredGatewayAddresses(gatewayAddress, previousGatewayAddresses)
	if err != nil {
		return BaseExclusions{}, err
	}
	result := BaseExclusions{Addresses: make(map[common.Address]bool, len(addresses)+1)}
	for _, address := range addresses {
		result.Addresses[address] = true
	}
	feeRecipient, err := gw.FeeRecipient(&bind.CallOpts{Context: ctx})
	if err != nil {
		return BaseExclusions{}, fmt.Errorf("read current Base fee recipient: %w", err)
	}
	result.Addresses[feeRecipient] = true
	recipients := map[common.Address]bool{feeRecipient: true}
	storedRecipients, scannedBlock, scanned, err := loadBaseFeeRecipientProgress(ctx, db)
	if err != nil {
		return BaseExclusions{}, err
	}
	for _, address := range storedRecipients {
		result.Addresses[address] = true
		recipients[address] = true
	}

	headerTimes := make(map[uint64]time.Time)
	finalized, err := finalizedBaseBlock(ctx, rpc, headerTimes)
	if err != nil {
		return BaseExclusions{}, err
	}
	start, available, err := loadBaseStartBlock(ctx, rpc, db, launch, finalized, headerTimes)
	if err != nil {
		return BaseExclusions{}, err
	}
	if !available || start > finalized {
		return result, nil
	}
	if scanned {
		if scannedBlock >= finalized {
			return result, nil
		}
		start = max(start, scannedBlock+1)
	}
	err = scanBaseRanges(ctx, start, finalized, maxRange, func(from, to uint64) error {
		logs, filterErr := rpc.FilterLogs(ctx, ethereum.FilterQuery{
			FromBlock: new(big.Int).SetUint64(from),
			ToBlock:   new(big.Int).SetUint64(to),
			Addresses: addresses,
			Topics:    [][]common.Hash{{baseFeeRecipientUpdatedTopic}},
		})
		if filterErr != nil {
			return fmt.Errorf("read Base fee recipient history for blocks %d-%d: %w", from, to, filterErr)
		}
		for _, entry := range logs {
			if len(entry.Topics) != 3 {
				return fmt.Errorf("decode FeeRecipientUpdated log %s:%d: got %d topics", entry.TxHash.Hex(), entry.Index, len(entry.Topics))
			}
			oldRecipient := common.BytesToAddress(entry.Topics[1].Bytes())
			newRecipient := common.BytesToAddress(entry.Topics[2].Bytes())
			result.Addresses[oldRecipient] = true
			result.Addresses[newRecipient] = true
			recipients[oldRecipient] = true
			recipients[newRecipient] = true
		}
		return nil
	})
	if err != nil {
		return BaseExclusions{}, err
	}
	if err := storeBaseFeeRecipientProgress(ctx, db, recipients, finalized); err != nil {
		return BaseExclusions{}, err
	}
	return result, nil
}

func loadBaseFeeRecipientProgress(ctx context.Context, db *gorm.DB) ([]common.Address, uint64, bool, error) {
	var rows []models.KPICursor
	if err := db.WithContext(ctx).Where("key IN ?", []string{baseFeeRecipientsCursor, baseFeeRecipientsBlock}).Find(&rows).Error; err != nil {
		return nil, 0, false, fmt.Errorf("read Base fee recipient progress: %w", err)
	}
	values := make(map[string]string, len(rows))
	for _, row := range rows {
		values[row.Key] = row.Value
	}
	var recipients []string
	if raw := values[baseFeeRecipientsCursor]; raw != "" {
		if err := json.Unmarshal([]byte(raw), &recipients); err != nil {
			return nil, 0, false, fmt.Errorf("decode Base fee recipients: %w", err)
		}
	}
	addresses := make([]common.Address, 0, len(recipients))
	for _, value := range recipients {
		if !common.IsHexAddress(value) {
			return nil, 0, false, fmt.Errorf("decode Base fee recipient %q: invalid EVM address", value)
		}
		addresses = append(addresses, common.HexToAddress(value))
	}
	blockValue, ok := values[baseFeeRecipientsBlock]
	if !ok {
		return addresses, 0, false, nil
	}
	block, err := strconv.ParseUint(blockValue, 10, 64)
	if err != nil {
		return nil, 0, false, fmt.Errorf("parse Base fee recipient cursor %q: %w", blockValue, err)
	}
	return addresses, block, true, nil
}

func storeBaseFeeRecipientProgress(ctx context.Context, db *gorm.DB, addresses map[common.Address]bool, block uint64) error {
	values := make([]string, 0, len(addresses))
	for address := range addresses {
		values = append(values, address.Hex())
	}
	sort.Strings(values)
	raw, err := json.Marshal(values)
	if err != nil {
		return fmt.Errorf("encode Base fee recipients: %w", err)
	}
	cursors := []models.KPICursor{
		{Key: baseFeeRecipientsCursor, Value: string(raw), UpdatedAt: time.Now().UTC()},
		newBaseCursor(baseFeeRecipientsBlock, block),
	}
	if err := writeCursors(ctx, db, cursors); err != nil {
		return fmt.Errorf("store Base fee recipient progress: %w", err)
	}
	return nil
}

func IndexBaseTransfers(
	ctx context.Context,
	rpc LogReader,
	db *gorm.DB,
	usdc common.Address,
	exclusions BaseExclusions,
	launch time.Time,
	maxRange uint64,
) error {
	if maxRange == 0 {
		return fmt.Errorf("index Base transfers: max range must be positive")
	}
	headerTimes := make(map[uint64]time.Time)
	finalized, err := finalizedBaseBlock(ctx, rpc, headerTimes)
	if err != nil {
		return err
	}
	startBlock, available, err := loadBaseStartBlock(ctx, rpc, db, launch, finalized, headerTimes)
	if err != nil {
		return err
	}
	if !available || startBlock > finalized {
		return writeBaseIndexedThrough(ctx, db, headerTimes[finalized])
	}
	wallets, err := loadBaseWallets(ctx, db)
	if err != nil {
		return err
	}
	if len(wallets) == 0 {
		return writeBaseIndexedThrough(ctx, db, headerTimes[finalized])
	}
	if err := initializeBaseWalletCursors(ctx, rpc, db, wallets, startBlock, headerTimes); err != nil {
		return err
	}

	globalBlock, globalSet, err := readBaseCursorBlock(ctx, db, baseBlockCursor)
	if err != nil {
		return err
	}
	if !globalSet {
		if err := backfillBaseWallets(ctx, rpc, db, usdc, exclusions.Addresses, wallets, finalized, maxRange, true, headerTimes); err != nil {
			return err
		}
		return nil
	}
	backfillThrough := min(globalBlock, finalized)
	if err := backfillBaseWallets(ctx, rpc, db, usdc, exclusions.Addresses, wallets, backfillThrough, maxRange, false, headerTimes); err != nil {
		return err
	}
	if globalBlock >= finalized {
		return nil
	}

	from := globalBlock + 1
	return scanBaseWalletRange(ctx, rpc, db, usdc, exclusions.Addresses, wallets, wallets, from, finalized, maxRange, true, headerTimes)
}

func writeBaseIndexedThrough(ctx context.Context, db *gorm.DB, indexedThrough time.Time) error {
	if indexedThrough.IsZero() {
		return fmt.Errorf("store Base indexed-through cursor: finalized block time is unavailable")
	}
	cursor := models.KPICursor{
		Key: baseIndexedThroughCursor, Value: indexedThrough.UTC().Format(time.RFC3339), UpdatedAt: time.Now().UTC(),
	}
	if err := writeCursors(ctx, db, []models.KPICursor{cursor}); err != nil {
		return fmt.Errorf("store Base indexed-through cursor: %w", err)
	}
	return nil
}

func configuredGatewayAddresses(current string, previous []string) ([]common.Address, error) {
	raw := make([]string, 0, len(previous)+1)
	raw = append(raw, current)
	raw = append(raw, previous...)
	addresses := make([]common.Address, 0, len(raw))
	seen := make(map[common.Address]bool, len(raw))
	for _, value := range raw {
		if !common.IsHexAddress(value) {
			return nil, fmt.Errorf("load Base exclusions: invalid Gateway address %q", value)
		}
		address := common.HexToAddress(value)
		if seen[address] {
			continue
		}
		seen[address] = true
		addresses = append(addresses, address)
	}
	return addresses, nil
}

func finalizedBaseBlock(ctx context.Context, rpc LogReader, cache map[uint64]time.Time) (uint64, error) {
	header, err := rpc.HeaderByNumber(ctx, big.NewInt(int64(gethrpc.FinalizedBlockNumber)))
	if err != nil {
		return 0, fmt.Errorf("read finalized Base block: %w", err)
	}
	if header == nil || header.Number == nil || header.Number.Sign() < 0 {
		return 0, fmt.Errorf("read finalized Base block: RPC returned an invalid header")
	}
	block := header.Number.Uint64()
	value, err := baseHeaderTime(header, block)
	if err != nil {
		return 0, fmt.Errorf("read finalized Base block: %w", err)
	}
	cache[block] = value
	return block, nil
}

func loadBaseStartBlock(
	ctx context.Context,
	rpc LogReader,
	db *gorm.DB,
	launch time.Time,
	finalized uint64,
	cache map[uint64]time.Time,
) (uint64, bool, error) {
	block, found, err := readBaseCursorBlock(ctx, db, baseStartBlockCursor)
	if err != nil || found {
		return block, found, err
	}
	finalizedTime, ok := cache[finalized]
	if !ok {
		finalizedTime, err = baseBlockTime(ctx, rpc, finalized, cache)
		if err != nil {
			return 0, false, err
		}
	}
	if finalizedTime.Before(launch) {
		return 0, false, nil
	}

	low, err := baseBlockAtOrAfter(ctx, rpc, launch, finalized, cache)
	if err != nil {
		return 0, false, err
	}
	if err := writeCursors(ctx, db, []models.KPICursor{newBaseCursor(baseStartBlockCursor, low)}); err != nil {
		return 0, false, fmt.Errorf("store Base start block: %w", err)
	}
	return low, true, nil
}

func baseBlockAtOrAfter(ctx context.Context, rpc LogReader, cutoff time.Time, finalized uint64, cache map[uint64]time.Time) (uint64, error) {
	low, high := uint64(0), finalized
	for low < high {
		middle := low + (high-low)/2
		blockTime, readErr := baseBlockTime(ctx, rpc, middle, cache)
		if readErr != nil {
			return 0, readErr
		}
		if blockTime.Before(cutoff) {
			low = middle + 1
		} else {
			high = middle
		}
	}
	return low, nil
}

func loadBaseWallets(ctx context.Context, db *gorm.DB) ([]*baseWalletState, error) {
	type walletRow struct {
		models.KPIWallet
		UserCreatedAt *time.Time `gorm:"column:user_created_at"`
	}
	var rows []walletRow
	if err := db.WithContext(ctx).Table("kpi_wallets").
		Select("kpi_wallets.*", "users.created_at AS user_created_at").
		Joins("LEFT JOIN users ON users.privy_user_id = kpi_wallets.user_id").
		Where("kpi_wallets.family = ?", uint8(chainidentity.FamilyEVM)).
		Order("kpi_wallets.address").Scan(&rows).Error; err != nil {
		return nil, fmt.Errorf("list Base KPI wallets: %w", err)
	}
	keys := make([]string, 0, len(rows))
	addresses := make([]common.Address, 0, len(rows))
	for _, row := range rows {
		if !common.IsHexAddress(row.Address) {
			return nil, fmt.Errorf("parse Base KPI wallet %q: invalid EVM address", row.Address)
		}
		address := common.HexToAddress(row.KPIWallet.Address)
		addresses = append(addresses, address)
		keys = append(keys, baseWalletCursorKey(address))
	}
	var cursorRows []models.KPICursor
	if len(keys) > 0 {
		if err := db.WithContext(ctx).Where("key IN ?", keys).Find(&cursorRows).Error; err != nil {
			return nil, fmt.Errorf("read Base wallet cursors: %w", err)
		}
	}
	cursors := make(map[string]models.KPICursor, len(cursorRows))
	for _, cursor := range cursorRows {
		cursors[cursor.Key] = cursor
	}
	wallets := make([]*baseWalletState, 0, len(rows))
	for i, row := range rows {
		address := addresses[i]
		cursorRow, found := cursors[baseWalletCursorKey(address)]
		cursor := uint64(0)
		if found {
			var err error
			cursor, err = strconv.ParseUint(cursorRow.Value, 10, 64)
			if err != nil {
				return nil, fmt.Errorf("parse Base cursor %q value %q: %w", cursorRow.Key, cursorRow.Value, err)
			}
		}
		wallets = append(wallets, &baseWalletState{
			row:       row.KPIWallet,
			createdAt: row.UserCreatedAt,
			address:   address,
			topic:     common.BytesToHash(common.LeftPadBytes(address.Bytes(), common.HashLength)),
			cursor:    cursor,
			cursorSet: found,
		})
	}
	return wallets, nil
}

func initializeBaseWalletCursors(
	ctx context.Context,
	rpc LogReader,
	db *gorm.DB,
	wallets []*baseWalletState,
	startBlock uint64,
	cache map[uint64]time.Time,
) error {
	var added []*baseWalletState
	for _, state := range wallets {
		if !state.cursorSet {
			walletStart := startBlock
			if state.createdAt != nil {
				cutoff := state.createdAt.UTC().Add(-24 * time.Hour)
				startTime, err := baseBlockTime(ctx, rpc, startBlock, cache)
				if err != nil {
					return err
				}
				if cutoff.After(startTime) {
					finalized := uint64(0)
					for block := range cache {
						finalized = max(finalized, block)
					}
					walletStart, err = baseBlockAtOrAfter(ctx, rpc, cutoff, finalized, cache)
					if err != nil {
						return err
					}
				}
			}
			if walletStart > 0 {
				state.cursor = walletStart - 1
				state.cursorSet = true
			}
			added = append(added, state)
		}
	}
	if len(added) == 0 {
		return nil
	}
	minimum, ok := minimumBaseWalletCursor(wallets)
	if !ok {
		return nil
	}
	indexedThrough, err := baseBlockTime(ctx, rpc, minimum, cache)
	if err != nil {
		return err
	}
	return writeBaseProgress(ctx, db, nil, added, nil, minimum, indexedThrough)
}

func backfillBaseWallets(
	ctx context.Context,
	rpc LogReader,
	db *gorm.DB,
	usdc common.Address,
	exclusions map[common.Address]bool,
	wallets []*baseWalletState,
	globalBlock uint64,
	maxRange uint64,
	advanceGlobal bool,
	cache map[uint64]time.Time,
) error {
	groups := make(map[uint64][]*baseWalletState)
	for _, state := range wallets {
		if !state.cursorSet {
			groups[0] = append(groups[0], state)
			continue
		}
		if state.cursor >= globalBlock {
			continue
		}
		groups[state.cursor+1] = append(groups[state.cursor+1], state)
	}
	starts := make([]uint64, 0, len(groups))
	for start := range groups {
		starts = append(starts, start)
	}
	sort.Slice(starts, func(i, j int) bool { return starts[i] < starts[j] })
	for _, start := range starts {
		if err := scanBaseWalletRange(ctx, rpc, db, usdc, exclusions, wallets, groups[start], start, globalBlock, maxRange, advanceGlobal, cache); err != nil {
			return err
		}
	}
	return nil
}

func scanBaseWalletRange(
	ctx context.Context,
	rpc LogReader,
	db *gorm.DB,
	usdc common.Address,
	exclusions map[common.Address]bool,
	allWallets []*baseWalletState,
	scanWallets []*baseWalletState,
	from uint64,
	to uint64,
	maxRange uint64,
	advanceGlobal bool,
	cache map[uint64]time.Time,
) error {
	return scanBaseRanges(ctx, from, to, maxRange, func(start, end uint64) error {
		rows, err := readBaseTransferRange(ctx, rpc, usdc, scanWallets, exclusions, start, end, cache)
		if err != nil {
			return err
		}
		for _, state := range scanWallets {
			if !state.cursorSet || state.cursor < end {
				state.cursor = end
				state.cursorSet = true
			}
		}
		minimum, ok := minimumBaseWalletCursor(allWallets)
		if !ok {
			return fmt.Errorf("index Base transfers: a wallet has no cursor")
		}
		indexedThrough, err := baseBlockTime(ctx, rpc, minimum, cache)
		if err != nil {
			return err
		}
		var global *uint64
		if advanceGlobal {
			global = &end
		}
		return writeBaseProgress(ctx, db, rows, scanWallets, global, minimum, indexedThrough)
	})
}

// scanBaseRanges reads from..to in ranges of at most maxRange blocks. It halves
// a range that the endpoint refuses or does not answer in time. The next range
// starts at maxRange again.
func scanBaseRanges(ctx context.Context, from, to, maxRange uint64, read func(uint64, uint64) error) error {
	for start := from; start <= to; {
		end := boundedRangeEnd(start, to, maxRange)
		for {
			err := read(start, end)
			if err == nil {
				break
			}
			width, ok := narrowerBaseRange(ctx, err, end-start+1)
			if !ok {
				return err
			}
			end = start + width - 1
		}
		if end == to {
			break
		}
		start = end + 1
	}
	return nil
}

func narrowerBaseRange(ctx context.Context, err error, width uint64) (uint64, bool) {
	// An ended step or a shutdown is not an answer about the range.
	if ctx.Err() != nil || width <= 1 {
		return 0, false
	}
	if isBaseRangeLimitError(err) {
		return width / 2, true
	}
	if !isBaseTimeoutError(err) || width <= baseTimeoutRangeFloor {
		return 0, false
	}
	return max(width/2, baseTimeoutRangeFloor), true
}

func isBaseTimeoutError(err error) bool {
	if isBaseRateLimitError(err) {
		return false
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var httpError gethrpc.HTTPError
	if errors.As(err, &httpError) &&
		(httpError.StatusCode == http.StatusRequestTimeout || httpError.StatusCode == http.StatusGatewayTimeout) {
		return true
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "timeout") || strings.Contains(message, "timed out")
}

func isBaseRangeLimitError(err error) bool {
	if isBaseRateLimitError(err) {
		return false
	}
	message := strings.ToLower(err.Error())
	for _, fragment := range []string{
		"too many results",
		"range too large",
		"range is too large",
		"block range",
		"query returned more than",
		"response size exceeded",
		"response too large",
		"response is too large",
		"exceeds max results",
		"result set too large",
		"limit exceeded",
		"limited to a",
		"please limit",
		"maximum block range",
		"max block range",
	} {
		if strings.Contains(message, fragment) {
			return true
		}
	}
	return false
}

func isBaseRateLimitError(err error) bool {
	var httpError gethrpc.HTTPError
	if errors.As(err, &httpError) && httpError.StatusCode == http.StatusTooManyRequests {
		return true
	}
	var httpErrorPointer *gethrpc.HTTPError
	if errors.As(err, &httpErrorPointer) && httpErrorPointer.StatusCode == http.StatusTooManyRequests {
		return true
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "rate limit") ||
		strings.Contains(message, "rate-limit") ||
		strings.Contains(message, "too many requests") ||
		baseRateLimitStatusPattern.MatchString(message)
}

func readBaseTransferRange(
	ctx context.Context,
	rpc LogReader,
	usdc common.Address,
	walletStates []*baseWalletState,
	exclusions map[common.Address]bool,
	start uint64,
	end uint64,
	headerTimes map[uint64]time.Time,
) ([]models.KPITransfer, error) {
	wallets := make(map[common.Address]models.KPIWallet, len(walletStates))
	for _, state := range walletStates {
		wallets[state.address] = state.row
	}
	var rows []models.KPITransfer
	batch := baseWalletTopicBatch
	for offset := 0; offset < len(walletStates); {
		batchEnd := min(offset+batch, len(walletStates))
		topics := make([]common.Hash, 0, batchEnd-offset)
		for _, state := range walletStates[offset:batchEnd] {
			topics = append(topics, state.topic)
		}
		withdrawals, err := readBaseDirection(ctx, rpc, usdc, wallets, exclusions, start, end, topics, true, headerTimes)
		var deposits []models.KPITransfer
		if err == nil {
			deposits, err = readBaseDirection(ctx, rpc, usdc, wallets, exclusions, start, end, topics, false, headerTimes)
		}
		if err != nil {
			// The smaller list stays for the rest of this block range, so one
			// refusal costs one request and not one for each list.
			if len(topics) > baseWalletTopicBatchFloor && ctx.Err() == nil && isBaseTopicLimitError(err) {
				batch = max(len(topics)/2, baseWalletTopicBatchFloor)
				continue
			}
			return nil, err
		}
		rows = append(rows, withdrawals...)
		rows = append(rows, deposits...)
		offset = batchEnd
	}
	return rows, nil
}

// isBaseTopicLimitError reports a refusal of the request itself, not of its
// block range or its answer. No provider documents the answer for a topic list
// that is too long, so this accepts each form of "bad or too large request".
func isBaseTopicLimitError(err error) bool {
	if isBaseRateLimitError(err) || isBaseTimeoutError(err) {
		return false
	}
	message := strings.ToLower(err.Error())
	// A message that names the topics is not a range refusal, whatever else it says.
	if strings.Contains(message, "topic") {
		return true
	}
	if isBaseRangeLimitError(err) {
		return false
	}
	var httpError gethrpc.HTTPError
	if errors.As(err, &httpError) {
		switch httpError.StatusCode {
		case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusRequestURITooLong,
			http.StatusRequestHeaderFieldsTooLarge:
			return true
		}
	}
	var rpcError gethrpc.Error
	if errors.As(err, &rpcError) {
		// -32600 is "invalid request" and -32602 is "invalid params" in JSON-RPC 2.0.
		if code := rpcError.ErrorCode(); code == -32600 || code == -32602 {
			return true
		}
	}
	for _, fragment := range []string{
		"request entity too large",
		"payload too large",
		"request body too large",
		"request too large",
		"too many addresses",
	} {
		if strings.Contains(message, fragment) {
			return true
		}
	}
	return false
}

func readBaseDirection(
	ctx context.Context,
	rpc LogReader,
	usdc common.Address,
	wallets map[common.Address]models.KPIWallet,
	exclusions map[common.Address]bool,
	start uint64,
	end uint64,
	walletTopics []common.Hash,
	withdrawal bool,
	headerTimes map[uint64]time.Time,
) ([]models.KPITransfer, error) {
	topics := [][]common.Hash{{baseTransferTopic}, walletTopics}
	if !withdrawal {
		topics = [][]common.Hash{{baseTransferTopic}, nil, walletTopics}
	}
	logs, err := rpc.FilterLogs(ctx, ethereum.FilterQuery{
		FromBlock: new(big.Int).SetUint64(start),
		ToBlock:   new(big.Int).SetUint64(end),
		Addresses: []common.Address{usdc},
		Topics:    topics,
	})
	if err != nil {
		return nil, fmt.Errorf("read Base USDC transfer logs for blocks %d-%d: %w", start, end, err)
	}
	rows := make([]models.KPITransfer, 0, len(logs))
	for _, entry := range logs {
		row, included, decodeErr := baseTransferRow(ctx, rpc, entry, wallets, exclusions, withdrawal, headerTimes)
		if decodeErr != nil {
			return nil, decodeErr
		}
		if included {
			rows = append(rows, row)
		}
	}
	return rows, nil
}

func baseTransferRow(
	ctx context.Context,
	rpc LogReader,
	entry types.Log,
	wallets map[common.Address]models.KPIWallet,
	exclusions map[common.Address]bool,
	withdrawal bool,
	headerTimes map[uint64]time.Time,
) (models.KPITransfer, bool, error) {
	if len(entry.Topics) != 3 || len(entry.Data) != common.HashLength {
		return models.KPITransfer{}, false, fmt.Errorf("decode Base transfer log %s:%d: malformed event", entry.TxHash.Hex(), entry.Index)
	}
	from := common.BytesToAddress(entry.Topics[1].Bytes())
	to := common.BytesToAddress(entry.Topics[2].Bytes())
	if from == to {
		return models.KPITransfer{}, false, nil
	}
	walletAddress, counterparty, direction := to, from, "deposit"
	if withdrawal {
		walletAddress, counterparty, direction = from, to, "withdrawal"
	}
	owner, ok := wallets[walletAddress]
	if !ok || exclusions[counterparty] {
		return models.KPITransfer{}, false, nil
	}
	amount := new(big.Int).SetBytes(entry.Data)
	if !amount.IsInt64() {
		return models.KPITransfer{}, false, fmt.Errorf("decode Base transfer log %s:%d: amount exceeds BIGINT", entry.TxHash.Hex(), entry.Index)
	}
	blockTime, err := baseBlockTime(ctx, rpc, entry.BlockNumber, headerTimes)
	if err != nil {
		return models.KPITransfer{}, false, err
	}
	return models.KPITransfer{
		Family:       uint8(chainidentity.FamilyEVM),
		TxID:         entry.TxHash.Hex(),
		Idx:          int(entry.Index),
		UserID:       owner.UserID,
		Wallet:       wallet.Normalize(walletAddress.Hex()),
		Counterparty: wallet.Normalize(counterparty.Hex()),
		Direction:    direction,
		Amount:       amount.Int64(),
		BlockTime:    blockTime,
	}, true, nil
}

func baseBlockTime(ctx context.Context, rpc LogReader, block uint64, cache map[uint64]time.Time) (time.Time, error) {
	if value, ok := cache[block]; ok {
		return value, nil
	}
	header, err := rpc.HeaderByNumber(ctx, new(big.Int).SetUint64(block))
	if err != nil {
		return time.Time{}, fmt.Errorf("read Base block %d header: %w", block, err)
	}
	value, err := baseHeaderTime(header, block)
	if err != nil {
		return time.Time{}, fmt.Errorf("read Base block %d header: %w", block, err)
	}
	cache[block] = value
	return value, nil
}

func baseHeaderTime(header *types.Header, block uint64) (time.Time, error) {
	if header == nil || header.Number == nil || header.Number.Uint64() != block {
		return time.Time{}, fmt.Errorf("RPC returned a different block")
	}
	if header.Time > math.MaxInt64 {
		return time.Time{}, fmt.Errorf("timestamp is too large")
	}
	return time.Unix(int64(header.Time), 0).UTC(), nil
}

func readBaseCursorBlock(ctx context.Context, db *gorm.DB, key string) (uint64, bool, error) {
	var cursor models.KPICursor
	err := db.WithContext(ctx).First(&cursor, "key = ?", key).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("read Base cursor %q: %w", key, err)
	}
	block, err := strconv.ParseUint(cursor.Value, 10, 64)
	if err != nil {
		return 0, false, fmt.Errorf("parse Base cursor %q value %q: %w", key, cursor.Value, err)
	}
	return block, true, nil
}

func minimumBaseWalletCursor(wallets []*baseWalletState) (uint64, bool) {
	minimum := uint64(math.MaxUint64)
	for _, state := range wallets {
		if !state.cursorSet {
			return 0, false
		}
		if state.cursor < minimum {
			minimum = state.cursor
		}
	}
	return minimum, len(wallets) > 0
}

func writeBaseProgress(
	ctx context.Context,
	db *gorm.DB,
	rows []models.KPITransfer,
	wallets []*baseWalletState,
	globalBlock *uint64,
	indexedBlock uint64,
	indexedThrough time.Time,
) error {
	cursors := make([]models.KPICursor, 0, len(wallets)+2)
	for _, state := range wallets {
		cursors = append(cursors, newBaseCursor(baseWalletCursorKey(state.address), state.cursor))
	}
	if globalBlock != nil {
		cursors = append(cursors, newBaseCursor(baseBlockCursor, *globalBlock))
	}
	cursors = append(cursors, models.KPICursor{
		Key: baseIndexedThroughCursor, Value: indexedThrough.Format(time.RFC3339), UpdatedAt: time.Now().UTC(),
	})
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if len(rows) > 0 {
			if createErr := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&rows).Error; createErr != nil {
				return createErr
			}
		}
		return upsertCursors(tx, cursors)
	})
	if err != nil {
		return fmt.Errorf("store Base transfers through block %d: %w", indexedBlock, err)
	}
	return nil
}

func newBaseCursor(key string, block uint64) models.KPICursor {
	return models.KPICursor{Key: key, Value: strconv.FormatUint(block, 10), UpdatedAt: time.Now().UTC()}
}

func baseWalletCursorKey(address common.Address) string {
	return baseWalletCursorPrefix + wallet.Normalize(address.Hex())
}

func boundedRangeEnd(start, latest, limit uint64) uint64 {
	if latest-start < limit {
		return latest
	}
	return start + limit - 1
}
