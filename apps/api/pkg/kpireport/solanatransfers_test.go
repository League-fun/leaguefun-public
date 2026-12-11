package kpireport

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

var (
	solanaTestLaunch       = time.Date(2026, 10, 1, 0, 0, 0, 0, time.UTC)
	solanaTestWallet       = solanatx.PublicKey{31: 1}
	solanaTestMint         = solanatx.PublicKey{31: 2}
	solanaTestProgram      = solanatx.PublicKey{31: 3}
	solanaTestTreasury     = solanatx.PublicKey{31: 4}
	solanaTestFee          = solanatx.PublicKey{31: 5}
	solanaTestOutsideToken = solanatx.PublicKey{31: 6}
	solanaTestRecipient    = solanatx.PublicKey{31: 7}
	solanaTestOutsideOwner = solanatx.PublicKey{31: 9}
)

type solanaSignatureFixture struct {
	Signature string          `json:"signature"`
	Slot      uint64          `json:"slot"`
	BlockTime *int64          `json:"blockTime"`
	Err       json.RawMessage `json:"err"`
}

type solanaRPCFixture struct {
	finalizedSlot uint64
	finalizedTime int64
	signatures    map[string][]solanaSignatureFixture
	transactions  map[string]any
	commitments   []solanatx.Commitment
	txCalls       []string
	txOpts        []map[string]any
	signatureOpts []map[string]any
	polled        []string
	callError     func(string, []any) error
}

func (f *solanaRPCFixture) Slot(_ context.Context, commitment solanatx.Commitment) (uint64, error) {
	f.commitments = append(f.commitments, commitment)
	return f.finalizedSlot, nil
}

func (f *solanaRPCFixture) BlockTime(_ context.Context, slot uint64) (int64, error) {
	if slot != f.finalizedSlot {
		return 0, errors.New("unexpected block time slot")
	}
	return f.finalizedTime, nil
}

func (f *solanaRPCFixture) Call(_ context.Context, method string, params []any, result any) error {
	if f.callError != nil {
		if err := f.callError(method, params); err != nil {
			return err
		}
	}
	var value any
	switch method {
	case "getSignaturesForAddress":
		address := params[0].(string)
		options := params[1].(map[string]any)
		f.signatureOpts = append(f.signatureOpts, cloneSolanaOptions(options))
		f.polled = append(f.polled, address)
		value = f.signaturePage(address, options)
	case "getTransaction":
		signature := params[0].(string)
		f.txCalls = append(f.txCalls, signature)
		f.txOpts = append(f.txOpts, cloneSolanaOptions(params[1].(map[string]any)))
		value = f.transactions[signature]
	default:
		return errors.New("unexpected RPC method " + method)
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, result)
}

func (f *solanaRPCFixture) signaturePage(address string, options map[string]any) []solanaSignatureFixture {
	values := f.signatures[address]
	start := 0
	if before, ok := options["before"].(string); ok {
		for i, value := range values {
			if value.Signature == before {
				start = i + 1
				break
			}
		}
	}
	end := len(values)
	if until, ok := options["until"].(string); ok {
		for i := start; i < len(values); i++ {
			if values[i].Signature == until {
				end = i
				break
			}
		}
	}
	limit := options["limit"].(int)
	if end > start+limit {
		end = start + limit
	}
	return append([]solanaSignatureFixture(nil), values[start:end]...)
}

func TestSolanaDepositFromOutside(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(1)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(time.Hour),
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
		[]solanaTokenBalanceFixture{{0, 20_000_000}, {1, 1_000_000}},
		[]solanaTokenBalanceFixture{{0, 10_000_000}, {1, 11_000_000}},
		solanatx.TokenProgram,
	)
	setSolanaBalanceOwner(transaction, 0, solanaTestOutsideOwner)
	rpc := solanaTestRPC(tokenAccount, signature, transaction)

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}

	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 1 {
		t.Fatalf("transfers = %+v, want one deposit", rows)
	}
	row := rows[0]
	if row.Direction != "deposit" || row.Amount != 10_000_000 || row.Wallet != solanaTestWallet.String() || row.Counterparty != solanaTestOutsideOwner.String() {
		t.Fatalf("deposit = %+v", row)
	}
	if !row.BlockTime.Equal(solanaTestLaunch.Add(time.Hour)) {
		t.Fatalf("block time = %s", row.BlockTime)
	}
	assertSolanaFinalized(t, rpc)
}

func TestSolanaMintIsDeposit(t *testing.T) {
	for index, typeName := range []string{"mintTo", "mintToChecked"} {
		t.Run(typeName, func(t *testing.T) {
			db, userID := solanaTransferTestDB(t, solanaTestWallet)
			tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
			signature := solanaTestSignature(byte(10 + index))
			transaction := solanaTransactionFixture(
				solanaTestLaunch.Add(time.Hour),
				[]solanatx.PublicKey{tokenAccount},
				[]solanaTokenBalanceFixture{{0, 0}},
				[]solanaTokenBalanceFixture{{0, 10_000_000}},
				solanatx.TokenProgram,
			)
			message := transaction["transaction"].(map[string]any)["message"].(map[string]any)
			message["instructions"] = []any{solanaMintBurnInstructionFixture(typeName, tokenAccount, 10_000_000)}

			if err := IndexSolanaTransfers(t.Context(), solanaTestRPC(tokenAccount, signature, transaction), db,
				[]config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
				t.Fatal(err)
			}
			rows := solanaTransfersForUser(t, db, userID)
			if len(rows) != 1 || rows[0].Direction != "deposit" || rows[0].Amount != 10_000_000 || rows[0].Counterparty != "" {
				t.Fatalf("transfers = %+v, want one mint deposit with no counterparty", rows)
			}
		})
	}
}

