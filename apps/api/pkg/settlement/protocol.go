package settlement

import (
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/crypto"
)

const (
	EncodingVersion uint8 = 1

	domainTagLabel = "league.fun/settlement/deployment-domain/v1"
)

var ErrInvalidEncoding = errors.New("invalid settlement encoding")

type Hash [32]byte

func (h Hash) String() string {
	return "0x" + hex.EncodeToString(h[:])
}

func hashBytes(data []byte) Hash {
	return Hash(crypto.Keccak256Hash(data))
}

func DomainTag() Hash { return hashBytes([]byte(domainTagLabel)) }

type Family uint8

const (
	FamilyEVM    Family = 1
	FamilySolana Family = 2
)

func (f Family) valid() bool {
	return f == FamilyEVM || f == FamilySolana
}

type Address [32]byte

func CanonicalAddress(family Family, native []byte) (Address, error) {
	var address Address
	switch family {
	case FamilyEVM:
		if len(native) != 20 {
			return address, fmt.Errorf("%w: EVM address length is %d, want 20", ErrInvalidEncoding, len(native))
		}
		copy(address[12:], native)
	case FamilySolana:
		if len(native) != 32 {
			return address, fmt.Errorf("%w: Solana address length is %d, want 32", ErrInvalidEncoding, len(native))
		}
		copy(address[:], native)
	default:
		return address, fmt.Errorf("%w: unknown family %d", ErrInvalidEncoding, family)
	}
	if isZero(address[:]) {
		return Address{}, fmt.Errorf("%w: address is zero", ErrInvalidEncoding)
	}
	return address, nil
}

type Deployment struct {
	Family               Family
	NetworkIdentity      [32]byte
	ExecutionAddress     []byte
	ConfigurationAddress []byte
}

func DeploymentDomain(deployment Deployment) (Hash, error) {
	if !deployment.Family.valid() {
		return Hash{}, fmt.Errorf("%w: unknown family %d", ErrInvalidEncoding, deployment.Family)
	}
	if isZero(deployment.NetworkIdentity[:]) {
		return Hash{}, fmt.Errorf("%w: network identity is zero", ErrInvalidEncoding)
	}
	execution, err := CanonicalAddress(deployment.Family, deployment.ExecutionAddress)
	if err != nil {
		return Hash{}, fmt.Errorf("execution address: %w", err)
	}
	var configuration Address
	switch deployment.Family {
	case FamilyEVM:
		if len(deployment.ConfigurationAddress) != 0 {
			return Hash{}, fmt.Errorf("%w: EVM configuration address must be absent", ErrInvalidEncoding)
		}
	case FamilySolana:
		configuration, err = CanonicalAddress(FamilySolana, deployment.ConfigurationAddress)
		if err != nil {
			return Hash{}, fmt.Errorf("configuration address: %w", err)
		}
	}

	preimage := make([]byte, 0, 130)
	tag := DomainTag()
	preimage = append(preimage, tag[:]...)
	preimage = append(preimage, EncodingVersion, byte(deployment.Family))
	preimage = append(preimage, deployment.NetworkIdentity[:]...)
	preimage = append(preimage, execution[:]...)
	preimage = append(preimage, configuration[:]...)
	return hashBytes(preimage), nil
}

func EVMNetworkIdentity(chainID *big.Int) ([32]byte, error) {
	var identity [32]byte
	if chainID == nil || chainID.Sign() <= 0 || chainID.BitLen() > 256 {
		return identity, fmt.Errorf("%w: EVM chain ID is outside positive uint256", ErrInvalidEncoding)
	}
	chainID.FillBytes(identity[:])
	return identity, nil
}

func EVMLeagueReference(value *big.Int) ([32]byte, error) {
	var reference [32]byte
	if value == nil || value.Sign() < 0 || value.BitLen() > 256 {
		return reference, fmt.Errorf("%w: EVM league reference is outside uint256", ErrInvalidEncoding)
	}
	value.FillBytes(reference[:])
	return reference, nil
}

func SolanaLeagueReference(value []byte) ([32]byte, error) {
	var reference [32]byte
	if len(value) != 32 {
		return reference, fmt.Errorf("%w: Solana league reference length is %d, want 32", ErrInvalidEncoding, len(value))
	}
	copy(reference[:], value)
	if isZero(reference[:]) {
		return [32]byte{}, fmt.Errorf("%w: Solana league reference is zero", ErrInvalidEncoding)
	}
	return reference, nil
}

func isZero(value []byte) bool {
	for _, b := range value {
		if b != 0 {
			return false
		}
	}
	return true
}
