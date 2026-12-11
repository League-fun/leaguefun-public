package handlers

import (
	"math/big"
	"testing"
)

// TestEntryFeeToTokenAmount pins the 1:1 payment-token denomination of league
// entry fees. EntryFee is stored in payment-token minor units
// (2-decimal cents scale) and converted to the token's atomic units with no
// exchange rate.
func TestEntryFeeToTokenAmount(t *testing.T) {
	cases := []struct {
		name          string
		entryFeeCents int64
		decimals      uint8
		want          string // decimal string of expected big.Int
	}{
		{"20.00 tokens at 6 decimals", 2000, 6, "20000000"},
		{"20.00 tokens at 18 decimals", 2000, 18, "20000000000000000000"},
		{"zero fee", 0, 6, "0"},
		{"1.50 tokens at 6 decimals", 150, 6, "1500000"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := entryFeeToTokenAmount(tc.entryFeeCents, tc.decimals)
			want, ok := new(big.Int).SetString(tc.want, 10)
			if !ok {
				t.Fatalf("bad want literal %q", tc.want)
			}
			if got.Cmp(want) != 0 {
				t.Fatalf("entryFeeToTokenAmount(%d, %d) = %s, want %s",
					tc.entryFeeCents, tc.decimals, got.String(), want.String())
			}
		})
	}
}
