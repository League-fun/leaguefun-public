package gateway

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
)

// contractVoucherV2TypeString is the exact string Gateway.sol hashes into
// VOUCHER_V2_TYPEHASH.
const contractVoucherV2TypeString = "VoucherV2(address caller,uint256 leagueId,bytes4 functionSelector,uint256 nonce,uint256 deadline,uint256 expectedValue,uint256 initialPrizepool,address referrer,uint256 referralBps,uint64 settlementEligibleAt)"

const gatewaySourcePath = "../../../../packages/contracts/src/Gateway.sol"

// The literals below are asserted by packages/contracts/test/VoucherV2Vectors.t.sol
// against the same messages, domain, and wallet.
const (
	vectorApplyDigest  = "23699e2501a8efe8c6d7a11b7db06e8acf9b02d409543602e2f5dd075d93c21a"
	vectorCreateDigest = "955112ba315454f5ee5944c9b659bb9b3982d80b39f6ed651bf21e5f94ffa330"
)

var (
	vectorCaller   = common.HexToAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
	vectorReferrer = common.HexToAddress("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC")
)

func TestVoucherV2TypeHash_MatchesContractString(t *testing.T) {
	vs := newTestVoucherService(t)
	typedData := voucherTypedData(vs)
	typedData.Types = voucherV2EIP712Types()
	computed := typedData.TypeHash("VoucherV2")
	if want := crypto.Keccak256([]byte(contractVoucherV2TypeString)); !bytes.Equal(computed, want) {
		t.Fatalf("VoucherV2 type hash = %x, want %x", computed, want)
	}
	source, err := os.ReadFile(gatewaySourcePath)
	if err != nil {
		t.Fatalf("read Gateway.sol: %v", err)
	}
	if !strings.Contains(string(source), `"`+contractVoucherV2TypeString+`"`) {
		t.Fatal("Gateway.sol no longer hashes the reviewed VoucherV2 type string")
	}
	if bytes.Equal(computed, crypto.Keccak256([]byte(contractVoucherTypeString))) {
		t.Fatal("VoucherV2 must not share the legacy Voucher type hash")
	}
}

func TestVoucherV2Selectors_MatchTheGatewayABI(t *testing.T) {
	parsed, err := abi.JSON(strings.NewReader(GatewayABI))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(SelectorCreateLeagueV2, parsed.Methods["createLeagueV2"].ID) {
		t.Fatalf("createLeagueV2 selector = %x, want %x", SelectorCreateLeagueV2, parsed.Methods["createLeagueV2"].ID)
	}
	if !bytes.Equal(SelectorApplyLeagueV2, parsed.Methods["applyLeagueV2"].ID) {
		t.Fatalf("applyLeagueV2 selector = %x, want %x", SelectorApplyLeagueV2, parsed.Methods["applyLeagueV2"].ID)
	}
}

func TestVoucherV2_LiteralVectorsMatchSolidity(t *testing.T) {
	vs := newTestVoucherService(t)
	apply, err := vs.signV2(voucherV2Message{
		caller: vectorCaller, leagueID: big.NewInt(42), selector: SelectorApplyLeagueV2, nonce: big.NewInt(3),
		deadline: 1_700_003_600, expectedValue: big.NewInt(100_000_000), initialPrizepool: big.NewInt(0),
		referrer: vectorReferrer, referralBps: big.NewInt(1000),
	})
	if err != nil {
		t.Fatal(err)
	}
	if apply.Digest != "0x"+vectorApplyDigest {
		t.Fatalf("apply digest = %s, want 0x%s", apply.Digest, vectorApplyDigest)
	}
	create, err := vs.signV2(voucherV2Message{
		caller: vectorCaller, leagueID: big.NewInt(0xabcdef), selector: SelectorCreateLeagueV2, nonce: big.NewInt(4),
		deadline: 1_700_003_600, expectedValue: big.NewInt(0), initialPrizepool: big.NewInt(25_000_000),
		referralBps: big.NewInt(0), settlementEligibleAt: 1_700_086_400,
	})
	if err != nil {
		t.Fatal(err)
	}
	if create.Digest != "0x"+vectorCreateDigest {
		t.Fatalf("create digest = %s, want 0x%s", create.Digest, vectorCreateDigest)
	}
}