func TestSolanaBurnIsWithdrawal(t *testing.T) {
	for index, typeName := range []string{"burn", "burnChecked"} {
		t.Run(typeName, func(t *testing.T) {
			db, userID := solanaTransferTestDB(t, solanaTestWallet)
			tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
			signature := solanaTestSignature(byte(20 + index))
			transaction := solanaTransactionFixture(
				solanaTestLaunch.Add(2*time.Hour),
				[]solanatx.PublicKey{tokenAccount},
				[]solanaTokenBalanceFixture{{0, 10_000_000}},
				[]solanaTokenBalanceFixture{{0, 0}},
				solanatx.TokenProgram,
			)
			message := transaction["transaction"].(map[string]any)["message"].(map[string]any)
			message["instructions"] = []any{solanaMintBurnInstructionFixture(typeName, tokenAccount, 10_000_000)}

			if err := IndexSolanaTransfers(t.Context(), solanaTestRPC(tokenAccount, signature, transaction), db,
				[]config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
				t.Fatal(err)
			}
			rows := solanaTransfersForUser(t, db, userID)
			if len(rows) != 1 || rows[0].Direction != "withdrawal" || rows[0].Amount != 10_000_000 || rows[0].Counterparty != "" {
				t.Fatalf("transfers = %+v, want one burn withdrawal with no counterparty", rows)
			}
		})
	}
}

func TestSolanaMintThenTransferOutStoresTwoRows(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(30)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(3*time.Hour),
		[]solanatx.PublicKey{tokenAccount, solanaTestRecipient},
		[]solanaTokenBalanceFixture{{0, 0}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 6_000_000}, {1, 4_000_000}},
		solanatx.TokenProgram,
	)
	message := transaction["transaction"].(map[string]any)["message"].(map[string]any)
	message["instructions"] = []any{
		solanaMintBurnInstructionFixture("mintToChecked", tokenAccount, 10_000_000),
		solanaInstructionFixture(solanatx.TokenProgram, "transfer", tokenAccount, solanaTestRecipient, 4_000_000),
	}

	if err := IndexSolanaTransfers(t.Context(), solanaTestRPC(tokenAccount, signature, transaction), db,
		[]config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 2 {
		t.Fatalf("transfers = %+v, want mint deposit and transfer withdrawal", rows)
	}
	byDirection := make(map[string]models.KPITransfer, len(rows))
	for _, row := range rows {
		byDirection[row.Direction] = row
	}
	if byDirection["deposit"].Amount != 10_000_000 || byDirection["withdrawal"].Amount != 4_000_000 {
		t.Fatalf("transfers = %+v, want mint deposit and transfer withdrawal", rows)
	}
}

func TestSolanaMemoAndOtherTokenInstructionsDoNotFailTheTransaction(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(40)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(time.Hour),
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}},
		solanatx.TokenProgram,
	)
	memo := map[string]any{"programId": "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "parsed": "gm"}
	otherMint := solanatx.PublicKey{31: 12}
	otherToken := map[string]any{
		"programId": solanatx.TokenProgram.String(),
		"parsed": map[string]any{"type": "mintTo", "info": map[string]any{
			"account": solanaTestRecipient.String(), "mint": otherMint.String(), "amount": "18446744073709551615",
		}},
	}
	message := transaction["transaction"].(map[string]any)["message"].(map[string]any)
	message["instructions"] = append(message["instructions"].([]any), memo, otherToken)
	transaction["meta"].(map[string]any)["innerInstructions"] = []any{
		map[string]any{"index": 0, "instructions": []any{memo, otherToken}},
	}
	rpc := solanaTestRPC(tokenAccount, signature, transaction)

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 1 || rows[0].Direction != "deposit" || rows[0].Amount != 1_000_000 {
		t.Fatalf("transfers = %+v, want one USDC deposit", rows)
	}
	assertSolanaCursor(t, db, solanaAccountCursorKey(tokenAccount), signature)
}

func TestSolanaIdleAccountKeepsSignatureCursor(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(41)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(time.Hour),
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}},
		solanatx.TokenProgram,
	)
	rpc := solanaTestRPC(tokenAccount, signature, transaction)
	deps := []config.SolanaDeployment{solanaTestDeployment()}
	for run := range 2 {
		rpc.finalizedSlot++
		rpc.finalizedTime += 3600
		if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, solanaTestLaunch, true); err != nil {
			t.Fatalf("run %d: %v", run, err)
		}
		assertSolanaCursor(t, db, solanaAccountCursorKey(tokenAccount), signature)
	}
	lastOptions := rpc.signatureOpts[len(rpc.signatureOpts)-1]
	if lastOptions["until"] != signature {
		t.Fatalf("signature options = %v, want until %s", lastOptions, signature)
	}
}

