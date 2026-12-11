package adminauth

import (
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
)

func TestMatchTOTPStep(t *testing.T) {
	key, err := totp.Generate(totp.GenerateOpts{Issuer: "test", AccountName: "a@example.com"})
	if err != nil {
		t.Fatal(err)
	}
	secret := key.Secret()
	now := time.Unix(1_800_000_015, 0)
	current := now.Unix() / TOTPPeriod

	for _, offset := range []int64{-1, 0, 1} {
		at := time.Unix((current+offset)*TOTPPeriod, 0)
		code, err := totp.GenerateCode(secret, at)
		if err != nil {
			t.Fatal(err)
		}
		step, ok := MatchTOTPStep(code, secret, now)
		if !ok || step != current+offset {
			t.Errorf("offset %d: step %d ok %v, want %d", offset, step, ok, current+offset)
		}
	}

	old, err := totp.GenerateCode(secret, time.Unix((current-2)*TOTPPeriod, 0))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := MatchTOTPStep(old, secret, now); ok {
		t.Error("a code two steps old matched")
	}
}
