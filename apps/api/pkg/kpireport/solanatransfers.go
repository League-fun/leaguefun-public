package kpireport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

const (
	solanaAccountCursorPrefix  = "solana:account:"
	solanaAccountTimePrefix    = "time:"
	solanaIndexedThroughCursor = "solana:indexed_through"
	solanaFullPollCursor       = "solana:full_poll_through"
	solanaSignaturePage        = 1000
)

type SolanaReader interface {
	Call(ctx context.Context, method string, params []any, result any) error
	Slot(ctx context.Context, commitment solanatx.Commitment) (uint64, error)
	BlockTime(ctx context.Context, slot uint64) (int64, error)
}

type solanaDeploymentState struct {
	programs   map[string]bool
	exclusions map[string]bool
	mints      []solanaMint
}

type solanaMint struct {
	mint         solanatx.PublicKey
	tokenProgram solanatx.PublicKey
}

type solanaAccountState struct {
	wallet         models.KPIWallet
	scanStart      time.Time
	account        solanatx.PublicKey
	mint           solanatx.PublicKey
	tokenProgram   solanatx.PublicKey
	cursor         string
	cursorExists   bool
	scannedThrough time.Time
}

type solanaSignatureInfo struct {
	Signature string          `json:"signature"`
	Slot      uint64          `json:"slot"`
	BlockTime *int64          `json:"blockTime"`
	Err       json.RawMessage `json:"err"`
}

type solanaTransaction struct {
	Slot      uint64 `json:"slot"`
	BlockTime *int64 `json:"blockTime"`
	Meta      *struct {
		Err               json.RawMessage      `json:"err"`
		PreTokenBalances  []solanaTokenBalance `json:"preTokenBalances"`
		PostTokenBalances []solanaTokenBalance `json:"postTokenBalances"`
		InnerInstructions []struct {
			Index        int                 `json:"index"`
			Instructions []solanaInstruction `json:"instructions"`
		} `json:"innerInstructions"`
	} `json:"meta"`
	Transaction struct {
		Message struct {
			AccountKeys  []json.RawMessage   `json:"accountKeys"`
			Instructions []solanaInstruction `json:"instructions"`
		} `json:"message"`
	} `json:"transaction"`
}

// Parsed stays raw: other programs return other shapes, such as a string for
// SPL Memo, so only a token-program instruction is decoded.
type solanaInstruction struct {
	ProgramID string          `json:"programId"`
	Parsed    json.RawMessage `json:"parsed"`
}

type solanaTokenInstruction struct {
	Type string `json:"type"`
	Info struct {
		Account     string `json:"account"`
		Source      string `json:"source"`
		Destination string `json:"destination"`
		Amount      string `json:"amount"`
		TokenAmount struct {
			Amount string `json:"amount"`
		} `json:"tokenAmount"`
	} `json:"info"`
}

type solanaTokenBalance struct {
	AccountIndex int    `json:"accountIndex"`
	Mint         string `json:"mint"`
	Owner        string `json:"owner"`
	TokenAmount  struct {
		Amount string `json:"amount"`
	} `json:"uiTokenAmount"`
}

