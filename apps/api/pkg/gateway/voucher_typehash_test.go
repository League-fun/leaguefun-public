package gateway

import (
	"bytes"
	"context"
	"errors"
	"math/big"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

// contractVoucherTypeString is the exact EIP-712 Voucher type string the Gateway
// contract hashes into its VOUCHER_TYPEHASH (Gateway.sol). The backend
// signer's apitypes Types["Voucher"] list MUST produce a byte-identical type
// hash, or every voucher the backend signs is rejected on-chain.
const contractVoucherTypeString = "Voucher(address caller,uint256 leagueId,bytes4 functionSelector,uint256 nonce,uint256 deadline,uint256 expectedValue,uint256 initialPrizepool,address referrer,uint256 referralBps)"

// voucherTypedData builds the SAME apitypes.TypedData the sign() path builds by
// calling the SAME voucherEIP712Types() sign() calls — not a copy of it. That
// is what makes every assertion below a statement about production: a field
// added, renamed or reordered in voucherEIP712Types() reaches this test with no
// edit here, which a duplicated literal could not do.
func voucherTypedData(vs *VoucherService) apitypes.TypedData {
	return apitypes.TypedData{
		Types:       voucherEIP712Types(),
		PrimaryType: "Voucher",
		Domain: apitypes.TypedDataDomain{
			Name:              eip712DomainName,
			Version:           eip712DomainVersion,
			ChainId:           (*math.HexOrDecimal256)(new(big.Int).Set(vs.chainID)),
			VerifyingContract: vs.gatewayAddress.Hex(),
		},
	}
}

// TestVoucherTypeHash_MatchesContractString pins the computed EIP-712 type hash
// for the Voucher primary type to keccak256 of the exact contract type string.
// Pure Go — no RPC, no live client.
func TestVoucherTypeHash_MatchesContractString(t *testing.T) {
	vs := newTestVoucherService(t)
	typedData := voucherTypedData(vs)

	computed := typedData.TypeHash("Voucher")
	want := crypto.Keccak256([]byte(contractVoucherTypeString))

	if !bytes.Equal(computed, want) {
		t.Fatalf("Voucher type hash mismatch\n  computed (apitypes Types[\"Voucher\"]) = %x\n  want     (contract string keccak256)  = %x\n  contract string: %s",
			computed, want, contractVoucherTypeString)
	}
}

// TestCreateLeagueVoucher_ZeroReferrer asserts a create-league voucher signs with
// referrer=0x0 / referralBps=0 and exposes them as JSON fields with a non-empty digest.
func TestCreateLeagueVoucher_ZeroReferrer(t *testing.T) {
	vs := newTestVoucherService(t)
	var pendingID [16]byte
	pendingID[0] = 0xab

	v, err := vs.IssueCreateLeagueVoucherWithNonce(context.Background(), vs.SignerAddress, pendingID, big.NewInt(0), big.NewInt(0))
	if err != nil {
		t.Fatalf("issue create voucher: %v", err)
	}
	if v.Referrer != (common.Address{}).Hex() {
		t.Fatalf("create voucher referrer = %q, want zero address %q", v.Referrer, (common.Address{}).Hex())
	}
	if v.ReferralBps != "0" {
		t.Fatalf("create voucher referralBps = %q, want %q", v.ReferralBps, "0")
	}
	if v.Digest == "" || v.Signature == "" {
		t.Fatalf("create voucher missing digest/signature: %+v", v)
	}
}

// The legacy applyLeague checks no join time on-chain, so the deadline stops at enrollment end.
func TestApplyLeagueVoucher_DeadlineStopsAtEnrollmentEnd(t *testing.T) {
	vs := newTestVoucherService(t)
	vs.mockNonce = "7"
	enrollmentEnd := time.Now().Add(20 * time.Second)
	v, err := vs.IssueApplyLeagueVoucher(context.Background(), vs.SignerAddress, big.NewInt(42), big.NewInt(1_000_000), common.Address{}, big.NewInt(0), enrollmentEnd)
	if err != nil {
		t.Fatal(err)
	}
	if v.Deadline != enrollmentEnd.Unix() {
		t.Fatalf("deadline = %d, want the enrollment end %d", v.Deadline, enrollmentEnd.Unix())
	}
	_, err = vs.IssueApplyLeagueVoucher(context.Background(), vs.SignerAddress, big.NewInt(42), big.NewInt(1_000_000), common.Address{}, big.NewInt(0), time.Now())
	if !errors.Is(err, ErrVoucherWindowClosed) {
		t.Fatalf("a voucher at enrollment end: err = %v, want ErrVoucherWindowClosed", err)
	}
}

// TestApplyLeagueVoucher_CarriesReferrer asserts an apply-league voucher signed with
// a non-zero referrer + bps exposes them as the JSON fields referrer / referralBps.
func TestApplyLeagueVoucher_CarriesReferrer(t *testing.T) {
	vs := newTestVoucherService(t)
	vs.mockNonce = "7" // avoid the live GetNonce read (gatewayClient is nil in the harness)

	referrer := common.HexToAddress("0x000000000000000000000000000000000000bEEF")
	referralBps := big.NewInt(3500)

	v, err := vs.IssueApplyLeagueVoucher(context.Background(), vs.SignerAddress, big.NewInt(42), big.NewInt(1_000_000), referrer, referralBps, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatalf("issue apply voucher: %v", err)
	}
	if v.Referrer != referrer.Hex() {
		t.Fatalf("apply voucher referrer = %q, want %q", v.Referrer, referrer.Hex())
	}
	if v.ReferralBps != referralBps.String() {
		t.Fatalf("apply voucher referralBps = %q, want %q", v.ReferralBps, referralBps.String())
	}
	if v.Digest == "" || v.Signature == "" {
		t.Fatalf("apply voucher missing digest/signature: %+v", v)
	}
}
