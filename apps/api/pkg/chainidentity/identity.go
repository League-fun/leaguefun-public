package chainidentity

import (
	"encoding/hex"
	"fmt"
	"math/big"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type Family = settlement.Family

const (
	FamilyEVM    = settlement.FamilyEVM
	FamilySolana = settlement.FamilySolana

	deploymentIDPrefix = "lfd1_"
)

type DeploymentID string

type Address struct {
	family Family
	bytes  settlement.Address
}

func ParseNativeAddress(family Family, value []byte) (Address, error) {
	canonical, err := settlement.CanonicalAddress(family, value)
	if err != nil {
		return Address{}, err
	}
	return Address{family: family, bytes: canonical}, nil
}

func ParseAddress(family Family, value string) (Address, error) {
	switch family {
	case FamilyEVM:
		if len(value) != 42 || !strings.HasPrefix(value, "0x") {
			return Address{}, fmt.Errorf("EVM address must use 0x followed by 40 hex digits")
		}
		native, err := hex.DecodeString(value[2:])
		if err != nil {
			return Address{}, fmt.Errorf("EVM address is not hex: %w", err)
		}
		canonical, err := settlement.CanonicalAddress(family, native)
		if err != nil {
			return Address{}, err
		}
		return Address{family: family, bytes: canonical}, nil
	case FamilySolana:
		native, err := decodeBase58(value)
		if err != nil {
			return Address{}, fmt.Errorf("Solana address: %w", err)
		}
		if len(native) != 32 {
			return Address{}, fmt.Errorf("Solana address decodes to %d bytes, want 32", len(native))
		}
		if encodeBase58(native) != value {
			return Address{}, fmt.Errorf("Solana address is not canonical base58")
		}
		canonical, err := settlement.CanonicalAddress(family, native)
		if err != nil {
			return Address{}, err
		}
		return Address{family: family, bytes: canonical}, nil
	default:
		return Address{}, fmt.Errorf("unknown chain family %d", family)
	}
}

func (a Address) Family() Family {
	return a.family
}

func (a Address) Bytes32() [32]byte {
	return [32]byte(a.bytes)
}

func (a Address) String() string {
	switch a.family {
	case FamilyEVM:
		return "0x" + hex.EncodeToString(a.bytes[12:])
	case FamilySolana:
		return encodeBase58(a.bytes[:])
	default:
		return ""
	}
}

func DeploymentIDFromDomain(domain settlement.Hash) (DeploymentID, error) {
	if domain == (settlement.Hash{}) {
		return "", fmt.Errorf("deployment domain is zero")
	}
	return DeploymentID(deploymentIDPrefix + hex.EncodeToString(domain[:])), nil
}

func ParseDeploymentID(value string) (DeploymentID, error) {
	if len(value) != len(deploymentIDPrefix)+64 || !strings.HasPrefix(value, deploymentIDPrefix) {
		return "", fmt.Errorf("deployment ID must use %s followed by 64 hex digits", deploymentIDPrefix)
	}
	if _, err := hex.DecodeString(value[len(deploymentIDPrefix):]); err != nil {
		return "", fmt.Errorf("deployment ID is not hex: %w", err)
	}
	if value != strings.ToLower(value) {
		return "", fmt.Errorf("deployment ID must be lowercase")
	}
	if strings.Trim(value[len(deploymentIDPrefix):], "0") == "" {
		return "", fmt.Errorf("deployment ID domain is zero")
	}
	return DeploymentID(value), nil
}

func EVMNetworkIdentity(chainID *big.Int) ([32]byte, error) {
	return settlement.EVMNetworkIdentity(chainID)
}

func SolanaNetworkIdentity(genesisHash string) ([32]byte, error) {
	decoded, err := decodeBase58(genesisHash)
	if err != nil {
		return [32]byte{}, fmt.Errorf("Solana genesis hash: %w", err)
	}
	if len(decoded) != 32 {
		return [32]byte{}, fmt.Errorf("Solana genesis hash decodes to %d bytes, want 32", len(decoded))
	}
	if encodeBase58(decoded) != genesisHash {
		return [32]byte{}, fmt.Errorf("Solana genesis hash is not canonical base58")
	}
	var result [32]byte
	copy(result[:], decoded)
	if result == ([32]byte{}) {
		return [32]byte{}, fmt.Errorf("Solana genesis hash is zero")
	}
	return result, nil
}

func EVMLeagueReference(value *big.Int) ([32]byte, error) {
	return settlement.EVMLeagueReference(value)
}

func SolanaLeagueReference(value string) ([32]byte, error) {
	address, err := ParseAddress(FamilySolana, value)
	if err != nil {
		return [32]byte{}, err
	}
	return address.Bytes32(), nil
}

func ParseNativeLeagueReference(family Family, value []byte) ([32]byte, error) {
	var reference [32]byte
	if len(value) != len(reference) {
		return reference, fmt.Errorf("native league reference length is %d, want 32", len(value))
	}
	copy(reference[:], value)
	switch family {
	case FamilyEVM:
		return reference, nil
	case FamilySolana:
		return settlement.SolanaLeagueReference(reference[:])
	default:
		return [32]byte{}, fmt.Errorf("unknown chain family %d", family)
	}
}

func decodeBase58(value string) ([]byte, error) {
	if len(value) < 32 || len(value) > 44 {
		return nil, fmt.Errorf("base58 value length is %d, want 32 through 44", len(value))
	}
	return solanatx.DecodeBase58(value)
}

func encodeBase58(value []byte) string { return solanatx.EncodeBase58(value) }
