package gateway

import (
	"context"
	"crypto/ecdsa"
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
)

const (
	// EIP-712 domain constants — must match the Gateway smart contract exactly.
	eip712DomainName    = "LeagueFun Gateway"
	eip712DomainVersion = "1"
)

// Function selectors (first 4 bytes of keccak256 of the function signature).
//
// SelectorBuyPRO is NOT voucher-gated (buyPRO is a direct user call after
// approve — see Gateway.sol). It's declared here only to keep on-chain
// function selectors centralized alongside the voucher-gated ones; nothing
// in voucher signing/verification consumes it.
var (
	SelectorCreateLeague = computeSelector("createLeague((address,uint256,bytes4,uint256,uint256,uint256,uint256,address,uint256,bytes))")
	SelectorApplyLeague  = computeSelector("applyLeague(uint256,(address,uint256,bytes4,uint256,uint256,uint256,uint256,address,uint256,bytes))")
	SelectorBuyPRO       = computeSelector("buyPRO(uint256)")
)

// computeSelector returns the first 4 bytes of the keccak256 hash of a function signature.
func computeSelector(signature string) []byte {
	hash := crypto.Keccak256([]byte(signature))
	return hash[:4]
}

// SignedVoucher contains all the fields the frontend needs to submit an on-chain transaction.
type SignedVoucher struct {
	Caller           string `json:"caller"`
	LeagueID         string `json:"leagueId"`
	FunctionSelector string `json:"functionSelector"`
	Nonce            string `json:"nonce"`
	Deadline         int64  `json:"deadline"`
	ExpectedValue    string `json:"expectedValue"`
	InitialPrizepool string `json:"initialPrizepool"`
	Referrer         string `json:"referrer"`
	ReferralBps      string `json:"referralBps"`
	Digest           string `json:"digest"`
	Signature        string `json:"signature"`
}

// VoucherField is one member of the on-chain Solidity Voucher struct, as
// declared to clients by GET /gateway/config. Name is the literal Solidity
// identifier; Type is the literal Solidity type.
type VoucherField struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// VoucherVersion names the voucher shape THIS build signs. It is a build
// constant, deliberately NOT derived at runtime: a given backend binary has
// exactly one voucher layout compiled into sign(), so there is nothing to look
// up. Never replace this with an eth_call of VOUCHER_TYPEHASH().
const VoucherVersion = "v3"

// VoucherFields is the ordered ABI tuple layout of the on-chain Solidity
// Voucher struct that this build signs. It is served verbatim by
// GET /gateway/config so a frontend can ABI-encode
// applyLeague(leagueId, voucher) without embedding a Gateway ABI or branching
// on chain id.
//
//   - ORDER IS LOAD-BEARING. Clients iterate this slice in order to build the
//     tuple; a reordering silently produces a differently-encoded calldata.
//   - The Name values are the literal Solidity identifiers and are consumed
//     verbatim by viem as ABI component names. Never restyle them to snake_case
//     or anything else — they are load-bearing strings, not a style choice.
//   - "signature" is a member of the Solidity Voucher struct (not a sibling of
//     it) and must stay LAST.
//   - "digest" is diagnostic-only Go output on SignedVoucher, is not part of the
//     on-chain tuple, and is therefore deliberately absent here.
//   - Any change here MUST be made together with SignedVoucher above and the
//     "Voucher" list in voucherEIP712Types(). voucher_fields_test.go walks
//     SignedVoucher's json tags by reflection and renders this descriptor back
//     into contractVoucherTypeString; voucher_typehash_test.go hashes
//     voucherEIP712Types() to that same string. The three are bound in a ring,
//     so editing any one of them alone fails a test.
var VoucherFields = []VoucherField{
	{Name: "caller", Type: "address"},
	{Name: "leagueId", Type: "uint256"},
	{Name: "functionSelector", Type: "bytes4"},
	{Name: "nonce", Type: "uint256"},
	{Name: "deadline", Type: "uint256"},
	{Name: "expectedValue", Type: "uint256"},
	{Name: "initialPrizepool", Type: "uint256"},
	{Name: "referrer", Type: "address"},
	{Name: "referralBps", Type: "uint256"},
	{Name: "signature", Type: "bytes"},
}

