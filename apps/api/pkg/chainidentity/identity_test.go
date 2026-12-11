package chainidentity

import (
	"encoding/hex"
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
)

func TestEVMAddressCanonicalForm(t *testing.T) {
	address, err := ParseAddress(FamilyEVM, "0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB")
	if err != nil {
		t.Fatal(err)
	}
	if got, want := address.String(), "0xc62d6349d3564bd06ace93f1c1ab6de30edd85eb"; got != want {
		t.Fatalf("address = %s, want %s", got, want)
	}
	bytes := address.Bytes32()
	if strings.Trim(string(bytes[:12]), "\x00") != "" {
		t.Fatal("EVM address is not left padded")
	}
}

func TestSolanaAddressCanonicalForm(t *testing.T) {
	const wrappedSOL = "So11111111111111111111111111111111111111112"
	address, err := ParseAddress(FamilySolana, wrappedSOL)
	if err != nil {
		t.Fatal(err)
	}
	if address.String() != wrappedSOL {
		t.Fatalf("address = %s, want %s", address, wrappedSOL)
	}
	if _, err := SolanaLeagueReference(wrappedSOL); err != nil {
		t.Fatal(err)
	}
}

func TestSolanaGenesisHashCanonicalForm(t *testing.T) {
	const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2grs"
	identity, err := SolanaNetworkIdentity(mainnetGenesis)
	if err != nil {
		t.Fatal(err)
	}
	if encodeBase58(identity[:]) != mainnetGenesis {
		t.Fatal("genesis hash did not round trip")
	}
}

func TestDeploymentIDUsesCanonicalDomain(t *testing.T) {
	domainBytes, err := hex.DecodeString("563c0aec278a3c0b0e6263242bff652556e4213467552dc050256f6175fea873")
	if err != nil {
		t.Fatal(err)
	}
	var domain settlement.Hash
	copy(domain[:], domainBytes)
	id, err := DeploymentIDFromDomain(domain)
	if err != nil {
		t.Fatal(err)
	}
	const want = "lfd1_563c0aec278a3c0b0e6263242bff652556e4213467552dc050256f6175fea873"
	if id != want {
		t.Fatalf("deployment ID = %s, want %s", id, want)
	}
	if parsed, err := ParseDeploymentID(string(id)); err != nil || parsed != id {
		t.Fatalf("parse deployment ID = %s, %v", parsed, err)
	}
}

func TestEVMLeagueReferenceIncludesZero(t *testing.T) {
	if reference, err := EVMLeagueReference(new(big.Int)); err != nil || reference != ([32]byte{}) {
		t.Fatalf("zero league reference = %x, %v", reference, err)
	}
	if reference, err := ParseNativeLeagueReference(FamilyEVM, make([]byte, 32)); err != nil || reference != ([32]byte{}) {
		t.Fatalf("zero native EVM league reference = %x, %v", reference, err)
	}
	if _, err := ParseNativeLeagueReference(FamilySolana, make([]byte, 32)); err == nil {
		t.Fatal("zero native Solana league reference was accepted")
	}
}

func TestIdentityRejectsInvalidValues(t *testing.T) {
	tests := []struct {
		name string
		run  func() error
	}{
		{"unknown family", func() error { _, err := ParseAddress(9, "value"); return err }},
		{"EVM short", func() error { _, err := ParseAddress(FamilyEVM, "0x01"); return err }},
		{"EVM uppercase prefix", func() error {
			_, err := ParseAddress(FamilyEVM, "0X1111111111111111111111111111111111111111")
			return err
		}},
		{"EVM zero", func() error { _, err := ParseAddress(FamilyEVM, "0x"+strings.Repeat("0", 40)); return err }},
		{"Solana invalid character", func() error { _, err := ParseAddress(FamilySolana, strings.Repeat("1", 31)+"O"); return err }},
		{"Solana oversized", func() error { _, err := ParseAddress(FamilySolana, strings.Repeat("1", 45)); return err }},
		{"Solana zero", func() error { _, err := ParseAddress(FamilySolana, strings.Repeat("1", 32)); return err }},
		{"zero domain", func() error { _, err := DeploymentIDFromDomain(settlement.Hash{}); return err }},
		{"uppercase ID", func() error { _, err := ParseDeploymentID("lfd1_" + strings.Repeat("A", 64)); return err }},
		{"zero ID", func() error { _, err := ParseDeploymentID("lfd1_" + strings.Repeat("0", 64)); return err }},
		{"zero chain ID", func() error { _, err := EVMNetworkIdentity(new(big.Int)); return err }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := test.run(); err == nil {
				t.Fatal("invalid value was accepted")
			}
		})
	}
}
