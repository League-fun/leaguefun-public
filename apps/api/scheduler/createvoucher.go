package main

import (
	"context"
	"fmt"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
)

// baseCreateMode keeps legacy Gateways usable and blocks unpublishable Merkle leagues.
func baseCreateMode() (*uint8, error) {
	mode := models.SettlementModeLegacy
	if baseMerkle == nil {
		return &mode, nil
	}
	if !baseMerkle.publishing {
		return nil, fmt.Errorf("Base Gateway supports Merkle settlement, but publishing is unavailable")
	}
	mode = models.SettlementModeMerkle
	return &mode, nil
}

// signedCreate is a signed create voucher as the voucher row stores it and as
// the transaction sends it.
type signedCreate struct {
	function string
	row      models.Voucher
	send     func(*bind.TransactOpts, leagueChain) (*types.Transaction, error)
}

// signCreate signs the create voucher of a scheduled Base league. The sent
// tuple is read back from the signed text, so it hashes to the signed digest.
func signCreate(ctx context.Context, vs *gateway.VoucherService, from common.Address, pending models.PendingLeague, nonce, seed *big.Int) (signedCreate, error) {
	// A pending row from before settlement_mode existed was signed as legacy.
	if pending.SettlementMode != nil && *pending.SettlementMode == models.SettlementModeMerkle {
		return signCreateV2(ctx, vs, from, pending, nonce, seed)
	}
	v, err := vs.IssueCreateLeagueVoucherWithNonce(ctx, from, [16]byte(pending.ID), nonce, seed)
	if err != nil {
		return signedCreate{}, err
	}
	row, err := voucherRow(v.FunctionSelector, v.Nonce, v.Deadline, v.ExpectedValue, v.Digest, v.Signature)
	if err != nil {
		return signedCreate{}, err
	}
	signature, err := hexutil.Decode(v.Signature)
	if err != nil {
		return signedCreate{}, fmt.Errorf("decode voucher signature: %w", err)
	}
	leagueID, ok := new(big.Int).SetString(v.LeagueID, 10)
	if !ok {
		return signedCreate{}, fmt.Errorf("unparseable voucher leagueId %q", v.LeagueID)
	}
	initialPrizepool, ok := new(big.Int).SetString(v.InitialPrizepool, 10)
	if !ok {
		return signedCreate{}, fmt.Errorf("unparseable voucher initialPrizepool %q", v.InitialPrizepool)
	}
	tuple := gateway.IGatewayVoucher{
		Caller: from, LeagueId: leagueID, FunctionSelector: [4]byte(gateway.SelectorCreateLeague),
		Nonce: new(big.Int).SetUint64(row.Nonce), Deadline: big.NewInt(v.Deadline), ExpectedValue: big.NewInt(0),
		// createLeague never carries a referral split.
		InitialPrizepool: initialPrizepool, Referrer: common.Address{}, ReferralBps: big.NewInt(0), Signature: signature,
	}
	return signedCreate{function: "createLeague", row: row, send: func(auth *bind.TransactOpts, chain leagueChain) (*types.Transaction, error) {
		return chain.CreateLeague(auth, tuple)
	}}, nil
}

// signCreateV2 signs createLeagueV2. Applications close at enrollment end, so
// that is the league's settlement eligibility time.
func signCreateV2(ctx context.Context, vs *gateway.VoucherService, from common.Address, pending models.PendingLeague, nonce, seed *big.Int) (signedCreate, error) {
	if pending.EnrollmentEnd.Unix() <= 0 {
		return signedCreate{}, fmt.Errorf("pending league %s has no enrollment end", pending.ID)
	}
	v, err := vs.IssueCreateLeagueVoucherV2WithNonce(ctx, from, [16]byte(pending.ID), nonce, seed, uint64(pending.EnrollmentEnd.Unix()))
	if err != nil {
		return signedCreate{}, err
	}
	row, err := voucherRow(v.FunctionSelector, v.Nonce, v.Deadline, v.ExpectedValue, v.Digest, v.Signature)
	if err != nil {
		return signedCreate{}, err
	}
	tuple, err := v.Tuple()
	if err != nil {
		return signedCreate{}, err
	}
	return signedCreate{function: "createLeagueV2", row: row, send: func(auth *bind.TransactOpts, chain leagueChain) (*types.Transaction, error) {
		return chain.CreateLeagueV2(auth, tuple)
	}}, nil
}

func voucherRow(selector, nonce string, deadline int64, expectedValue, digest, signature string) (models.Voucher, error) {
	row := models.Voucher{
		Selector: selector, Deadline: time.Unix(deadline, 0), ExpectedValue: expectedValue, Digest: digest, Signature: signature,
	}
	if _, err := fmt.Sscanf(nonce, "%d", &row.Nonce); err != nil {
		return models.Voucher{}, fmt.Errorf("unparseable voucher nonce %q: %w", nonce, err)
	}
	return row, nil
}