// IndexSolanaTransfers polls every token account once for each UTC day, and on
// each forced run. Other runs read only the accounts that have no cursor.
// docs/DECISIONS.md, 2026-11-16, "KPI reporter RPC cost", row 1.
func IndexSolanaTransfers(
	ctx context.Context,
	rpc SolanaReader,
	db *gorm.DB,
	deps []config.SolanaDeployment,
	launch time.Time,
	now time.Time,
	force bool,
) error {
	deployment, err := loadSolanaDeployments(deps)
	if err != nil {
		return err
	}
	fullPollThrough, err := readSolanaFullPoll(ctx, db)
	if err != nil {
		return err
	}
	// The gate compares the finalized time, not the clock: a poll that
	// finalized before midnight does not cover the day that closed.
	today := now.UTC().Truncate(24 * time.Hour)
	fullPoll := force || fullPollThrough.Before(today)
	wallets, err := loadSolanaWallets(ctx, db)
	if err != nil {
		return err
	}
	accounts, err := loadSolanaAccounts(ctx, db, wallets, deployment.mints)
	if err != nil {
		return err
	}
	if !fullPoll {
		accounts = slices.DeleteFunc(accounts, func(account *solanaAccountState) bool { return account.cursorExists })
		if len(accounts) == 0 {
			return storeSolanaIndexedThrough(ctx, db, fullPollThrough)
		}
	}
	finalizedSlot, err := rpc.Slot(ctx, solanatx.Finalized)
	if err != nil {
		return fmt.Errorf("read finalized Solana slot: %w", err)
	}
	finalizedUnix, err := rpc.BlockTime(ctx, finalizedSlot)
	if err != nil {
		return fmt.Errorf("read finalized Solana slot %d time: %w", finalizedSlot, err)
	}
	indexedThrough := time.Unix(finalizedUnix, 0).UTC()
	if err := initializeSolanaAccountCoverage(ctx, db, accounts, launch.UTC()); err != nil {
		return err
	}
	var accountErrors []error
	for _, account := range accounts {
		if err := indexSolanaAccount(ctx, rpc, db, account, deployment, launch.UTC(), finalizedSlot, indexedThrough); err != nil {
			accountErrors = append(accountErrors, err)
		}
	}
	if len(accountErrors) > 0 {
		return errors.Join(accountErrors...)
	}
	if !fullPoll {
		// The accounts that this run skipped are read only through the last
		// full poll.
		return storeSolanaIndexedThrough(ctx, db, fullPollThrough)
	}
	return storeSolanaFullPoll(ctx, db, indexedThrough)
}

func readSolanaFullPoll(ctx context.Context, db *gorm.DB) (time.Time, error) {
	var cursor models.KPICursor
	err := db.WithContext(ctx).First(&cursor, "key = ?", solanaFullPollCursor).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return time.Time{}, nil
	}
	if err != nil {
		return time.Time{}, fmt.Errorf("read Solana full-poll cursor: %w", err)
	}
	fullPollThrough, err := time.Parse(time.RFC3339, cursor.Value)
	if err != nil {
		return time.Time{}, fmt.Errorf("parse Solana full-poll cursor %q: %w", cursor.Value, err)
	}
	return fullPollThrough, nil
}

func storeSolanaFullPoll(ctx context.Context, db *gorm.DB, indexedThrough time.Time) error {
	value := indexedThrough.Format(time.RFC3339)
	if err := writeCursors(ctx, db, []models.KPICursor{
		newSolanaCursor(solanaIndexedThroughCursor, value), newSolanaCursor(solanaFullPollCursor, value),
	}); err != nil {
		return fmt.Errorf("store Solana full-poll cursors: %w", err)
	}
	return nil
}

func storeSolanaIndexedThrough(ctx context.Context, db *gorm.DB, indexedThrough time.Time) error {
	if err := writeCursors(ctx, db, []models.KPICursor{newSolanaCursor(solanaIndexedThroughCursor, indexedThrough.Format(time.RFC3339))}); err != nil {
		return fmt.Errorf("store Solana indexed-through cursor: %w", err)
	}
	return nil
}

type solanaWalletRow struct {
	models.KPIWallet
	UserCreatedAt *time.Time `gorm:"column:user_created_at"`
}

func loadSolanaWallets(ctx context.Context, db *gorm.DB) ([]solanaWalletRow, error) {
	var wallets []solanaWalletRow
	if err := db.WithContext(ctx).Table("kpi_wallets").
		Select("kpi_wallets.*", "users.created_at AS user_created_at").
		Joins("LEFT JOIN users ON users.privy_user_id = kpi_wallets.user_id").
		Where("kpi_wallets.family = ?", uint8(chainidentity.FamilySolana)).
		Order("kpi_wallets.address").Scan(&wallets).Error; err != nil {
		return nil, fmt.Errorf("list Solana KPI wallets: %w", err)
	}
	for _, wallet := range wallets {
		if _, err := solanatx.ParsePublicKey(wallet.KPIWallet.Address); err != nil {
			return nil, fmt.Errorf("parse Solana KPI wallet %q: %w", wallet.Address, err)
		}
	}
	return wallets, nil
}