// voucherEIP712Types is the ONE EIP-712 Types map the signer uses. sign() reads
// it, and so does voucher_typehash_test.go — which is what makes that test's
// typehash assertion a statement about what production signs rather than about
// a copy of it.
func voucherEIP712Types() apitypes.Types {
	return apitypes.Types{
		"EIP712Domain": []apitypes.Type{
			{Name: "name", Type: "string"},
			{Name: "version", Type: "string"},
			{Name: "chainId", Type: "uint256"},
			{Name: "verifyingContract", Type: "address"},
		},
		"Voucher": []apitypes.Type{
			{Name: "caller", Type: "address"},
			{Name: "leagueId", Type: "uint256"},
			{Name: "functionSelector", Type: "bytes4"},
			{Name: "nonce", Type: "uint256"},
			{Name: "deadline", Type: "uint256"},
			{Name: "expectedValue", Type: "uint256"},
			{Name: "initialPrizepool", Type: "uint256"},
			{Name: "referrer", Type: "address"},
			{Name: "referralBps", Type: "uint256"},
		},
	}
}

// VoucherService signs EIP-712 typed vouchers for on-chain Gateway transactions.
type VoucherService struct {
	privateKey      *ecdsa.PrivateKey
	SignerAddress   common.Address
	gatewayAddress  common.Address
	chainID         *big.Int
	gatewayClient   *Client
	voucherValidity time.Duration
	mockNonce       string // "" | "random" | decimal integer
}

// NewVoucherService creates a VoucherService from a hex-encoded private key.
func NewVoucherService(privateKeyHex string, gatewayClient *Client, chainID *big.Int, voucherValidity time.Duration, mockNonce string) (*VoucherService, error) {
	privateKeyHex = strings.TrimPrefix(privateKeyHex, "0x")
	privateKey, err := crypto.HexToECDSA(privateKeyHex)
	if err != nil {
		return nil, fmt.Errorf("invalid private key: %w", err)
	}

	publicKey := privateKey.Public().(*ecdsa.PublicKey)
	signerAddress := crypto.PubkeyToAddress(*publicKey)

	return &VoucherService{
		privateKey:      privateKey,
		SignerAddress:   signerAddress,
		gatewayAddress:  gatewayClient.Address,
		chainID:         chainID,
		gatewayClient:   gatewayClient,
		voucherValidity: voucherValidity,
		mockNonce:       mockNonce,
	}, nil
}

// resolveNonce determines the nonce for a voucher. When mockNonce is configured
// (test/dev) it is honored: "random" → a timestamp-based nonce; a decimal string
// → that exact value; any other non-empty string → defaultNonce. When mockNonce
// is empty the live on-chain nonce for caller is read. defaultNonce is the
// per-issuer fallback (createLeague → 0, applyLeague → 1) used only for a
// malformed non-"random" mockNonce string.
func (vs *VoucherService) resolveNonce(caller common.Address, defaultNonce *big.Int) (*big.Int, error) {
	if vs.mockNonce != "" {
		if vs.mockNonce == "random" {
			// Timestamp-based nonce for uniqueness in tests.
			return big.NewInt(time.Now().UnixNano()), nil
		}
		if n, ok := new(big.Int).SetString(vs.mockNonce, 10); ok {
			return n, nil
		}
		return defaultNonce, nil
	}
	n, err := vs.gatewayClient.Gateway.GetNonce(nil, caller)
	if err != nil {
		return nil, fmt.Errorf("failed to get nonce: %w", err)
	}
	return n, nil
}

