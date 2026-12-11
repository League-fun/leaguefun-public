package wallet

import "testing"

func TestNormalize(t *testing.T) {
	const checksummed = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
	const lower = "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"

	cases := []struct {
		name, in, want string
	}{
		{"checksummed → lower", checksummed, lower},
		{"already lower", lower, lower},
		{"uppercase hex", "0X5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED", "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"},
		{"surrounding whitespace trimmed", "  " + checksummed + "\n", lower},
		{"empty stays empty", "", ""},
		{"Solana base58 keeps its case", " 4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY ", "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := Normalize(tc.in); got != tc.want {
				t.Errorf("Normalize(%q) = %q; want %q", tc.in, got, tc.want)
			}
		})
	}
}

// TestNormalizeIdempotent pins idempotency: Normalize(Normalize(x)) == Normalize(x).
// Writes apply Normalize and a backfill applies LOWER(); both must agree and be
// stable under re-application so re-running them never churns data.
func TestNormalizeIdempotent(t *testing.T) {
	inputs := []string{"0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "  0xABC  ", "", "0xdef"}
	for _, in := range inputs {
		once := Normalize(in)
		if twice := Normalize(once); twice != once {
			t.Errorf("Normalize not idempotent for %q: once=%q twice=%q", in, once, twice)
		}
	}
}

// TestChecksum asserts the presentation form is the canonical EIP-55 mixed-case
// rendering regardless of the casing the value was stored in — so a lowercased
// stored address still serializes to the checksummed form clients expect.
func TestChecksum(t *testing.T) {
	const checksummed = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
	for _, in := range []string{
		checksummed,
		"0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", // lower
		"0X5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED", // upper
	} {
		if got := Checksum(in); got != checksummed {
			t.Errorf("Checksum(%q) = %q; want %q", in, got, checksummed)
		}
	}
}

// TestNormalizeChecksumRoundTrip locks the storage↔presentation contract: a
// value normalized for storage still checksums back to the canonical form, so
// lowercasing at write time never degrades what the API returns.
func TestNormalizeChecksumRoundTrip(t *testing.T) {
	const checksummed = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
	if got := Checksum(Normalize(checksummed)); got != checksummed {
		t.Errorf("Checksum(Normalize(%q)) = %q; want %q", checksummed, got, checksummed)
	}
}

// A Solana address is not hex, and Checksum returns it unchanged rather than
// the zero address.
func TestChecksumKeepsANonHexAddress(t *testing.T) {
	const solana = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"
	if got := Checksum(solana); got != solana {
		t.Fatalf("Checksum(%q) = %q", solana, got)
	}
}
