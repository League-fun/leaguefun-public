package chainidentity

import (
	"fmt"
	"math/big"
)

// ChainKey names one network in CAIP-2 form: eip155:<chain id> for an EVM
// chain, and solana:<first 32 characters of the base58 genesis hash> for a
// Solana cluster. Every deployment on one network shares the key.
func ChainKey(family Family, network [32]byte) (string, error) {
	if network == ([32]byte{}) {
		return "", fmt.Errorf("network identity is zero")
	}
	switch family {
	case FamilyEVM:
		return "eip155:" + new(big.Int).SetBytes(network[:]).String(), nil
	case FamilySolana:
		genesis := encodeBase58(network[:])
		if len(genesis) > 32 {
			genesis = genesis[:32]
		}
		return "solana:" + genesis, nil
	default:
		return "", fmt.Errorf("unknown chain family %d", family)
	}
}

// ChainKeyOf is ChainKey over a stored network identity column.
func ChainKeyOf(family uint8, network []byte) (string, error) {
	if len(network) != 32 {
		return "", fmt.Errorf("network identity length is %d, want 32", len(network))
	}
	return ChainKey(Family(family), [32]byte(network))
}