// IssueCreateLeagueVoucher produces a signed EIP-712 voucher for the createLeague function. The
// caller is the wallet address of the user who wants to create a league. pendingLeagueID is
// embedded as the EIP-712 leagueId field to guarantee a unique digest per pending league, even
// when nonce and deadline coincide (e.g. rapid sequential test runs). The contract does not
// validate the leagueId value for createLeague — it only signs over it.
func (vs *VoucherService) IssueCreateLeagueVoucher(ctx context.Context, caller common.Address, pendingLeagueID [16]byte) (*SignedVoucher, error) {
	nonce, err := vs.resolveNonce(caller, big.NewInt(0))
	if err != nil {
		return nil, err
	}

	// User-facing createLeague (custom leagues) never seeds a treasury prizepool —
	// only the scheduler's sponsored scheduled leagues do, via the WithNonce
	// variant. Pass a zero seed.
	return vs.issueCreateLeagueVoucherWithNonce(caller, pendingLeagueID, nonce, big.NewInt(0))
}

// IssueCreateLeagueVoucherWithNonce produces a signed EIP-712 createLeague voucher
// using an EXPLICIT, caller-supplied nonce, bypassing the live GetNonce(nil) read.
//
// This exists for the scheduler's batched league-creation loop. The
// contract verifies voucher.nonce == _nonces[caller] (exact, monotonic) and
// increments _nonces[caller] by one on each successful call. The scheduler signs
// several createLeague vouchers back-to-back for the same signer wallet; reading
// the nonce live (via GetNonce) per iteration is subject to read-after-write lag —
// an eth_call against the `latest` block can return a stale nonce even after
// WaitMined has confirmed the previous tx, causing the contract to revert with
// InvalidNonce(). The caller is responsible for tracking the authoritative nonce
// locally (read once, increment by one after each confirmed success) and passing
// it here. mockNonce is intentionally NOT honored — callers that want the explicit
// value get exactly the explicit value.
// initialPrizepool is the treasury seed (in the payment token's atomic units)
// bound into the voucher for sponsored scheduled leagues; pass
// big.NewInt(0) for an ordinary unsponsored league. The contract requires
// seed <= allocablePrizepool() (else AllocablePoolInsufficient), so the caller
// must have tallied it against the on-chain excess before signing.
func (vs *VoucherService) IssueCreateLeagueVoucherWithNonce(ctx context.Context, caller common.Address, pendingLeagueID [16]byte, nonce *big.Int, initialPrizepool *big.Int) (*SignedVoucher, error) {
	return vs.issueCreateLeagueVoucherWithNonce(caller, pendingLeagueID, nonce, initialPrizepool)
}

// issueCreateLeagueVoucherWithNonce is the shared signing core for createLeague
// vouchers once the nonce has been resolved. initialPrizepool is the treasury
// seed in atomic units (0 for unsponsored leagues); it is signed over in exact
// field order (between expectedValue and referrer) so the digest matches the
// contract's VOUCHER_TYPEHASH.
func (vs *VoucherService) issueCreateLeagueVoucherWithNonce(caller common.Address, pendingLeagueID [16]byte, nonce *big.Int, initialPrizepool *big.Int) (*SignedVoucher, error) {
	deadline := time.Now().Unix() + int64(vs.voucherValidity.Seconds())
	expectedValue := big.NewInt(0) // no fee for creating a league

	// Use the pending league UUID as leagueId so each voucher has a unique EIP-712 digest.
	leagueIDInt := new(big.Int).SetBytes(pendingLeagueID[:])
	// createLeague never carries a referrer: pass the zero address + 0 bps.
	// initialPrizepool carries the sponsored-league seed; 0 for standard
	// entry-fee leagues.
	return vs.sign(caller, leagueIDInt, SelectorCreateLeague, nonce, big.NewInt(deadline), expectedValue, initialPrizepool, common.Address{}, big.NewInt(0))
}