func TestSolanaStoresEachTransferInstruction(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(51)
	blockTime := solanaTestLaunch.Add(5 * time.Hour)
	transaction := solanaTransactionFixture(
		blockTime,
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount, solanaTestRecipient},
		[]solanaTokenBalanceFixture{{0, 20_000_000}, {1, 1_000_000}, {2, 0}},
		[]solanaTokenBalanceFixture{{0, 10_000_000}, {1, 7_000_000}, {2, 4_000_000}},
		solanatx.TokenProgram,
	)
	message := transaction["transaction"].(map[string]any)["message"].(map[string]any)
	message["instructions"] = []any{solanaInstructionFixture(
		solanatx.TokenProgram, "transferChecked", solanaTestOutsideToken, tokenAccount, 10_000_000,
	)}
	transaction["meta"].(map[string]any)["innerInstructions"] = []any{map[string]any{
		"index": 0,
		"instructions": []any{solanaInstructionFixture(
			solanatx.TokenProgram, "transfer", tokenAccount, solanaTestRecipient, 4_000_000,
		)},
	}}
	rpc := solanaTestRPC(tokenAccount, signature, transaction)

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 2 {
		t.Fatalf("transfers = %+v, want one deposit and one withdrawal", rows)
	}
	byDirection := make(map[string]models.KPITransfer, len(rows))
	for _, row := range rows {
		byDirection[row.Direction] = row
	}
	if byDirection["deposit"].Amount != 10_000_000 || byDirection["withdrawal"].Amount != 4_000_000 {
		t.Fatalf("transfers = %+v, want deposit 10000000 and withdrawal 4000000", rows)
	}
	if byDirection["deposit"].Idx == byDirection["withdrawal"].Idx {
		t.Fatalf("instruction indexes are not unique: %+v", rows)
	}
}

func TestSolanaEqualInAndOutStoresTwoTransfers(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(52)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(6*time.Hour),
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount, solanaTestRecipient},
		[]solanaTokenBalanceFixture{{0, 20_000_000}, {1, 10_000_000}, {2, 0}},
		[]solanaTokenBalanceFixture{{0, 10_000_000}, {1, 10_000_000}, {2, 10_000_000}},
		solanatx.TokenProgram,
	)
	message := transaction["transaction"].(map[string]any)["message"].(map[string]any)
	message["instructions"] = []any{
		solanaInstructionFixture(solanatx.TokenProgram, "transferChecked", solanaTestOutsideToken, tokenAccount, 10_000_000),
		solanaInstructionFixture(solanatx.TokenProgram, "transfer", tokenAccount, solanaTestRecipient, 10_000_000),
	}
	rpc := solanaTestRPC(tokenAccount, signature, transaction)

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 2 {
		t.Fatalf("transfers = %+v, want two rows", rows)
	}
}

func TestSolanaWalletToWalletIsStoredThenExcludedAtCompute(t *testing.T) {
	secondWallet := solanatx.PublicKey{31: 8}
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	firstAccount := solanaTestTokenAccount(t, solanaTestWallet)
	secondAccount := solanaTestTokenAccount(t, secondWallet)
	signature := solanaTestSignature(53)
	blockTime := solanaTestLaunch.Add(7 * time.Hour)
	transaction := solanaTransactionFixture(
		blockTime,
		[]solanatx.PublicKey{firstAccount, secondAccount},
		[]solanaTokenBalanceFixture{{0, 5_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 3_000_000}},
		solanatx.TokenProgram,
	)
	setSolanaBalanceOwner(transaction, 0, solanaTestWallet)
	setSolanaBalanceOwner(transaction, 1, secondWallet)
	rpc := &solanaRPCFixture{
		finalizedSlot: 200,
		finalizedTime: blockTime.Unix(),
		signatures: map[string][]solanaSignatureFixture{
			firstAccount.String(): {solanaSignatureAt(signature, blockTime)},
		},
		transactions: map[string]any{signature: transaction},
	}

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 1 || rows[0].Direction != "withdrawal" || rows[0].Counterparty != secondWallet.String() {
		t.Fatalf("transfers = %+v, want the stored withdrawal to wallet B", rows)
	}
	solanaInsertWallet(t, db, secondWallet, solanaTestLaunch)
	window := newDayWindow(blockTime)
	transfers, err := loadTransferMetrics(t.Context(), db, window)
	if err != nil {
		t.Fatal(err)
	}
	if transfers.WithdrawalCount.Solana != 0 || transfers.WithdrawalVolume.Solana != 0 {
		t.Fatalf("computed withdrawals = %+v, want wallet-to-wallet row excluded", transfers)
	}
	users, err := loadUserMetrics(t.Context(), db, window)
	if err != nil {
		t.Fatal(err)
	}
	if users.TransactingDAUSolana != 0 || users.TransactingDAUTotal != 0 {
		t.Fatalf("computed transacting DAU = %+v, want wallet-to-wallet row excluded", users)
	}
}

func TestSolanaJoinIsSkipped(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(2)
	rpc := solanaTestRPC(tokenAccount, signature, solanaTransactionFixture(
		solanaTestLaunch.Add(2*time.Hour),
		[]solanatx.PublicKey{tokenAccount, solanaTestTreasury},
		[]solanaTokenBalanceFixture{{0, 12_000_000}, {1, 2_000_000}},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 12_000_000}},
		solanaTestProgram,
	))

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
}

func TestSolanaBuyProIsSkipped(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(3)
	rpc := solanaTestRPC(tokenAccount, signature, solanaTransactionFixture(
		solanaTestLaunch.Add(3*time.Hour),
		[]solanatx.PublicKey{tokenAccount, solanaTestFee},
		[]solanaTokenBalanceFixture{{0, 5_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 3_000_000}, {1, 2_000_000}},
		solanaTestProgram,
	))

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
}

func TestSolanaProgramInvocationWithExternalCounterpartyIsSkipped(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(31)
	rpc := solanaTestRPC(tokenAccount, signature, solanaTransactionFixture(
		solanaTestLaunch.Add(3*time.Hour),
		[]solanatx.PublicKey{tokenAccount, solanaTestOutsideToken},
		[]solanaTokenBalanceFixture{{0, 5_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 3_000_000}, {1, 2_000_000}},
		solanaTestProgram,
	))

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want none", rows)
	}
}

