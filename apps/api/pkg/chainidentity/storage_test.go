package chainidentity

import (
	"encoding/hex"
	"math/big"
	"testing"
)

func TestValidateStoredDeploymentBindsIDToIdentity(t *testing.T) {
	network, err := EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	execution, err := hex.DecodeString("1111111111111111111111111111111111111111")
	if err != nil {
		t.Fatal(err)
	}
	stored := StoredDeployment{
		ID:                   "lfd1_563c0aec278a3c0b0e6263242bff652556e4213467552dc050256f6175fea873",
		Family:               FamilyEVM,
		NetworkIdentity:      network,
		ExecutionAddress:     execution,
		ConfigurationAddress: nil,
	}
	identity, err := ValidateStoredDeployment(stored)
	if err != nil {
		t.Fatal(err)
	}
	if identity.ID != stored.ID {
		t.Fatalf("identity ID = %s, want %s", identity.ID, stored.ID)
	}

	stored.ID = "lfd1_" + "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
	if _, err := ValidateStoredDeployment(stored); err == nil {
		t.Fatal("mismatched deployment ID was accepted")
	}
}

func TestValidateStoredDeploymentRejectsMixedFamilyFields(t *testing.T) {
	network, _ := EVMNetworkIdentity(big.NewInt(8453))
	stored := StoredDeployment{
		ID:                   "lfd1_563c0aec278a3c0b0e6263242bff652556e4213467552dc050256f6175fea873",
		Family:               FamilyEVM,
		NetworkIdentity:      network,
		ExecutionAddress:     make([]byte, 20),
		ConfigurationAddress: make([]byte, 32),
	}
	stored.ExecutionAddress[19] = 1
	stored.ConfigurationAddress[31] = 1
	if _, err := ValidateStoredDeployment(stored); err == nil {
		t.Fatal("EVM configuration address was accepted")
	}
}

func TestValidateStoredDeploymentDetachesMutableInsertBytes(t *testing.T) {
	network, err := EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	execution, err := hex.DecodeString("1111111111111111111111111111111111111111")
	if err != nil {
		t.Fatal(err)
	}
	stored := StoredDeployment{
		ID:               "lfd1_563c0aec278a3c0b0e6263242bff652556e4213467552dc050256f6175fea873",
		Family:           FamilyEVM,
		NetworkIdentity:  network,
		ExecutionAddress: execution,
	}
	identity, err := ValidateStoredDeployment(stored)
	if err != nil {
		t.Fatal(err)
	}
	wantDomain := identity.Domain
	wantAddress := identity.ExecutionAddress.Bytes32()

	stored.NetworkIdentity[31] ^= 0xff
	stored.ExecutionAddress[0] ^= 0xff
	if identity.Domain != wantDomain || identity.ExecutionAddress.Bytes32() != wantAddress {
		t.Fatal("validated deployment identity retained mutable insertion aliases")
	}
}
