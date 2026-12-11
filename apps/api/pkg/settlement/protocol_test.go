package settlement

import (
	"errors"
	"testing"
)

func TestDeploymentDomainRejectsInvalidInputs(t *testing.T) {
	network := [32]byte{31: 1}
	evm := bytesOf(20, 1)
	solana := bytesOf(32, 1)

	tests := []Deployment{
		{Family: 0, NetworkIdentity: network, ExecutionAddress: evm},
		{Family: FamilyEVM, ExecutionAddress: evm},
		{Family: FamilyEVM, NetworkIdentity: network, ExecutionAddress: evm[:19]},
		{Family: FamilyEVM, NetworkIdentity: network, ExecutionAddress: evm, ConfigurationAddress: evm},
		{Family: FamilySolana, NetworkIdentity: network, ExecutionAddress: solana, ConfigurationAddress: solana[:31]},
		{Family: FamilySolana, NetworkIdentity: network, ExecutionAddress: solana, ConfigurationAddress: make([]byte, 32)},
	}
	for i, input := range tests {
		if _, err := DeploymentDomain(input); !errors.Is(err, ErrInvalidEncoding) {
			t.Errorf("case %d: got %v, want ErrInvalidEncoding", i, err)
		}
	}
}

func bytesOf(length int, value byte) []byte {
	result := make([]byte, length)
	for i := range result {
		result[i] = value
	}
	return result
}