func TestSolanaProgramInvocationThroughCPIIsSkipped(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(32)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(3*time.Hour),
		[]solanatx.PublicKey{tokenAccount, solanaTestOutsideToken},
		[]solanaTokenBalanceFixture{{0, 5_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 3_000_000}, {1, 2_000_000}},
		solanatx.TokenProgram,
	)
	transaction["meta"].(map[string]any)["innerInstructions"] = []any{map[string]any{
		"index": 0, "instructions": []any{map[string]any{"programId": solanaTestProgram.String()}},
	}}
	rpc := solanaTestRPC(tokenAccount, signature, transaction)

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 0 {
		t.Fatalf("transfers = %+v, want CPI program transfer skipped", rows)
	}
}

func TestSolanaWithdrawEndpointTransferIsAWithdrawal(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(4)
	rpc := solanaTestRPC(tokenAccount, signature, solanaTransactionFixture(
		solanaTestLaunch.Add(4*time.Hour),
		[]solanatx.PublicKey{tokenAccount, solanaTestMint, solanaTestRecipient, solanaTestWallet},
		[]solanaTokenBalanceFixture{{0, 9_000_000}, {2, 1_000_000}},
		[]solanaTokenBalanceFixture{{0, 6_000_000}, {2, 4_000_000}},
		solanatx.TokenProgram,
	))

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}

	rows := solanaTransfersForUser(t, db, userID)
	if len(rows) != 1 || rows[0].Direction != "withdrawal" || rows[0].Amount != 3_000_000 || rows[0].Counterparty != solanaTestRecipient.String() {
		t.Fatalf("transfers = %+v, want endpoint withdrawal", rows)
	}
}

func TestSolanaCursorStopsAtLastSeenSignature(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	oldSignature, newSignature := solanaTestSignature(5), solanaTestSignature(6)
	oldTransaction := solanaTransactionFixture(
		solanaTestLaunch.Add(5*time.Hour),
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}},
		solanatx.TokenProgram,
	)
	rpc := solanaTestRPC(tokenAccount, oldSignature, oldTransaction)
	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("first IndexSolanaTransfers: %v", err)
	}

	newTime := solanaTestLaunch.Add(6 * time.Hour)
	rpc.finalizedSlot++
	rpc.finalizedTime = newTime.Unix()
	rpc.signatures[tokenAccount.String()] = []solanaSignatureFixture{
		solanaSignatureAt(newSignature, newTime),
		solanaSignatureAt(oldSignature, solanaTestLaunch.Add(5*time.Hour)),
	}
	rpc.transactions[newSignature] = solanaTransactionFixture(
		newTime,
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
		[]solanaTokenBalanceFixture{{0, 3_000_000}, {1, 1_000_000}},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 2_000_000}},
		solanatx.TokenProgram,
	)
	rpc.txCalls = nil
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("second IndexSolanaTransfers: %v", err)
	}

	if len(rpc.txCalls) != 1 || rpc.txCalls[0] != newSignature {
		t.Fatalf("transaction calls = %v, want only %s", rpc.txCalls, newSignature)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 2 {
		t.Fatalf("transfers = %+v, want two deposits", rows)
	}
	assertSolanaCursor(t, db, solanaAccountCursorKey(tokenAccount), newSignature)
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, newTime.Format(time.RFC3339))
	lastOptions := rpc.signatureOpts[len(rpc.signatureOpts)-1]
	if lastOptions["until"] != oldSignature {
		t.Fatalf("signature options = %v, want until %s", lastOptions, oldSignature)
	}
}

func TestSolanaNewAccountStartsAtLaunch(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	newSignature, oldSignature := solanaTestSignature(41), solanaTestSignature(40)
	newTime, oldTime := solanaTestLaunch.Add(time.Minute), solanaTestLaunch.Add(-time.Minute)
	rpc := &solanaRPCFixture{
		finalizedSlot: 200,
		finalizedTime: solanaTestLaunch.Add(time.Hour).Unix(),
		signatures: map[string][]solanaSignatureFixture{
			tokenAccount.String(): {
				solanaSignatureAt(newSignature, newTime),
				solanaSignatureAt(oldSignature, oldTime),
			},
		},
		transactions: map[string]any{
			newSignature: solanaTransactionFixture(
				newTime,
				[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
				[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
				[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}},
				solanatx.TokenProgram,
			),
		},
	}

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if len(rpc.txCalls) != 1 || rpc.txCalls[0] != newSignature {
		t.Fatalf("transaction calls = %v, want only %s", rpc.txCalls, newSignature)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 1 {
		t.Fatalf("transfers = %+v, want one post-launch transfer", rows)
	}
}

func TestSolanaNewAccountStartsOneDayBeforeUserCreation(t *testing.T) {
	createdAt := solanaTestLaunch.Add(48 * time.Hour)
	db, userID := solanaTransferTestDBAt(t, createdAt, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	newSignature, oldSignature := solanaTestSignature(43), solanaTestSignature(42)
	newTime, oldTime := createdAt.Add(-23*time.Hour), createdAt.Add(-25*time.Hour)
	rpc := &solanaRPCFixture{
		finalizedSlot: 200, finalizedTime: createdAt.Unix(),
		signatures: map[string][]solanaSignatureFixture{tokenAccount.String(): {
			solanaSignatureAt(newSignature, newTime), solanaSignatureAt(oldSignature, oldTime),
		}},
		transactions: map[string]any{newSignature: solanaTransactionFixture(
			newTime, []solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
			[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
			[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}}, solanatx.TokenProgram,
		)},
	}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	if len(rpc.txCalls) != 1 || rpc.txCalls[0] != newSignature {
		t.Fatalf("transaction calls = %v, want only %s", rpc.txCalls, newSignature)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 1 {
		t.Fatalf("transfers = %+v, want one transfer after the user cutoff", rows)
	}
}

func TestSolanaAccountFailureDoesNotStopLaterAccounts(t *testing.T) {
	secondWallet := solanatx.PublicKey{31: 8}
	db, _ := solanaTransferTestDB(t, solanaTestWallet, secondWallet)
	firstAccount := solanaTestTokenAccount(t, solanaTestWallet)
	secondAccount := solanaTestTokenAccount(t, secondWallet)
	signature := solanaTestSignature(44)
	rpc := solanaTestRPC(secondAccount, signature, solanaTransactionFixture(
		solanaTestLaunch.Add(time.Hour), []solanatx.PublicKey{solanaTestOutsideToken, secondAccount},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}}, solanatx.TokenProgram,
	))
	rpc.callError = func(method string, params []any) error {
		if method == "getSignaturesForAddress" && params[0] == firstAccount.String() {
			return errors.New("first account unavailable")
		}
		return nil
	}

	err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true)
	if err == nil || !strings.Contains(err.Error(), "first account unavailable") {
		t.Fatalf("error = %v, want first-account failure", err)
	}
	var count int64
	if err := db.Model(&models.KPITransfer{}).Where("wallet = ?", secondWallet.String()).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("second account transfers = %d, want 1", count)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, solanaTestLaunch.Format(time.RFC3339))
}

