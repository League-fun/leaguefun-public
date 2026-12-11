package handlers

import (
	"math"
	"testing"
)

// TestEntryFeeWithinCap pins the server-side entry-fee ceiling. leagues.entry_fee
// is an INTEGER column in Postgres, so an oversized fee would otherwise surface as
// an opaque 500 on INSERT; entryFeeWithinCap is the pure, table-tested gate the
// fresh create path checks to turn that into a clean 400 and bound the real-money
// per-seat stake.
func TestEntryFeeWithinCap(t *testing.T) {
	// Pin the constant so a silent change to the real-money ceiling fails loudly
	// here rather than quietly shipping.
	if maxCustomEntryFeeCents != 1_000_000 {
		t.Fatalf("maxCustomEntryFeeCents = %d, want 1_000_000 (10000.00 payment-token units)", maxCustomEntryFeeCents)
	}

	cases := []struct {
		name string
		fee  uint
		want bool
	}{
		{"zero fee (free league)", 0, true},
		{"typical 20.00", 2000, true},
		{"just under cap", 999_999, true},
		{"exactly at cap", 1_000_000, true},
		{"one over cap", 1_000_001, false},
		{"int32 max", 2_147_483_647, false},
		{"MaxUint32+1", math.MaxUint32 + 1, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := entryFeeWithinCap(tc.fee); got != tc.want {
				t.Errorf("entryFeeWithinCap(%d) = %v, want %v", tc.fee, got, tc.want)
			}
		})
	}
}
