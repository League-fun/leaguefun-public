package chainidentity

import (
	"errors"
	"math/big"
	"testing"
)

func TestEVMRegistrationDerivesTheConfiguredDeployment(t *testing.T) {
	proxy := make([]byte, 20)
	proxy[19] = 7
	registration, err := EVMRegistration(big.NewInt(8453), proxy)
	if err != nil {
		t.Fatal(err)
	}
	if registration.RegistryKey != "evm-8453-0000000000000000000000000000000000000007" ||
		registration.ManifestPath != ConfiguredManifestPath || registration.NativeConfiguration() != nil {
		t.Fatalf("registration = %+v", registration)
	}
	stored := StoredDeployment{
		ID: registration.Identity.ID, Family: FamilyEVM, NetworkIdentity: registration.Identity.NetworkIdentity,
		ExecutionAddress: registration.NativeExecution(),
	}
	if err := registration.MatchesStored(stored); err != nil {
		t.Fatal(err)
	}
	stored.ExecutionAddress = append([]byte(nil), proxy...)
	stored.ExecutionAddress[0] = 1
	if err := registration.MatchesStored(stored); !errors.Is(err, ErrRegistrationConflict) {
		t.Fatalf("mismatched stored identity = %v", err)
	}
	if _, err := EVMRegistration(big.NewInt(0), proxy); err == nil {
		t.Fatal("chain 0 was registered")
	}
}

func TestSolanaRegistrationRequiresCanonicalIdentity(t *testing.T) {
	program, _ := ParseNativeAddress(FamilySolana, append(make([]byte, 31), 1))
	config, _ := ParseNativeAddress(FamilySolana, append(make([]byte, 31), 2))
	genesis, _ := ParseNativeAddress(FamilySolana, append(make([]byte, 31), 3))
	registration, err := SolanaRegistration("local-solana", genesis.String(), program.String(), config.String())
	if err != nil {
		t.Fatal(err)
	}
	if registration.Identity.Family != FamilySolana || registration.NativeConfiguration() == nil {
		t.Fatalf("registration = %+v", registration)
	}
	for name, values := range map[string][4]string{
		"key":     {"Bad Key", genesis.String(), program.String(), config.String()},
		"genesis": {"local", "not-base58-0OIl", program.String(), config.String()},
		"program": {"local", genesis.String(), "0x01", config.String()},
		"config":  {"local", genesis.String(), program.String(), ""},
	} {
		if _, err := SolanaRegistration(values[0], values[1], values[2], values[3]); err == nil {
			t.Fatalf("invalid %s was registered", name)
		}
	}
}