func TestSolanaNewAccountLowersCoverageBeforeScan(t *testing.T) {
	createdAt := solanaTestLaunch.Add(72 * time.Hour)
	db, _ := solanaTransferTestDBAt(t, createdAt, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	existingCoverage := solanaTestLaunch.Add(10 * 24 * time.Hour)
	if err := writeCursors(t.Context(), db, []models.KPICursor{
		newSolanaCursor(solanaIndexedThroughCursor, existingCoverage.Format(time.RFC3339)),
	}); err != nil {
		t.Fatal(err)
	}
	rpc := &solanaRPCFixture{
		finalizedSlot: 200,
		finalizedTime: existingCoverage.Unix(),
		signatures:    map[string][]solanaSignatureFixture{},
		transactions:  map[string]any{},
		callError: func(method string, params []any) error {
			if method == "getSignaturesForAddress" && params[0] == tokenAccount.String() {
				return errors.New("new account unavailable")
			}
			return nil
		},
	}

	err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true)
	if err == nil || !strings.Contains(err.Error(), "new account unavailable") {
		t.Fatalf("error = %v, want new-account failure", err)
	}
	start := createdAt.Add(-24 * time.Hour)
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, start.Format(time.RFC3339))
	value := start.Format(time.RFC3339)
	reason, reasonErr := cursorCoverageReason(CoverageReasonSolanaTransferIndex, &value, start.Add(24*time.Hour))
	if reasonErr != nil {
		t.Fatal(reasonErr)
	}
	if reason == "" {
		t.Fatal("the affected day is covered after the new account scan failed")
	}
}

func TestSolanaEmptyAccountCursorPreventsCoverageRegression(t *testing.T) {
	secondWallet := solanatx.PublicKey{31: 8}
	db, _ := solanaTransferTestDB(t, solanaTestWallet, secondWallet)
	emptyAccount := solanaTestTokenAccount(t, solanaTestWallet)
	failingAccount := solanaTestTokenAccount(t, secondWallet)
	firstIndexedThrough := solanaTestLaunch.Add(12 * time.Hour)
	rpc := &solanaRPCFixture{
		finalizedSlot: 200,
		finalizedTime: firstIndexedThrough.Unix(),
		signatures:    map[string][]solanaSignatureFixture{},
		transactions:  map[string]any{},
	}
	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatal(err)
	}
	assertSolanaCursor(t, db, solanaAccountCursorKey(emptyAccount), solanaAccountTimePrefix+firstIndexedThrough.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, firstIndexedThrough.Format(time.RFC3339))

	rpc.finalizedSlot++
	rpc.finalizedTime = firstIndexedThrough.Add(time.Hour).Unix()
	rpc.signatureOpts = nil
	rpc.callError = func(method string, params []any) error {
		if method == "getSignaturesForAddress" && params[0] == failingAccount.String() {
			return errors.New("second account unavailable")
		}
		return nil
	}
	err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, solanaTestLaunch, true)
	if err == nil || !strings.Contains(err.Error(), "second account unavailable") {
		t.Fatalf("error = %v, want second-account failure", err)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, firstIndexedThrough.Format(time.RFC3339))
	for _, options := range rpc.signatureOpts {
		if _, ok := options["until"]; ok {
			t.Fatalf("signature options = %v, want no signature cursor for an empty account", options)
		}
	}
}

func TestSolanaNoWalletsAdvanceIndexedThroughCursor(t *testing.T) {
	db, _ := solanaTransferTestDB(t)
	rpc := &solanaRPCFixture{finalizedSlot: 100, finalizedTime: solanaTestLaunch.Unix()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if len(rpc.commitments) != 1 {
		t.Fatalf("slot reads = %v, want one finalized read", rpc.commitments)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, solanaTestLaunch.Format(time.RFC3339))
}

func TestSolanaNoTokenAccountsAdvancesIndexedThroughCursor(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	rpc := &solanaRPCFixture{finalizedSlot: 100, finalizedTime: solanaTestLaunch.Unix()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, nil, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, solanaTestLaunch.Format(time.RFC3339))
}

// solanaDailyPollFixture stores a full poll that finalized at 00:09 on the day
// after launch. It returns that time and the reader, with its call records empty.
func solanaDailyPollFixture(t *testing.T, db *gorm.DB) (*solanaRPCFixture, time.Time) {
	t.Helper()
	polledThrough := solanaTestLaunch.Add(24*time.Hour + 9*time.Minute)
	rpc := &solanaRPCFixture{
		finalizedSlot: 200, finalizedTime: polledThrough.Unix(),
		signatures: map[string][]solanaSignatureFixture{}, transactions: map[string]any{},
	}
	now := polledThrough.Add(time.Minute)
	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, now, false); err != nil {
		t.Fatalf("first full poll: %v", err)
	}
	assertSolanaCursor(t, db, solanaFullPollCursor, polledThrough.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, polledThrough.Format(time.RFC3339))
	rpc.commitments, rpc.polled, rpc.signatureOpts = nil, nil, nil
	return rpc, polledThrough
}

