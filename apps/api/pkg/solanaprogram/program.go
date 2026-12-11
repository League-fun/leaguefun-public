// Package solanaprogram speaks to the leaguefun-solana program: its addresses,
// its instructions, its accounts, and the events it emits through emit_cpi!
// (docs/protocol/merkle-settlement-v1.md, packages/solana).
package solanaprogram

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type PublicKey = solanatx.PublicKey

// Deployment is one Config of the program on one cluster.
type Deployment struct {
	ID             chainidentity.DeploymentID
	Domain         [32]byte
	Program        PublicKey
	Config         PublicKey
	PaymentMint    PublicKey
	TokenProgram   PublicKey
	TreasuryVault  PublicKey
	FeeDestination PublicKey
	VoucherSigner  PublicKey
	ProtocolFeeBPS uint16
	// StartSlot is the first slot the event reader scans.
	StartSlot uint64
}

func (d Deployment) Validate() error {
	if _, err := chainidentity.ParseDeploymentID(string(d.ID)); err != nil {
		return err
	}
	for _, key := range []PublicKey{d.Program, d.Config, d.PaymentMint, d.TokenProgram, d.TreasuryVault, d.FeeDestination, d.VoucherSigner} {
		if key == (PublicKey{}) {
			return fmt.Errorf("Solana deployment %s is incomplete", d.ID)
		}
	}
	if d.Domain == ([32]byte{}) || d.ProtocolFeeBPS > 10_000 {
		return fmt.Errorf("Solana deployment %s has no domain or an invalid fee", d.ID)
	}
	return nil
}

const (
	seedLeague          = "league"
	seedClaimPage       = "claims"
	seedRentVault       = "rent_vault"
	seedReferralVault   = "referral_vault"
	seedReferralBalance = "referral"
	seedEventAuthority  = "__event_authority"
	// ClaimPageBits is the number of leaf indexes one ClaimPage holds.
	ClaimPageBits = 8 * 1024
)

func (d Deployment) address(seeds ...[]byte) PublicKey {
	address, _, err := solanatx.FindProgramAddress(seeds, d.Program)
	if err != nil {
		// A program address exists for any seeds below the length limit.
		panic(err)
	}
	return address
}

func (d Deployment) League(uuid [16]byte) PublicKey {
	return d.address([]byte(seedLeague), d.Config[:], uuid[:])
}

func (d Deployment) RentVault() PublicKey { return d.address([]byte(seedRentVault), d.Config[:]) }

func (d Deployment) ReferralVault() PublicKey {
	return d.address([]byte(seedReferralVault), d.Config[:])
}

func (d Deployment) ReferralBalance(referrer PublicKey) PublicKey {
	return d.address([]byte(seedReferralBalance), d.Config[:], referrer[:])
}

func (d Deployment) ClaimPage(league PublicKey, index uint64) PublicKey {
	return d.address([]byte(seedClaimPage), league[:], binary.LittleEndian.AppendUint64(nil, index/ClaimPageBits))
}

// EventAuthority signs every emit_cpi! self-invocation.
func (d Deployment) EventAuthority() PublicKey { return d.address([]byte(seedEventAuthority)) }

// TokenAccount is the associated token account of owner for the payment mint.
func (d Deployment) TokenAccount(owner PublicKey) PublicKey {
	address, err := solanatx.AssociatedTokenAddress(owner, d.PaymentMint, d.TokenProgram)
	if err != nil {
		panic(err)
	}
	return address
}

func discriminator(namespace, name string) [8]byte {
	sum := sha256.Sum256([]byte(namespace + ":" + name))
	return [8]byte(sum[:8])
}
