package solanavoucher

import (
	"bytes"
	"crypto/ed25519"
	"encoding/binary"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

var now = time.Date(2026, 9, 23, 12, 0, 0, 0, time.UTC)

func testDeployment(t *testing.T, signer solanaprogram.PublicKey) solanaprogram.Deployment {
	t.Helper()
	domain := settlement.Hash{9}
	id, err := chainidentity.DeploymentIDFromDomain(domain)
	if err != nil {
		t.Fatal(err)
	}
	return solanaprogram.Deployment{
		ID: id, Domain: domain, Program: solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"),
		Config: solanaprogram.PublicKey{2}, PaymentMint: solanaprogram.PublicKey{3}, TokenProgram: solanatx.TokenProgram,
		TreasuryVault: solanaprogram.PublicKey{5}, FeeDestination: solanaprogram.PublicKey{6}, VoucherSigner: signer,
		ProtocolFeeBPS: 500, StartSlot: 1,
	}
}

func signerKey(fill byte) ed25519.PrivateKey {
	return ed25519.NewKeyFromSeed(bytes.Repeat([]byte{fill}, 32))
}

func newTestSigner(t *testing.T) (*Signer, solanaprogram.Deployment) {
	t.Helper()
	key := signerKey(1)
	d := testDeployment(t, solanatx.PublicKeyOf(key))
	signer, err := NewSigner(d, key)
	if err != nil {
		t.Fatal(err)
	}
	return signer.WithClock(func() time.Time { return now }), d
}

// checkVerification parses the Ed25519 instruction the way the program reads
// it: one signature, every index u16::MAX, and ranges inside its own data.
func checkVerification(t *testing.T, voucher Voucher) {
	t.Helper()
	data := voucher.Verification.Data
	if voucher.Verification.Program != solanatx.Ed25519Program || len(voucher.Verification.Accounts) != 0 || data[0] != 1 {
		t.Fatal("verification instruction header is wrong")
	}
	read := func(offset int) int { return int(binary.LittleEndian.Uint16(data[offset:])) }
	for _, offset := range []int{4, 8, 14} {
		if read(offset) != 0xffff {
			t.Fatalf("instruction index at %d is not u16::MAX", offset)
		}
	}
	signature := data[read(2) : read(2)+64]
	public := data[read(6) : read(6)+32]
	message := data[read(10) : read(10)+read(12)]
	if !bytes.Equal(message, voucher.Message) || !bytes.Equal(public, voucher.Signer[:]) || !bytes.Equal(signature, voucher.Signature[:]) {
		t.Fatal("verification ranges do not hold the voucher")
	}
	if !ed25519.Verify(public, message, signature) {
		t.Fatal("voucher signature does not verify")
	}
}

func TestCreateVoucherSignsTheProgramMessageAndCarriesTheCreate(t *testing.T) {
	signer, d := newTestSigner(t)
	request := CreateRequest{
		Creator: solanaprogram.PublicKey{7}, UUID: [16]byte{8}, EntryFee: 10_000_000, TreasurySeed: 5_000_000,
		SettlementEligibleAt: now.Add(time.Hour), ExpiresAt: now.Add(5 * time.Minute),
	}
	voucher, err := signer.Create(request)
	if err != nil {
		t.Fatal(err)
	}
	checkVerification(t, voucher)
	args := solanaprogram.CreateArgs{
		UUID: request.UUID, EntryFee: request.EntryFee, TreasurySeed: request.TreasurySeed,
		SettlementEligibleAt: uint64(request.SettlementEligibleAt.Unix()), ExpiresAt: uint64(request.ExpiresAt.Unix()),
	}
	if !bytes.Equal(voucher.Message, d.CreateVoucherMessage(request.Creator, args)) || voucher.League != d.League(request.UUID) {
		t.Fatal("the create voucher does not sign the program's create message")
	}
	create := d.CreateLeague(request.Creator, args)
	if !bytes.Equal(voucher.Instruction.Data, create.Data) || voucher.Instruction.Program != d.Program {
		t.Fatal("the voucher does not carry the create it signs")
	}
}

func TestJoinVoucherCarriesTheReferralTheProgramAccepts(t *testing.T) {
	signer, d := newTestSigner(t)
	wallet, league, referrer := solanaprogram.PublicKey{9}, solanaprogram.PublicKey{10}, solanaprogram.PublicKey{11}
	request := JoinRequest{Wallet: wallet, League: league, EntryFee: 10_000_000, ExpiresAt: now.Add(time.Minute), Referrer: referrer, ReferralBPS: 1000}
	voucher, err := signer.Join(request)
	if err != nil {
		t.Fatal(err)
	}
	checkVerification(t, voucher)
	args := solanaprogram.JoinArgs{Amount: request.EntryFee, Referrer: referrer, ReferralBPS: 1000, ExpiresAt: uint64(request.ExpiresAt.Unix())}
	if !bytes.Equal(voucher.Message, d.JoinVoucherMessage(wallet, league, args)) {
		t.Fatal("the join voucher does not sign the program's join message")
	}
	last := voucher.Instruction.Accounts[len(voucher.Instruction.Accounts)-3]
	if last.Key != d.ReferralBalance(referrer) || !last.IsWritable {
		t.Fatal("a join that pays a referral share does not name the referrer's balance")
	}
	for _, bad := range []JoinRequest{
		{Wallet: wallet, League: league, ExpiresAt: request.ExpiresAt, ReferralBPS: 10},
		{Wallet: wallet, League: league, ExpiresAt: request.ExpiresAt, Referrer: wallet, ReferralBPS: 10},
		{Wallet: wallet, League: league, ExpiresAt: request.ExpiresAt, Referrer: referrer, ReferralBPS: MaxReferralBPS + 1},
	} {
		if _, err := signer.Join(bad); !errors.Is(err, ErrRequest) {
			t.Fatalf("join %+v was signed", bad)
		}
	}
}

func TestSignerRefusesAKeyThatIsNotTheVoucherSigner(t *testing.T) {
	d := testDeployment(t, solanatx.PublicKeyOf(signerKey(1)))
	if _, err := NewSigner(d, signerKey(2)); err == nil {
		t.Fatal("a key that is not the voucher signer was accepted")
	}
}

func TestVoucherExpiryIsCappedAtIssuance(t *testing.T) {
	signer, _ := newTestSigner(t)
	for _, expiry := range []time.Time{now, now.Add(MaxVoucherLifetime + time.Second)} {
		_, err := signer.Join(JoinRequest{Wallet: solanaprogram.PublicKey{1}, League: solanaprogram.PublicKey{2}, ExpiresAt: expiry})
		if !errors.Is(err, ErrRequest) {
			t.Fatalf("expiry %s was signed", expiry)
		}
	}
}