func TestSolanaRunInsidePolledDayMakesNoRPCCall(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet, solanatx.PublicKey{31: 8})
	rpc, polledThrough := solanaDailyPollFixture(t, db)
	rpc.finalizedTime = polledThrough.Add(5 * time.Hour).Unix()
	rpc.callError = func(method string, _ []any) error { return errors.New("unexpected " + method) }

	now := polledThrough.Add(5 * time.Hour)
	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, now, false); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if len(rpc.commitments) != 0 || len(rpc.polled) != 0 {
		t.Fatalf("slot reads = %v, signature reads = %v, want no RPC call", rpc.commitments, rpc.polled)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, polledThrough.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaFullPollCursor, polledThrough.Format(time.RFC3339))
}

func TestSolanaFirstRunAfterDayClosePollsEveryAccount(t *testing.T) {
	secondWallet := solanatx.PublicKey{31: 8}
	db, _ := solanaTransferTestDB(t, solanaTestWallet, secondWallet)
	rpc, polledThrough := solanaDailyPollFixture(t, db)
	nextDay := polledThrough.Add(24 * time.Hour)
	rpc.finalizedTime = nextDay.Unix()

	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, nextDay.Add(time.Minute), false); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	want := []string{solanaTestTokenAccount(t, solanaTestWallet).String(), solanaTestTokenAccount(t, secondWallet).String()}
	slices.Sort(want)
	got := slices.Clone(rpc.polled)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		t.Fatalf("polled accounts = %v, want %v", got, want)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, nextDay.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaFullPollCursor, nextDay.Format(time.RFC3339))

	rpc.polled = nil
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, nextDay.Add(time.Hour), false); err != nil {
		t.Fatalf("second run of the day: %v", err)
	}
	if len(rpc.polled) != 0 {
		t.Fatalf("second run of the day polled %v, want no account", rpc.polled)
	}
}

func TestSolanaFailedDailyPollRunsAgainOnTheNextRun(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	rpc, polledThrough := solanaDailyPollFixture(t, db)
	nextDay := polledThrough.Add(24 * time.Hour)
	rpc.finalizedTime = nextDay.Unix()
	rpc.callError = func(string, []any) error { return errors.New("Solana RPC unavailable") }

	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, nextDay.Add(time.Minute), false); err == nil {
		t.Fatal("IndexSolanaTransfers succeeded with a failed account")
	}
	assertSolanaCursor(t, db, solanaFullPollCursor, polledThrough.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, polledThrough.Format(time.RFC3339))

	rpc.callError = nil
	rpc.polled = nil
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, nextDay.Add(time.Hour), false); err != nil {
		t.Fatalf("retry: %v", err)
	}
	if len(rpc.polled) != 1 {
		t.Fatalf("retry polled %v, want the one account", rpc.polled)
	}
	assertSolanaCursor(t, db, solanaFullPollCursor, nextDay.Format(time.RFC3339))
}

func TestSolanaPollFinalizedBeforeMidnightDoesNotCloseTheDay(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	rpc, _ := solanaDailyPollFixture(t, db)
	midnight := solanaTestLaunch.Add(48 * time.Hour)
	beforeMidnight := midnight.Add(-5 * time.Second)
	rpc.finalizedTime = beforeMidnight.Unix()

	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, midnight.Add(5*time.Second), false); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	value := beforeMidnight.Format(time.RFC3339)
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, value)
	if reason, err := cursorCoverageReason(CoverageReasonSolanaTransferIndex, &value, midnight); err != nil || reason == "" {
		t.Fatalf("coverage reason = %q, %v; want the closed day incomplete", reason, err)
	}

	rpc.polled = nil
	rpc.finalizedTime = midnight.Add(time.Hour).Unix()
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, midnight.Add(time.Hour), false); err != nil {
		t.Fatalf("next run: %v", err)
	}
	if len(rpc.polled) != 1 {
		t.Fatalf("next run polled %v, want the one account", rpc.polled)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, midnight.Add(time.Hour).Format(time.RFC3339))
}