func loadSolanaDeployments(deps []config.SolanaDeployment) (solanaDeploymentState, error) {
	state := solanaDeploymentState{programs: make(map[string]bool), exclusions: make(map[string]bool)}
	seenMints := make(map[string]bool)
	for _, dep := range deps {
		program, err := parseSolanaConfigKey("program", dep.Program)
		if err != nil {
			return solanaDeploymentState{}, err
		}
		mint, err := parseSolanaConfigKey("payment mint", dep.PaymentMint)
		if err != nil {
			return solanaDeploymentState{}, err
		}
		tokenProgram, err := parseSolanaConfigKey("token program", dep.TokenProgram)
		if err != nil {
			return solanaDeploymentState{}, err
		}
		treasury, err := parseSolanaConfigKey("treasury vault", dep.TreasuryVault)
		if err != nil {
			return solanaDeploymentState{}, err
		}
		fee, err := parseSolanaConfigKey("fee destination", dep.FeeDestination)
		if err != nil {
			return solanaDeploymentState{}, err
		}
		state.programs[program.String()] = true
		state.exclusions[treasury.String()] = true
		state.exclusions[fee.String()] = true
		mintKey := mint.String() + ":" + tokenProgram.String()
		if !seenMints[mintKey] {
			seenMints[mintKey] = true
			state.mints = append(state.mints, solanaMint{mint: mint, tokenProgram: tokenProgram})
		}
	}
	return state, nil
}

func parseSolanaConfigKey(label, value string) (solanatx.PublicKey, error) {
	key, err := solanatx.ParsePublicKey(value)
	if err != nil {
		return solanatx.PublicKey{}, fmt.Errorf("parse Solana deployment %s %q: %w", label, value, err)
	}
	return key, nil
}

func loadSolanaAccounts(
	ctx context.Context,
	db *gorm.DB,
	wallets []solanaWalletRow,
	mints []solanaMint,
) ([]*solanaAccountState, error) {
	accounts := make([]*solanaAccountState, 0, len(wallets)*len(mints))
	keys := make([]string, 0, cap(accounts))
	seen := make(map[string]bool)
	for _, wallet := range wallets {
		owner, _ := solanatx.ParsePublicKey(wallet.KPIWallet.Address)
		for _, mint := range mints {
			account, err := solanatx.AssociatedTokenAddress(owner, mint.mint, mint.tokenProgram)
			if err != nil {
				return nil, fmt.Errorf("derive token account for Solana wallet %s: %w", wallet.KPIWallet.Address, err)
			}
			if seen[account.String()] {
				continue
			}
			seen[account.String()] = true
			scanStart := time.Time{}
			if wallet.UserCreatedAt != nil {
				scanStart = wallet.UserCreatedAt.UTC().Add(-24 * time.Hour)
			}
			accounts = append(accounts, &solanaAccountState{
				wallet: wallet.KPIWallet, account: account, mint: mint.mint, tokenProgram: mint.tokenProgram, scanStart: scanStart,
			})
			keys = append(keys, solanaAccountCursorKey(account))
		}
	}
	var cursors []models.KPICursor
	if len(keys) > 0 {
		if err := db.WithContext(ctx).Where("key IN ?", keys).Find(&cursors).Error; err != nil {
			return nil, fmt.Errorf("read Solana account cursors: %w", err)
		}
	}
	byKey := make(map[string]string, len(cursors))
	for _, cursor := range cursors {
		byKey[cursor.Key] = cursor.Value
	}
	for _, account := range accounts {
		value, exists := byKey[solanaAccountCursorKey(account.account)]
		account.cursorExists = exists
		if !exists {
			continue
		}
		if _, err := solanatx.ParseSignature(value); err == nil {
			account.cursor = value
			continue
		}
		if !strings.HasPrefix(value, solanaAccountTimePrefix) {
			return nil, fmt.Errorf("parse Solana cursor %q value %q: invalid progress marker", solanaAccountCursorKey(account.account), value)
		}
		scannedThrough, err := time.Parse(time.RFC3339, strings.TrimPrefix(value, solanaAccountTimePrefix))
		if err != nil {
			return nil, fmt.Errorf("parse Solana cursor %q value %q: %w", solanaAccountCursorKey(account.account), value, err)
		}
		account.scannedThrough = scannedThrough
	}
	return accounts, nil
}

