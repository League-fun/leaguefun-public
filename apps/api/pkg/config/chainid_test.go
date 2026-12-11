package config

import (
	"math/big"
	"testing"
)

// TestParseChainID_HexIsNotSilentlyDecimal pins that "0x2105" is not read as
// decimal 2105.
//
// 0x2105 IS Base mainnet (8453). Stripping the prefix and parsing base 10
// would give chain 2105 — a different, real chain — with no error anywhere,
// and the chain id chooses the Sentry environment, so a hex-spelled mainnet
// config would file every production event under "chain-2105".
func TestParseChainID_HexIsNotSilentlyDecimal(t *testing.T) {
	cases := map[string]int64{
		"8453":   8453,  // Base mainnet, decimal
		"0x2105": 8453,  // Base mainnet, hex — the same chain, and must parse as one
		"84532":  84532, // Base Sepolia
		"31337":  31337, // Anvil
		"":       31337, // unset defaults to Anvil
	}
	// Documented edge of base 0, not a defect worth changing the base for: a
	// leading zero means OCTAL, so "0755" would read as 493. Chain ids are not
	// written that way, and the one spelling someone might plausibly try —
	// "084532" — panics instead of mis-parsing, because 8 is not an octal digit.
	// Pinned here so the behaviour is a decision rather than a surprise.
	for raw, want := range cases {
		got := ParseChainID(raw)
		if got == nil || got.Cmp(big.NewInt(want)) != 0 {
			t.Errorf("ParseChainID(%q) = %v, want %d", raw, got, want)
		}
	}
}

// The octal edge of base 0, pinned: a leading-zero string with a non-octal digit
// panics rather than silently becoming a different chain, which is the outcome
// that matters. (An all-octal-digit string like "0755" WOULD be read as octal —
// see the note in the table above; nobody spells a chain id that way.)
func TestParseChainID_LeadingZeroWithNonOctalDigitPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("ParseChainID did not panic on \"084532\"")
		}
	}()
	ParseChainID("084532")
}

// A malformed value must still panic rather than default: a server that cannot
// say which chain it is on signs for a network nobody chose.
func TestParseChainID_MalformedPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("ParseChainID did not panic on a malformed chain id")
		}
	}()
	ParseChainID("not-a-chain")
}
