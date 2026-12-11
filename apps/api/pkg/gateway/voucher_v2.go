package gateway

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

const voucherV2Tuple = "(address,uint256,bytes4,uint256,uint256,uint256,uint256,address,uint256,uint64,bytes)"

var (
	SelectorCreateLeagueV2 = computeSelector("createLeagueV2(" + voucherV2Tuple + ")")
	SelectorApplyLeagueV2  = computeSelector("applyLeagueV2(uint256," + voucherV2Tuple + ")")
)

// SignedVoucherV2 is a signed Merkle-league voucher. Field order is the Solidity
// VoucherV2 tuple order; `digest` is diagnostic output and not part of the tuple.
type SignedVoucherV2 struct {
	Caller               string `json:"caller"`
	LeagueID             string `json:"leagueId"`
	FunctionSelector     string `json:"functionSelector"`
	Nonce                string `json:"nonce"`
	Deadline             int64  `json:"deadline"`
	ExpectedValue        string `json:"expectedValue"`
	InitialPrizepool     string `json:"initialPrizepool"`
	Referrer             string `json:"referrer"`
	ReferralBps          string `json:"referralBps"`
	SettlementEligibleAt string `json:"settlementEligibleAt"`
	Digest               string `json:"digest"`
	Signature            string `json:"signature"`
}

// voucherV2Message holds one VoucherV2 before signing. Apply leaves
// settlementEligibleAt zero; only create reads it.
type voucherV2Message struct {
	caller               common.Address
	leagueID             *big.Int
	selector             []byte
	nonce                *big.Int
	deadline             int64
	expectedValue        *big.Int
	initialPrizepool     *big.Int
	referrer             common.Address
	referralBps          *big.Int
	settlementEligibleAt uint64
}

// voucherV2EIP712Types is the one EIP-712 type map for VoucherV2. It must hash to
// Gateway.VOUCHER_V2_TYPEHASH; voucher_v2_test.go pins that.
func voucherV2EIP712Types() apitypes.Types {
	types := voucherEIP712Types()
	fields := append([]apitypes.Type(nil), types["Voucher"]...)
	fields = append(fields,
		apitypes.Type{Name: "settlementEligibleAt", Type: "uint64"},
	)
	return apitypes.Types{"EIP712Domain": types["EIP712Domain"], "VoucherV2": fields}
}

// IssueCreateLeagueVoucherV2WithNonce signs a createLeagueV2 voucher at an explicit
// nonce. The league settles no earlier than settlementEligibleAt.
func (vs *VoucherService) IssueCreateLeagueVoucherV2WithNonce(
	_ context.Context,
	caller common.Address,
	pendingLeagueID [16]byte,
	nonce *big.Int,
	initialPrizepool *big.Int,
	settlementEligibleAt uint64,
) (*SignedVoucherV2, error) {
	return vs.signV2(voucherV2Message{
		caller: caller, leagueID: new(big.Int).SetBytes(pendingLeagueID[:]), selector: SelectorCreateLeagueV2,
		nonce: nonce, deadline: time.Now().Unix() + int64(vs.voucherValidity.Seconds()),
		expectedValue: big.NewInt(0), initialPrizepool: initialPrizepool, referralBps: big.NewInt(0),
		settlementEligibleAt: settlementEligibleAt,
	})
}

// IssueCreateLeagueVoucherV2 signs a createLeagueV2 voucher for a custom league
// at the caller's live Gateway nonce. A custom league carries no treasury seed.
func (vs *VoucherService) IssueCreateLeagueVoucherV2(
	ctx context.Context,
	caller common.Address,
	pendingLeagueID [16]byte,
	settlementEligibleAt uint64,
) (*SignedVoucherV2, error) {
	nonce, err := vs.resolveNonce(caller, big.NewInt(0))
	if err != nil {
		return nil, err
	}
	return vs.IssueCreateLeagueVoucherV2WithNonce(ctx, caller, pendingLeagueID, nonce, big.NewInt(0), settlementEligibleAt)
}

// Tuple is the voucher in the ABI form createLeagueV2 and applyLeagueV2 take.
// Every field comes from the signed text, so the tuple hashes to the digest.
func (v *SignedVoucherV2) Tuple() (IGatewayVoucherV2, error) {
	var tuple IGatewayVoucherV2
	integers := []struct {
		text   string
		target **big.Int
	}{
		{v.LeagueID, &tuple.LeagueId}, {v.Nonce, &tuple.Nonce}, {v.ExpectedValue, &tuple.ExpectedValue},
		{v.InitialPrizepool, &tuple.InitialPrizepool}, {v.ReferralBps, &tuple.ReferralBps},
	}
	for _, field := range integers {
		value, ok := new(big.Int).SetString(field.text, 10)
		if !ok {
			return IGatewayVoucherV2{}, fmt.Errorf("VoucherV2 integer %q is not decimal", field.text)
		}
		*field.target = value
	}
	selector, err := hex.DecodeString(strings.TrimPrefix(v.FunctionSelector, "0x"))
	if err != nil || len(selector) != 4 {
		return IGatewayVoucherV2{}, fmt.Errorf("VoucherV2 selector %q is not 4 bytes", v.FunctionSelector)
	}
	signature, err := hex.DecodeString(strings.TrimPrefix(v.Signature, "0x"))
	if err != nil {
		return IGatewayVoucherV2{}, fmt.Errorf("VoucherV2 signature: %w", err)
	}
	eligible, err := strconv.ParseUint(v.SettlementEligibleAt, 10, 64)
	if err != nil {
		return IGatewayVoucherV2{}, fmt.Errorf("VoucherV2 settlementEligibleAt: %w", err)
	}
	tuple.Caller = common.HexToAddress(v.Caller)
	tuple.FunctionSelector = [4]byte(selector)
	tuple.Deadline = big.NewInt(v.Deadline)
	tuple.Referrer = common.HexToAddress(v.Referrer)
	tuple.SettlementEligibleAt = eligible
	tuple.Signature = signature
	return tuple, nil
}