func initializeSolanaAccountCoverage(
	ctx context.Context,
	db *gorm.DB,
	accounts []*solanaAccountState,
	launch time.Time,
) error {
	minimum := time.Time{}
	for _, account := range accounts {
		if account.cursorExists {
			continue
		}
		start := launch
		if account.scanStart.After(start) {
			start = account.scanStart
		}
		if minimum.IsZero() || start.Before(minimum) {
			minimum = start
		}
	}
	if minimum.IsZero() {
		return nil
	}
	var cursor models.KPICursor
	err := db.WithContext(ctx).First(&cursor, "key = ?", solanaIndexedThroughCursor).Error
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return fmt.Errorf("read Solana indexed-through cursor: %w", err)
	}
	if err == nil {
		indexedThrough, parseErr := time.Parse(time.RFC3339, cursor.Value)
		if parseErr != nil {
			return fmt.Errorf("parse Solana indexed-through cursor %q: %w", cursor.Value, parseErr)
		}
		if !minimum.Before(indexedThrough) {
			return nil
		}
	}
	if err := writeCursors(ctx, db, []models.KPICursor{newSolanaCursor(solanaIndexedThroughCursor, minimum.Format(time.RFC3339))}); err != nil {
		return fmt.Errorf("initialize Solana account coverage: %w", err)
	}
	return nil
}

func indexSolanaAccount(
	ctx context.Context,
	rpc SolanaReader,
	db *gorm.DB,
	account *solanaAccountState,
	deployment solanaDeploymentState,
	launch time.Time,
	finalizedSlot uint64,
	indexedThrough time.Time,
) error {
	scanStart := launch
	if account.scanStart.After(scanStart) {
		scanStart = account.scanStart
	}
	if account.scannedThrough.After(scanStart) {
		scanStart = account.scannedThrough
	}
	signatures, nextCursor, err := readSolanaSignatures(ctx, rpc, account, scanStart, finalizedSlot)
	if err != nil {
		return err
	}
	slices.Reverse(signatures)
	rows := make([]models.KPITransfer, 0, len(signatures))
	for _, signature := range signatures {
		if !solanaJSONNull(signature.Err) {
			continue
		}
		transferRows, err := readSolanaTransfers(ctx, rpc, signature.Signature, account, deployment, scanStart)
		if err != nil {
			return err
		}
		rows = append(rows, transferRows...)
	}
	if nextCursor == "" {
		nextCursor = account.cursor
	}
	if nextCursor == "" {
		nextCursor = solanaAccountTimePrefix + indexedThrough.Format(time.RFC3339)
	}
	account.cursor, account.cursorExists = nextCursor, true
	if err := writeSolanaProgress(ctx, db, rows, account); err != nil {
		return fmt.Errorf("store Solana transfers for token account %s: %w", account.account, err)
	}
	return nil
}

func readSolanaSignatures(
	ctx context.Context,
	rpc SolanaReader,
	account *solanaAccountState,
	launch time.Time,
	finalizedSlot uint64,
) ([]solanaSignatureInfo, string, error) {
	var found []solanaSignatureInfo
	var before string
	var nextCursor string
	for {
		options := map[string]any{
			"commitment":     string(solanatx.Finalized),
			"limit":          solanaSignaturePage,
			"minContextSlot": finalizedSlot,
		}
		if before != "" {
			options["before"] = before
		}
		if account.cursor != "" {
			options["until"] = account.cursor
		}
		var page []solanaSignatureInfo
		if err := rpc.Call(ctx, "getSignaturesForAddress", []any{account.account.String(), options}, &page); err != nil {
			return nil, "", fmt.Errorf("read signatures for Solana token account %s: %w", account.account, err)
		}
		if len(page) > 0 && nextCursor == "" {
			nextCursor = page[0].Signature
		}
		stop := false
		for _, signature := range page {
			if _, err := solanatx.ParseSignature(signature.Signature); err != nil {
				return nil, "", fmt.Errorf("parse signature for Solana token account %s: %w", account.account, err)
			}
			if account.cursor != "" && signature.Signature == account.cursor {
				stop = true
				break
			}
			if signature.BlockTime != nil && time.Unix(*signature.BlockTime, 0).UTC().Before(launch) {
				stop = true
				break
			}
			found = append(found, signature)
		}
		if stop || len(page) < solanaSignaturePage {
			return found, nextCursor, nil
		}
		before = page[len(page)-1].Signature
	}
}

