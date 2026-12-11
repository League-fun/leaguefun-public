package referral

import (
	"strings"
	"testing"
)

func TestGenerateCode_Diversity(t *testing.T) {
	// 1000 calls; with 1.1e12 keyspace, all 1000 should be distinct in
	// any non-pathological RNG.
	seen := make(map[string]struct{}, 1000)
	for i := 0; i < 1000; i++ {
		c := GenerateCode()
		if _, dup := seen[c]; dup {
			t.Fatalf("duplicate code %q produced within 1000 calls (RNG quality regression)", c)
		}
		seen[c] = struct{}{}
	}
}

func TestAlphabetIs32CharsAndCanonical(t *testing.T) {
	if len(AlphabetCrockford32) != 32 {
		t.Fatalf("alphabet must be exactly 32 characters, got %d", len(AlphabetCrockford32))
	}
	for _, banned := range "ILOU" {
		if strings.ContainsRune(AlphabetCrockford32, banned) {
			t.Fatalf("alphabet must not contain confusable %q", banned)
		}
	}
}

func TestIsValidCodeShape(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want bool
	}{
		{"valid length-8 all alphabet", "ABCD1234", true},
		{"valid all digits", "00000000", true},
		{"valid all letters Z", "ZZZZZZZZ", true},
		{"empty", "", false},
		{"length 7", "ABCD123", false},
		{"length 9", "ABCD12345", false},
		{"contains I (Crockford-confusable)", "IBCDE234", false},
		{"contains L (Crockford-confusable)", "LBCDE234", false},
		{"contains O (Crockford-confusable)", "OBCDE234", false},
		{"contains U (Crockford-confusable)", "UBCDE234", false},
		{"lowercase rejected (caller upper-cases at boundary)", "abc12345", false},
		{"contains hyphen", "ABCD-234", false},
		{"contains space", "ABCD 234", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := IsValidCodeShape(tc.in)
			if got != tc.want {
				t.Fatalf("IsValidCodeShape(%q) = %v, want %v", tc.in, got, tc.want)
			}
		})
	}
}

func TestIsValidCodeShape_RoundTripWithGenerateCode(t *testing.T) {
	// Shape-valid means the right length and Crockford-32 only.
	for i := 0; i < 1000; i++ {
		c := GenerateCode()
		if !IsValidCodeShape(c) {
			t.Fatalf("GenerateCode() produced %q which fails IsValidCodeShape", c)
		}
	}
}

// A code's kind comes from its shape alone, so the two shapes must never
// accept the same string.
func TestInviteAndPremiumShapesNeverOverlap(t *testing.T) {
	for i := 0; i < 200; i++ {
		invite, premium := GenerateInviteCode(), GenerateCode()
		if !IsValidInviteCodeShape(invite) || IsValidCodeShape(invite) {
			t.Fatalf("invite code %q: invite shape %v, premium shape %v", invite, IsValidInviteCodeShape(invite), IsValidCodeShape(invite))
		}
		if !IsValidCodeShape(premium) || IsValidInviteCodeShape(premium) {
			t.Fatalf("premium code %q: premium shape %v, invite shape %v", premium, IsValidCodeShape(premium), IsValidInviteCodeShape(premium))
		}
	}
	if InviteCodeLength == CodeLength {
		t.Fatal("the two code kinds have the same length")
	}
	for _, bad := range []string{"", "ABCDE", "ABCDEFG", "abcdef", "ABCDEI"} {
		if IsValidInviteCodeShape(bad) {
			t.Errorf("IsValidInviteCodeShape(%q) = true", bad)
		}
	}
}