func TestSolanaForcedRunPollsInsidePolledDay(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	rpc, polledThrough := solanaDailyPollFixture(t, db)
	later := polledThrough.Add(5 * time.Hour)
	rpc.finalizedTime = later.Unix()

	if err := IndexSolanaTransfers(t.Context(), rpc, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, later, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if len(rpc.polled) != 1 {
		t.Fatalf("forced run polled %v, want the one account", rpc.polled)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, later.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaFullPollCursor, later.Format(time.RFC3339))
}

func TestSolanaNewAccountIsReadInsidePolledDay(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	rpc, polledThrough := solanaDailyPollFixture(t, db)
	later := polledThrough.Add(5 * time.Hour)
	rpc.finalizedTime = later.Unix()
	newWallet := solanatx.PublicKey{31: 8}
	userID := solanaInsertWallet(t, db, newWallet, polledThrough.Add(time.Hour))
	newAccount := solanaTestTokenAccount(t, newWallet)
	signature := solanaTestSignature(77)
	transferTime := polledThrough.Add(2 * time.Hour)
	rpc.signatures[newAccount.String()] = []solanaSignatureFixture{solanaSignatureAt(signature, transferTime)}
	transaction := solanaTransactionFixture(
		transferTime, []solanatx.PublicKey{solanaTestOutsideToken, newAccount},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}}, solanatx.TokenProgram,
	)
	setSolanaBalanceOwner(transaction, 0, solanaTestOutsideOwner)
	rpc.transactions[signature] = transaction

	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, later, false); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if !slices.Equal(rpc.polled, []string{newAccount.String()}) {
		t.Fatalf("polled accounts = %v, want only the new account %s", rpc.polled, newAccount)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 1 {
		t.Fatalf("new account transfers = %+v, want one", rows)
	}
	// The older account is read only through the last full poll.
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, polledThrough.Format(time.RFC3339))
	assertSolanaCursor(t, db, solanaFullPollCursor, polledThrough.Format(time.RFC3339))
}

func TestSolanaFailedNewAccountKeepsCoverageLowUntilItIsRead(t *testing.T) {
	db, _ := solanaTransferTestDB(t, solanaTestWallet)
	rpc, polledThrough := solanaDailyPollFixture(t, db)
	later := polledThrough.Add(5 * time.Hour)
	rpc.finalizedTime = later.Unix()
	createdAt := polledThrough.Add(time.Hour)
	solanaInsertWallet(t, db, solanatx.PublicKey{31: 8}, createdAt)
	rpc.callError = func(string, []any) error { return errors.New("new account unavailable") }

	deps := []config.SolanaDeployment{solanaTestDeployment()}
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, later, false); err == nil {
		t.Fatal("IndexSolanaTransfers succeeded with a failed new account")
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, createdAt.Add(-24*time.Hour).Format(time.RFC3339))

	rpc.callError = nil
	if err := IndexSolanaTransfers(t.Context(), rpc, db, deps, solanaTestLaunch, later.Add(time.Hour), false); err != nil {
		t.Fatalf("retry: %v", err)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, polledThrough.Format(time.RFC3339))
}

type solanaTokenBalanceFixture struct {
	index  int
	amount uint64
}

func solanaTransactionFixture(
	blockTime time.Time,
	accounts []solanatx.PublicKey,
	pre []solanaTokenBalanceFixture,
	post []solanaTokenBalanceFixture,
	program solanatx.PublicKey,
) map[string]any {
	keys := make([]any, len(accounts))
	for i, account := range accounts {
		keys[i] = map[string]any{"pubkey": account.String(), "signer": false, "source": "transaction", "writable": true}
	}
	instructions := []any{}
	if source, destination, amount, ok := solanaFixtureTransfer(pre, post); ok {
		instructions = append(instructions, solanaInstructionFixture(
			program, "transferChecked", accounts[source], accounts[destination], amount,
		))
	}
	return map[string]any{
		"slot":      100,
		"blockTime": blockTime.Unix(),
		"meta": map[string]any{
			"err":               nil,
			"preTokenBalances":  solanaTokenBalances(pre, accounts),
			"postTokenBalances": solanaTokenBalances(post, accounts),
			"innerInstructions": []any{},
		},
		"transaction": map[string]any{"message": map[string]any{
			"accountKeys":  keys,
			"instructions": instructions,
		}},
	}
}

func solanaTokenBalances(values []solanaTokenBalanceFixture, accounts []solanatx.PublicKey) []any {
	result := make([]any, len(values))
	for i, value := range values {
		result[i] = map[string]any{
			"accountIndex": value.index,
			"mint":         solanaTestMint.String(),
			"owner":        accounts[value.index].String(),
			"uiTokenAmount": map[string]any{
				"amount": strconv.FormatUint(value.amount, 10),
			},
		}
	}
	return result
}

func setSolanaBalanceOwner(transaction map[string]any, accountIndex int, owner solanatx.PublicKey) {
	meta := transaction["meta"].(map[string]any)
	for _, key := range []string{"preTokenBalances", "postTokenBalances"} {
		for _, raw := range meta[key].([]any) {
			balance := raw.(map[string]any)
			if balance["accountIndex"] == accountIndex {
				balance["owner"] = owner.String()
			}
		}
	}
}

func solanaFixtureTransfer(pre, post []solanaTokenBalanceFixture) (int, int, uint64, bool) {
	preByIndex := make(map[int]uint64, len(pre))
	postByIndex := make(map[int]uint64, len(post))
	for _, balance := range pre {
		preByIndex[balance.index] = balance.amount
	}
	for _, balance := range post {
		postByIndex[balance.index] = balance.amount
	}
	for source, before := range preByIndex {
		after := postByIndex[source]
		if after >= before {
			continue
		}
		amount := before - after
		for destination, destinationAfter := range postByIndex {
			if destinationAfter == preByIndex[destination]+amount {
				return source, destination, amount, true
			}
		}
	}
	return 0, 0, 0, false
}

func solanaInstructionFixture(
	program solanatx.PublicKey,
	typeName string,
	source solanatx.PublicKey,
	destination solanatx.PublicKey,
	amount uint64,
) map[string]any {
	info := map[string]any{"source": source.String(), "destination": destination.String()}
	if typeName == "transferChecked" {
		info["tokenAmount"] = map[string]any{"amount": strconv.FormatUint(amount, 10)}
	} else {
		info["amount"] = strconv.FormatUint(amount, 10)
	}
	return map[string]any{
		"programId": program.String(),
		"parsed":    map[string]any{"type": typeName, "info": info},
	}
}

