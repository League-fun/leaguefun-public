package chainidentity

import (
	"math/big"
	"testing"
)

func TestChainKeyIsCAIP2(t *testing.T) {
	base, err := EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	mainnet, err := SolanaNetworkIdentity("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")
	if err != nil {
		t.Fatal(err)
	}
	devnet, err := SolanaNetworkIdentity("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		family  Family
		network [32]byte
		want    string
	}{
		{FamilyEVM, base, "eip155:8453"},
		{FamilySolana, mainnet, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"},
		{FamilySolana, devnet, "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"},
	} {
		got, err := ChainKey(tc.family, tc.network)
		if err != nil || got != tc.want {
			t.Errorf("ChainKey = %q, %v; want %q", got, err, tc.want)
		}
		stored, err := ChainKeyOf(uint8(tc.family), tc.network[:])
		if err != nil || stored != tc.want {
			t.Errorf("ChainKeyOf = %q, %v; want %q", stored, err, tc.want)
		}
	}
}

func TestChainKeyRefusesAMalformedNetwork(t *testing.T) {
	if _, err := ChainKey(FamilyEVM, [32]byte{}); err == nil {
		t.Error("zero network accepted")
	}
	if _, err := ChainKey(Family(9), [32]byte{1}); err == nil {
		t.Error("unknown family accepted")
	}
	if _, err := ChainKeyOf(1, []byte{1}); err == nil {
		t.Error("short network accepted")
	}
}