// IssueApplyLeagueVoucher produces a signed EIP-712 voucher for the applyLeague function.
// The entryFee should be in the payment token's smallest denomination (e.g., USDT with 6 decimals).
// referrer + referralBps are BACKEND-RESOLVED (never frontend-supplied) and are baked into the
// signed voucher so the contract accrues the referral split on-chain. Pass common.Address{} + 0
// when the join has no eligible referrer.
//
// The deadline is at most notAfter, the league's enrollment end: the legacy
// applyLeague has no on-chain join-time check, so the deadline is the only one.
func (vs *VoucherService) IssueApplyLeagueVoucher(ctx context.Context, caller common.Address, contractLeagueID *big.Int, entryFee *big.Int, referrer common.Address, referralBps *big.Int, notAfter time.Time) (*SignedVoucher, error) {
	now := time.Now().Unix()
	deadline := min(now+int64(vs.voucherValidity.Seconds()), notAfter.Unix())
	if deadline <= now {
		return nil, ErrVoucherWindowClosed
	}

	nonce, err := vs.resolveNonce(caller, big.NewInt(1))
	if err != nil {
		return nil, err
	}

	// applyLeague never seeds a prizepool: initialPrizepool = 0 (the contract
	// rejects a non-zero value here with InitialPrizepoolNotAllowed).
	return vs.sign(caller, contractLeagueID, SelectorApplyLeague, nonce, big.NewInt(deadline), entryFee, big.NewInt(0), referrer, referralBps)
}

// sign performs the EIP-712 structured data signing.
func (vs *VoucherService) sign(
	caller common.Address,
	leagueID *big.Int,
	functionSelector []byte,
	nonce *big.Int,
	deadline *big.Int,
	expectedValue *big.Int,
	initialPrizepool *big.Int,
	referrer common.Address,
	referralBps *big.Int,
) (*SignedVoucher, error) {
	digest, sig, err := vs.signTypedData(voucherEIP712Types(), "Voucher", apitypes.TypedDataMessage{
		"caller":           caller.Hex(),
		"leagueId":         leagueID.String(),
		"functionSelector": functionSelector,
		"nonce":            nonce.String(),
		"deadline":         deadline.String(),
		"expectedValue":    expectedValue.String(),
		"initialPrizepool": initialPrizepool.String(),
		"referrer":         referrer.Hex(),
		"referralBps":      referralBps.String(),
	})
	if err != nil {
		return nil, err
	}
	return &SignedVoucher{
		Caller:           caller.Hex(),
		LeagueID:         leagueID.String(),
		FunctionSelector: "0x" + hex.EncodeToString(functionSelector),
		Nonce:            nonce.String(),
		Deadline:         deadline.Int64(),
		ExpectedValue:    expectedValue.String(),
		InitialPrizepool: initialPrizepool.String(),
		Referrer:         referrer.Hex(),
		ReferralBps:      referralBps.String(),
		Digest:           "0x" + hex.EncodeToString(digest),
		Signature:        "0x" + hex.EncodeToString(sig),
	}, nil
}

// signTypedData hashes one EIP-712 message under the Gateway domain and signs it.
// Both voucher versions go through it, so they share one domain separator.
func (vs *VoucherService) signTypedData(
	types apitypes.Types,
	primaryType string,
	message apitypes.TypedDataMessage,
) (digest []byte, sig []byte, err error) {
	typedData := apitypes.TypedData{
		Types:       types,
		PrimaryType: primaryType,
		Domain: apitypes.TypedDataDomain{
			Name:              eip712DomainName,
			Version:           eip712DomainVersion,
			ChainId:           (*math.HexOrDecimal256)(new(big.Int).Set(vs.chainID)),
			VerifyingContract: vs.gatewayAddress.Hex(),
		},
		Message: message,
	}

	domainSeparator, err := typedData.HashStruct("EIP712Domain", typedData.Domain.Map())
	if err != nil {
		return nil, nil, fmt.Errorf("failed to hash EIP-712 domain: %w", err)
	}

	messageHash, err := typedData.HashStruct(typedData.PrimaryType, typedData.Message)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to hash EIP-712 message: %w", err)
	}

	// Final hash: \x19\x01 + domainSeparator + messageHash  (EIP-712 spec)
	rawData := []byte{0x19, 0x01}
	rawData = append(rawData, domainSeparator...)
	rawData = append(rawData, messageHash...)
	digest = crypto.Keccak256(rawData)

	sig, err = crypto.Sign(digest, vs.privateKey)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to sign digest: %w", err)
	}

	// Adjust v to follow the Ethereum convention (27 or 28).
	if sig[64] < 27 {
		sig[64] += 27
	}
	return digest, sig, nil
}
