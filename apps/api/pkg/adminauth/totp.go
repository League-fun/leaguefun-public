package adminauth

import (
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

// TOTPPeriod is the RFC 6238 step length that authenticator apps use.
const TOTPPeriod = 30

// MatchTOTPStep returns the step, within one step of now, whose code is code.
// The caller records the step so the same code cannot be accepted twice.
func MatchTOTPStep(code, secret string, now time.Time) (int64, bool) {
	opts := totp.ValidateOpts{Period: TOTPPeriod, Skew: 0, Digits: otp.DigitsSix, Algorithm: otp.AlgorithmSHA1}
	current := now.Unix() / TOTPPeriod
	for step := current + 1; step >= current-1; step-- {
		ok, err := totp.ValidateCustom(code, secret, time.Unix(step*TOTPPeriod, 0), opts)
		if err == nil && ok {
			return step, true
		}
	}
	return 0, false
}
