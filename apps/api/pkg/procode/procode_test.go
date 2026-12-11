package procode

import (
	"regexp"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
)

var formatted = regexp.MustCompile(`^PRO-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$`)

func TestGenerateHasTheFormattedShape(t *testing.T) {
	seen := map[string]bool{}
	for range 200 {
		c := Generate()
		if !formatted.MatchString(c) {
			t.Fatalf("Generate() = %q, not PRO-XXXXX-XXXXX", c)
		}
		if seen[c] {
			t.Fatalf("Generate() repeated %q in 200 draws", c)
		}
		seen[c] = true
		if got, ok := Normalize(c); !ok || got != c {
			t.Fatalf("Normalize(%q) = %q, %v; want the code back", c, got, ok)
		}
	}
}

// The register handler tells a referral code from an invite code by length
// alone, so a code body must have neither length.
func TestBodyNeverHasAReferralShape(t *testing.T) {
	if BodyLength == referral.CodeLength || BodyLength == referral.InviteCodeLength {
		t.Fatalf("BodyLength %d collides with a referral code shape", BodyLength)
	}
}

func TestNormalize(t *testing.T) {
	cases := []struct {
		in, want string
		ok       bool
	}{
		{"PRO-ABCDE-12345", "PRO-ABCDE-12345", true},
		{"pro-abcde-12345", "PRO-ABCDE-12345", true},
		{"  abcde 12345 ", "PRO-ABCDE-12345", true},
		{"ABCDE12345", "PRO-ABCDE-12345", true},
		{"PRO-OBCDE-I234L", "PRO-0BCDE-12341", true},
		{"PRO-ABCDE-1234", "", false},
		{"PRO-ABCDE-123456", "", false},
		{"PRO-ABCDU-12345", "", false},
		{"PRO-ABCDÉ-12345", "", false},
		{"ABCD1234", "", false},
		{"", "", false},
	}
	for _, tc := range cases {
		got, ok := Normalize(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Errorf("Normalize(%q) = %q, %v; want %q, %v", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}