func readSolanaTransfers(
	ctx context.Context,
	rpc SolanaReader,
	signature string,
	account *solanaAccountState,
	deployment solanaDeploymentState,
	launch time.Time,
) ([]models.KPITransfer, error) {
	var transaction *solanaTransaction
	options := map[string]any{
		"commitment": string(solanatx.Finalized), "encoding": "jsonParsed", "maxSupportedTransactionVersion": 0,
	}
	if err := rpc.Call(ctx, "getTransaction", []any{signature, options}, &transaction); err != nil {
		return nil, fmt.Errorf("read finalized Solana transaction %s: %w", signature, err)
	}
	if transaction == nil {
		return nil, fmt.Errorf("finalized Solana transaction %s is unavailable", signature)
	}
	if transaction.Meta == nil {
		return nil, fmt.Errorf("finalized Solana transaction %s has no metadata", signature)
	}
	if !solanaJSONNull(transaction.Meta.Err) {
		return nil, nil
	}
	if transaction.BlockTime == nil {
		return nil, fmt.Errorf("finalized Solana transaction %s has no block time", signature)
	}
	blockTime := time.Unix(*transaction.BlockTime, 0).UTC()
	if blockTime.Before(launch) || solanaInvokesProgram(transaction, deployment.programs) {
		return nil, nil
	}
	accountKeys, err := solanaAccountKeys(transaction.Transaction.Message.AccountKeys)
	if err != nil {
		return nil, fmt.Errorf("decode Solana transaction %s: %w", signature, err)
	}
	accountIndex := slices.Index(accountKeys, account.account.String())
	if accountIndex < 0 {
		return nil, fmt.Errorf("Solana transaction %s does not name token account %s", signature, account.account)
	}
	owners := solanaTokenOwners(transaction.Meta.PreTokenBalances, transaction.Meta.PostTokenBalances, accountKeys, account.mint.String())
	rows := make([]models.KPITransfer, 0)
	for index, instruction := range transaction.Transaction.Message.Instructions {
		row, included, decodeErr := solanaTransferInstruction(
			signature, index, instruction, account, deployment, owners, blockTime,
		)
		if decodeErr != nil {
			return nil, decodeErr
		}
		if included {
			rows = append(rows, row)
		}
	}
	for _, group := range transaction.Meta.InnerInstructions {
		for index, instruction := range group.Instructions {
			path, pathErr := solanaInnerInstructionIndex(group.Index, index)
			if pathErr != nil {
				return nil, fmt.Errorf("decode Solana transaction %s instruction path: %w", signature, pathErr)
			}
			row, included, decodeErr := solanaTransferInstruction(
				signature, path, instruction, account, deployment, owners, blockTime,
			)
			if decodeErr != nil {
				return nil, decodeErr
			}
			if included {
				rows = append(rows, row)
			}
		}
	}
	return rows, nil
}

func solanaInvokesProgram(transaction *solanaTransaction, programs map[string]bool) bool {
	for _, instruction := range transaction.Transaction.Message.Instructions {
		if programs[instruction.ProgramID] {
			return true
		}
	}
	for _, group := range transaction.Meta.InnerInstructions {
		for _, instruction := range group.Instructions {
			if programs[instruction.ProgramID] {
				return true
			}
		}
	}
	return false
}

func solanaAccountKeys(raw []json.RawMessage) ([]string, error) {
	keys := make([]string, len(raw))
	for i, value := range raw {
		if err := json.Unmarshal(value, &keys[i]); err == nil {
			continue
		}
		var parsed struct {
			PublicKey string `json:"pubkey"`
		}
		if err := json.Unmarshal(value, &parsed); err != nil || parsed.PublicKey == "" {
			return nil, fmt.Errorf("account key %d is malformed", i)
		}
		keys[i] = parsed.PublicKey
	}
	return keys, nil
}

func solanaTokenOwners(pre, post []solanaTokenBalance, keys []string, mint string) map[string]string {
	owners := make(map[string]string)
	for _, values := range [][]solanaTokenBalance{pre, post} {
		for _, value := range values {
			if value.Mint != mint || value.Owner == "" || value.AccountIndex < 0 || value.AccountIndex >= len(keys) {
				continue
			}
			owners[keys[value.AccountIndex]] = value.Owner
		}
	}
	return owners
}