// IssueApplyLeagueVoucherV2 signs an applyLeagueV2 voucher. The deadline is at most notAfter, the league's settlement eligibility, so no
// voucher can land after the funding closure may run.
func (vs *VoucherService) IssueApplyLeagueVoucherV2(
	_ context.Context,
	caller common.Address,
	contractLeagueID *big.Int,
	entryFee *big.Int,
	referrer common.Address,
	referralBps *big.Int,
	nonce *big.Int,
	notAfter time.Time,
) (*SignedVoucherV2, error) {
	now := time.Now().Unix()
	deadline := min(now+int64(vs.voucherValidity.Seconds()), notAfter.Unix())
	if deadline <= now {
		return nil, ErrVoucherWindowClosed
	}
	return vs.signV2(voucherV2Message{
		caller: caller, leagueID: contractLeagueID, selector: SelectorApplyLeagueV2, nonce: nonce,
		deadline: deadline, expectedValue: entryFee,
		initialPrizepool: big.NewInt(0), referrer: referrer, referralBps: referralBps,
	})
}

func (vs *VoucherService) signV2(message voucherV2Message) (*SignedVoucherV2, error) {
	if message.leagueID == nil || message.nonce == nil || message.expectedValue == nil ||
		message.initialPrizepool == nil || message.referralBps == nil {
		return nil, fmt.Errorf("sign VoucherV2: a numeric field is absent")
	}
	deadline := big.NewInt(message.deadline)
	digest, sig, err := vs.signTypedData(voucherV2EIP712Types(), "VoucherV2", apitypes.TypedDataMessage{
		"caller":               message.caller.Hex(),
		"leagueId":             message.leagueID.String(),
		"functionSelector":     message.selector,
		"nonce":                message.nonce.String(),
		"deadline":             deadline.String(),
		"expectedValue":        message.expectedValue.String(),
		"initialPrizepool":     message.initialPrizepool.String(),
		"referrer":             message.referrer.Hex(),
		"referralBps":          message.referralBps.String(),
		"settlementEligibleAt": strconv.FormatUint(message.settlementEligibleAt, 10),
	})
	if err != nil {
		return nil, err
	}
	return &SignedVoucherV2{
		Caller:               message.caller.Hex(),
		LeagueID:             message.leagueID.String(),
		FunctionSelector:     "0x" + hex.EncodeToString(message.selector),
		Nonce:                message.nonce.String(),
		Deadline:             message.deadline,
		ExpectedValue:        message.expectedValue.String(),
		InitialPrizepool:     message.initialPrizepool.String(),
		Referrer:             message.referrer.Hex(),
		ReferralBps:          message.referralBps.String(),
		SettlementEligibleAt: strconv.FormatUint(message.settlementEligibleAt, 10),
		Digest:               "0x" + hex.EncodeToString(digest),
		Signature:            "0x" + hex.EncodeToString(sig),
	}, nil
}

// ErrVoucherWindowClosed means a voucher's deadline cap leaves it no time to land.
var ErrVoucherWindowClosed = errors.New("voucher window closed")

// IssueApplyLeagueVoucherV2Next signs an applyLeagueV2 voucher at the caller's
// next Gateway nonce, which the API reads the same way the legacy apply does.
func (vs *VoucherService) IssueApplyLeagueVoucherV2Next(
	ctx context.Context,
	caller common.Address,
	contractLeagueID *big.Int,
	entryFee *big.Int,
	referrer common.Address,
	referralBps *big.Int,
	notAfter time.Time,
) (*SignedVoucherV2, error) {
	nonce, err := vs.resolveNonce(caller, big.NewInt(1))
	if err != nil {
		return nil, err
	}
	return vs.IssueApplyLeagueVoucherV2(ctx, caller, contractLeagueID, entryFee, referrer, referralBps, nonce, notAfter)
}

// GatewayAddress is the proxy the vouchers are bound to.
func (vs *VoucherService) GatewayAddress() common.Address { return vs.gatewayAddress }

// ChainID is the chain the vouchers are bound to.
func (vs *VoucherService) ChainID() *big.Int { return new(big.Int).Set(vs.chainID) }