func TestVoucherV2_SignatureRecoversTheSigner(t *testing.T) {
	vs := newTestVoucherService(t)
	voucher, err := vs.IssueApplyLeagueVoucherV2(
		context.Background(), vectorCaller, big.NewInt(42), big.NewInt(1_000_000), common.Address{}, big.NewInt(0), big.NewInt(9), time.Now().Add(time.Hour),
	)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := hex.DecodeString(strings.TrimPrefix(voucher.Digest, "0x"))
	if err != nil {
		t.Fatal(err)
	}
	signature, err := hex.DecodeString(strings.TrimPrefix(voucher.Signature, "0x"))
	if err != nil {
		t.Fatal(err)
	}
	signature[64] -= 27
	public, err := crypto.SigToPub(digest, signature)
	if err != nil {
		t.Fatal(err)
	}
	if crypto.PubkeyToAddress(*public) != vs.SignerAddress {
		t.Fatal("VoucherV2 signature does not recover the signer")
	}
	if voucher.Nonce != "9" || voucher.SettlementEligibleAt != "0" {
		t.Fatalf("apply voucher fields = %+v", voucher)
	}

	created, err := vs.IssueCreateLeagueVoucherV2WithNonce(
		context.Background(), vectorCaller, [16]byte{1}, big.NewInt(2), big.NewInt(0), 1_800_000_000,
	)
	if err != nil {
		t.Fatal(err)
	}
	if created.SettlementEligibleAt != "1800000000" {
		t.Fatalf("create voucher fields = %+v", created)
	}
}

func TestVoucherV2_ApplyDeadlineStopsAtSettlementEligibility(t *testing.T) {
	vs := newTestVoucherService(t)
	eligibleAt := time.Now().Add(20 * time.Second)
	voucher, err := vs.IssueApplyLeagueVoucherV2(
		context.Background(), vectorCaller, big.NewInt(42), big.NewInt(1_000_000), common.Address{}, big.NewInt(0), big.NewInt(9), eligibleAt,
	)
	if err != nil {
		t.Fatal(err)
	}
	if voucher.Deadline != eligibleAt.Unix() {
		t.Fatalf("deadline = %d, want the eligibility time %d", voucher.Deadline, eligibleAt.Unix())
	}
	_, err = vs.IssueApplyLeagueVoucherV2(
		context.Background(), vectorCaller, big.NewInt(42), big.NewInt(1_000_000), common.Address{}, big.NewInt(0), big.NewInt(9), time.Now(),
	)
	if !errors.Is(err, ErrVoucherWindowClosed) {
		t.Fatalf("a voucher at the eligibility time: err = %v, want ErrVoucherWindowClosed", err)
	}
}

func TestVoucherV2_CreateTupleCarriesTheSignedFields(t *testing.T) {
	vs := newTestVoucherService(t)
	created, err := vs.IssueCreateLeagueVoucherV2WithNonce(
		context.Background(), vectorCaller, [16]byte{1}, big.NewInt(3), big.NewInt(500), 1_800_000_000,
	)
	if err != nil {
		t.Fatal(err)
	}
	tuple, err := created.Tuple()
	if err != nil {
		t.Fatal(err)
	}
	if tuple.FunctionSelector != [4]byte(SelectorCreateLeagueV2) || tuple.Caller != vectorCaller ||
		tuple.Nonce.Int64() != 3 || tuple.InitialPrizepool.Int64() != 500 || tuple.Deadline.Int64() != created.Deadline ||
		tuple.SettlementEligibleAt != 1_800_000_000 ||
		tuple.LeagueId.Cmp(new(big.Int).SetBytes([]byte{1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0})) != 0 ||
		len(tuple.Signature) != 65 {
		t.Fatalf("tuple = %+v", tuple)
	}
}