func solanaMintBurnInstructionFixture(typeName string, account solanatx.PublicKey, amount uint64) map[string]any {
	info := map[string]any{"account": account.String(), "mint": solanaTestMint.String()}
	if typeName == "mintToChecked" || typeName == "burnChecked" {
		info["tokenAmount"] = map[string]any{"amount": strconv.FormatUint(amount, 10)}
	} else {
		info["amount"] = strconv.FormatUint(amount, 10)
	}
	return map[string]any{
		"programId": solanatx.TokenProgram.String(),
		"parsed":    map[string]any{"type": typeName, "info": info},
	}
}

func solanaTestRPC(tokenAccount solanatx.PublicKey, signature string, transaction any) *solanaRPCFixture {
	blockTime := solanaTestLaunch.Add(12 * time.Hour)
	return &solanaRPCFixture{
		finalizedSlot: 200,
		finalizedTime: blockTime.Unix(),
		signatures: map[string][]solanaSignatureFixture{
			tokenAccount.String(): {solanaSignatureAt(signature, blockTime)},
		},
		transactions: map[string]any{signature: transaction},
	}
}

func solanaSignatureAt(signature string, blockTime time.Time) solanaSignatureFixture {
	unix := blockTime.Unix()
	return solanaSignatureFixture{Signature: signature, Slot: 100, BlockTime: &unix, Err: json.RawMessage("null")}
}

func solanaTestSignature(last byte) string {
	return (solanatx.Signature{63: last}).String()
}

func solanaTestDeployment() config.SolanaDeployment {
	return config.SolanaDeployment{
		Program: solanaTestProgram.String(), PaymentMint: solanaTestMint.String(),
		TokenProgram: solanatx.TokenProgram.String(), TreasuryVault: solanaTestTreasury.String(),
		FeeDestination: solanaTestFee.String(),
	}
}

func solanaTestTokenAccount(t *testing.T, owner solanatx.PublicKey) solanatx.PublicKey {
	t.Helper()
	account, err := solanatx.AssociatedTokenAddress(owner, solanaTestMint, solanatx.TokenProgram)
	if err != nil {
		t.Fatal(err)
	}
	return account
}

func solanaTransferTestDB(t *testing.T, wallets ...solanatx.PublicKey) (*gorm.DB, models.UserID) {
	return solanaTransferTestDBAt(t, solanaTestLaunch, wallets...)
}

func solanaTransferTestDBAt(t *testing.T, createdAt time.Time, wallets ...solanatx.PublicKey) (*gorm.DB, models.UserID) {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the Solana transfer test")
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
	if err := db.Exec("SELECT pg_advisory_xact_lock(?)", int64(4_807_202_612)).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Where(
		"key IN ? OR key LIKE ?", []string{solanaIndexedThroughCursor, solanaFullPollCursor}, solanaAccountCursorPrefix+"%",
	).Delete(&models.KPICursor{}).Error; err != nil {
		t.Fatal(err)
	}
	var userID models.UserID
	for _, wallet := range wallets {
		userID = solanaInsertWallet(t, db, wallet, createdAt)
	}
	return db, userID
}

func solanaInsertWallet(t *testing.T, db *gorm.DB, address solanatx.PublicKey, createdAt time.Time) models.UserID {
	t.Helper()
	userID := models.UserID("did:privy:kpi-solana-" + uuid.NewString())
	if err := db.Exec(
		"INSERT INTO users (privy_user_id, username, created_at, updated_at) VALUES (?, ?, ?, ?)",
		userID, "kpi-solana-"+uuid.NewString(), createdAt, createdAt,
	).Error; err != nil {
		t.Fatal(err)
	}
	row := models.KPIWallet{
		UserID: userID, Family: uint8(chainidentity.FamilySolana), Address: address.String(), SyncedAt: solanaTestLaunch,
	}
	if err := db.Create(&row).Error; err != nil {
		t.Fatal(err)
	}
	return userID
}

func solanaTransfersForUser(t *testing.T, db *gorm.DB, userID models.UserID) []models.KPITransfer {
	t.Helper()
	var rows []models.KPITransfer
	if err := db.Where("user_id = ?", userID).Order("block_time").Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	return rows
}

func assertSolanaFinalized(t *testing.T, rpc *solanaRPCFixture) {
	t.Helper()
	if len(rpc.commitments) != 1 || rpc.commitments[0] != solanatx.Finalized {
		t.Fatalf("slot commitments = %v, want finalized", rpc.commitments)
	}
	for _, options := range rpc.signatureOpts {
		if options["commitment"] != string(solanatx.Finalized) {
			t.Fatalf("signature options = %v, want finalized", options)
		}
	}
	for _, options := range rpc.txOpts {
		if options["commitment"] != string(solanatx.Finalized) {
			t.Fatalf("transaction options = %v, want finalized", options)
		}
		if options["maxSupportedTransactionVersion"] != 0 {
			t.Fatalf("transaction options = %v, want version 0", options)
		}
	}
}

func assertSolanaCursor(t *testing.T, db *gorm.DB, key, want string) {
	t.Helper()
	var cursor models.KPICursor
	if err := db.First(&cursor, "key = ?", key).Error; err != nil {
		t.Fatal(err)
	}
	if cursor.Value != want {
		t.Fatalf("cursor %s = %q, want %q", key, cursor.Value, want)
	}
}

func cloneSolanaOptions(options map[string]any) map[string]any {
	clone := make(map[string]any, len(options))
	for key, value := range options {
		clone[key] = value
	}
	return clone
}