func solanaTransferInstruction(
	signature string,
	index int,
	instruction solanaInstruction,
	account *solanaAccountState,
	deployment solanaDeploymentState,
	owners map[string]string,
	blockTime time.Time,
) (models.KPITransfer, bool, error) {
	if instruction.ProgramID != account.tokenProgram.String() || solanaJSONNull(instruction.Parsed) {
		return models.KPITransfer{}, false, nil
	}
	var parsed solanaTokenInstruction
	if err := json.Unmarshal(instruction.Parsed, &parsed); err != nil {
		return models.KPITransfer{}, false, fmt.Errorf(
			"decode Solana transaction %s instruction %d: %w", signature, index, err,
		)
	}
	info := parsed.Info
	accountAddress := account.account.String()
	direction, otherAccount := "", ""
	switch parsed.Type {
	case "transfer", "transferChecked":
		if info.Source != accountAddress && info.Destination != accountAddress {
			return models.KPITransfer{}, false, nil
		}
		if info.Source == info.Destination {
			return models.KPITransfer{}, false, nil
		}
		direction, otherAccount = "deposit", info.Source
		if info.Source == accountAddress {
			direction, otherAccount = "withdrawal", info.Destination
		}
	case "mintTo", "mintToChecked":
		if info.Account != accountAddress {
			return models.KPITransfer{}, false, nil
		}
		direction = "deposit"
	case "burn", "burnChecked":
		if info.Account != accountAddress {
			return models.KPITransfer{}, false, nil
		}
		direction = "withdrawal"
	default:
		return models.KPITransfer{}, false, nil
	}
	// The account match comes first: it pins the USDC mint, so another token's
	// amount never reaches the BIGINT check.
	amountText := info.Amount
	if parsed.Type == "transferChecked" || parsed.Type == "mintToChecked" || parsed.Type == "burnChecked" {
		amountText = info.TokenAmount.Amount
	}
	amount, ok := new(big.Int).SetString(amountText, 10)
	if !ok || amount.Sign() < 0 {
		return models.KPITransfer{}, false, fmt.Errorf(
			"decode Solana transaction %s instruction %d: invalid amount %q", signature, index, amountText,
		)
	}
	if amount.Sign() == 0 {
		return models.KPITransfer{}, false, nil
	}
	if !amount.IsInt64() {
		return models.KPITransfer{}, false, fmt.Errorf(
			"decode Solana transaction %s instruction %d: amount exceeds BIGINT", signature, index,
		)
	}
	if deployment.exclusions[otherAccount] {
		return models.KPITransfer{}, false, nil
	}
	counterparty := owners[otherAccount]
	if counterparty == "" {
		counterparty = otherAccount
	}
	if deployment.exclusions[counterparty] {
		return models.KPITransfer{}, false, nil
	}
	return models.KPITransfer{
		Family: uint8(chainidentity.FamilySolana), TxID: signature, Idx: index,
		UserID: account.wallet.UserID, Wallet: account.wallet.Address, Counterparty: counterparty,
		Direction: direction, Amount: amount.Int64(), BlockTime: blockTime,
	}, true, nil
}

func solanaInnerInstructionIndex(parent, child int) (int, error) {
	if parent < 0 || parent > math.MaxInt16 || child < 0 || child > math.MaxUint16 {
		return 0, fmt.Errorf("inner instruction %d:%d exceeds the stored index range", parent, child)
	}
	return -1 - (parent<<16 | child), nil
}

func writeSolanaProgress(ctx context.Context, db *gorm.DB, rows []models.KPITransfer, account *solanaAccountState) error {
	cursor := newSolanaCursor(solanaAccountCursorKey(account.account), account.cursor)
	return db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if len(rows) > 0 {
			if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&rows).Error; err != nil {
				return err
			}
		}
		return upsertCursors(tx, []models.KPICursor{cursor})
	})
}

func newSolanaCursor(key, value string) models.KPICursor {
	return models.KPICursor{Key: key, Value: value, UpdatedAt: time.Now().UTC()}
}

func solanaAccountCursorKey(account solanatx.PublicKey) string {
	return solanaAccountCursorPrefix + account.String()
}

func solanaJSONNull(value json.RawMessage) bool {
	trimmed := bytes.TrimSpace(value)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null"))
}

var _ SolanaReader = (*solanatx.RPC)(nil)
