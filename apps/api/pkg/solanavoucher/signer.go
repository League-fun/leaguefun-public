// Package solanavoucher signs the Ed25519 create and join authorizations the
// League.fun program verifies (packages/solana/spec/authorization.md).
package solanavoucher

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// MaxVoucherLifetime bounds how long a signed voucher stays executable. The
// program keeps no nonce, so this window is the only on-chain bound on replaying
// a join voucher (docs/DECISIONS.md 2026-09-23 #9).
const MaxVoucherLifetime = 10 * time.Minute

// CreateSigningWindow is how long after a pending Solana league is written the
// API still signs create vouchers for it. Every such voucher expires by
// CreateSigningWindow + MaxVoucherLifetime after the write, which bounds when
// the pending league may be released.
const CreateSigningWindow = MaxVoucherLifetime

// FinalityMargin is added to a voucher's expiry before the API fails its
// application and before the scheduler releases its pending team, because
// block timestamps are estimates.
const FinalityMargin = 2 * time.Minute

// MaxReferralBPS is the program's MAX_REFERRAL_BPS, equal to Gateway.sol's cap
// (docs/DECISIONS.md 2026-09-23 #10).
const MaxReferralBPS uint16 = 5000

var ErrRequest = errors.New("Solana voucher request is invalid")

type Signer struct {
	deployment solanaprogram.Deployment
	key        ed25519.PrivateKey
	public     solanaprogram.PublicKey
	now        func() time.Time
}

// NewSigner binds key to one deployment. The key must be the deployment's
// configured voucher signer.
func NewSigner(deployment solanaprogram.Deployment, key ed25519.PrivateKey) (*Signer, error) {
	if err := deployment.Validate(); err != nil {
		return nil, err
	}
	if len(key) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("voucher signer key is not an Ed25519 private key")
	}
	public := solanatx.PublicKeyOf(key)
	if public != deployment.VoucherSigner {
		return nil, fmt.Errorf("voucher signer key %s is not the deployment's voucher signer", public)
	}
	return &Signer{deployment: deployment, key: key, public: public, now: time.Now}, nil
}

// WithClock replaces the clock expiry checks read.
func (s *Signer) WithClock(now func() time.Time) *Signer {
	s.now = now
	return s
}

// Voucher is one signed authorization and the instruction it authorizes. The
// transaction places Verification immediately before Instruction.
type Voucher struct {
	Message      []byte
	Signature    solanatx.Signature
	Signer       solanaprogram.PublicKey
	Verification solanatx.Instruction
	Instruction  solanatx.Instruction
	League       solanaprogram.PublicKey
}

type CreateRequest struct {
	Creator              solanaprogram.PublicKey
	UUID                 [16]byte
	EntryFee             uint64
	TreasurySeed         uint64
	SettlementEligibleAt time.Time
	ExpiresAt            time.Time
}

type JoinRequest struct {
	Wallet    solanaprogram.PublicKey
	League    solanaprogram.PublicKey
	EntryFee  uint64
	ExpiresAt time.Time
	// Referrer is the zero key when the referrer has no verified Solana wallet;
	// the share then stays in the protocol fee (docs/DECISIONS.md 2026-09-23 #10).
	Referrer    solanaprogram.PublicKey
	ReferralBPS uint16
}

// Create signs a create voucher. A create pays no fee, so it carries no referrer.
func (s *Signer) Create(request CreateRequest) (Voucher, error) {
	now := s.now()
	if request.Creator == (solanaprogram.PublicKey{}) || request.UUID == ([16]byte{}) {
		return Voucher{}, fmt.Errorf("%w: creator and league UUID are required", ErrRequest)
	}
	if err := s.checkExpiry(request.ExpiresAt, now); err != nil {
		return Voucher{}, err
	}
	if !request.SettlementEligibleAt.After(now) {
		return Voucher{}, fmt.Errorf("%w: settlement eligibility must be in the future", ErrRequest)
	}
	args := solanaprogram.CreateArgs{
		UUID: request.UUID, EntryFee: request.EntryFee, TreasurySeed: request.TreasurySeed,
		SettlementEligibleAt: uint64(request.SettlementEligibleAt.Unix()), ExpiresAt: uint64(request.ExpiresAt.Unix()),
	}
	voucher, err := s.sign(s.deployment.CreateVoucherMessage(request.Creator, args))
	voucher.Instruction, voucher.League = s.deployment.CreateLeague(request.Creator, args), s.deployment.League(request.UUID)
	return voucher, err
}

func (s *Signer) Join(request JoinRequest) (Voucher, error) {
	if request.Wallet == (solanaprogram.PublicKey{}) || request.League == (solanaprogram.PublicKey{}) {
		return Voucher{}, fmt.Errorf("%w: wallet and league are required", ErrRequest)
	}
	if err := s.checkExpiry(request.ExpiresAt, s.now()); err != nil {
		return Voucher{}, err
	}
	if err := checkReferral(request); err != nil {
		return Voucher{}, err
	}
	args := solanaprogram.JoinArgs{
		Amount: request.EntryFee, Referrer: request.Referrer, ReferralBPS: request.ReferralBPS, ExpiresAt: uint64(request.ExpiresAt.Unix()),
	}
	voucher, err := s.sign(s.deployment.JoinVoucherMessage(request.Wallet, request.League, args))
	voucher.Instruction, voucher.League = s.deployment.JoinLeague(request.Wallet, request.League, args), request.League
	return voucher, err
}

// checkReferral applies the program's referral rules, so a signed voucher never
// fails on chain because of its referral fields.
func checkReferral(request JoinRequest) error {
	if request.Referrer == (solanaprogram.PublicKey{}) {
		if request.ReferralBPS != 0 {
			return fmt.Errorf("%w: a referral share needs a referrer", ErrRequest)
		}
		return nil
	}
	if request.Referrer == request.Wallet {
		return fmt.Errorf("%w: a wallet cannot refer itself", ErrRequest)
	}
	if request.ReferralBPS > MaxReferralBPS {
		return fmt.Errorf("%w: referral share exceeds %d basis points", ErrRequest, MaxReferralBPS)
	}
	return nil
}

func (s *Signer) checkExpiry(expiresAt, now time.Time) error {
	if !expiresAt.After(now) {
		return fmt.Errorf("%w: expiry must be in the future", ErrRequest)
	}
	if expiresAt.After(now.Add(MaxVoucherLifetime)) {
		return fmt.Errorf("%w: expiry is more than %s away", ErrRequest, MaxVoucherLifetime)
	}
	return nil
}

func (s *Signer) sign(message []byte) (Voucher, error) {
	signature := solanatx.Signature(ed25519.Sign(s.key, message))
	verification, err := solanatx.Ed25519Verification(s.public, signature, message)
	if err != nil {
		return Voucher{}, err
	}
	return Voucher{Message: message, Signature: signature, Signer: s.public, Verification: verification}, nil
}
