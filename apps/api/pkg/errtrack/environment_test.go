package errtrack

import (
	"math/big"
	"testing"
)

func TestEnvironmentForChain(t *testing.T) {
	cases := []struct {
		name    string
		chainID *big.Int
		want    string
	}{
		{"base mainnet", big.NewInt(8453), "mainnet"},
		{"base sepolia", big.NewInt(84532), "testnet"},
		{"local anvil", big.NewInt(31337), "local"},
		// An unknown chain must NOT be guessed into mainnet or testnet: one
		// would invent an incident, the other would bury one.
		{"unknown chain", big.NewInt(1), "chain-1"},
		{"nil chain", nil, "unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := EnvironmentForChain(tc.chainID); got != tc.want {
				t.Errorf("EnvironmentForChain(%v) = %q, want %q", tc.chainID, got, tc.want)
			}
		})
	}
}

// Sepolia must never report as mainnet — that is the specific confusion the
// owner asked for this mapping to prevent, and the one that would make a
// testnet blow-up look like a live money incident.
func TestEnvironmentForChain_SepoliaIsNeverMainnet(t *testing.T) {
	if got := EnvironmentForChain(big.NewInt(84532)); got == "mainnet" {
		t.Fatal("Base Sepolia reported as mainnet")
	}
}
