// Package referral hosts pure helper code for the referral program: the
// Crockford-32 code generator and SplitBps.
//
// Pure: no DB, no net, no goroutines, no package-level state beyond the
// alphabet and length constants. This file imports only stdlib.
package referral

import (
	crand "crypto/rand"
	"math/big"
	"strings"
)

// AlphabetCrockford32 is the 32-character Crockford base-32 alphabet:
// 0-9 and A-Z minus I, L, O, U. No visually-confusable pairs; safe to type
// verbally or paste into a URL/SMS (D-01).
const AlphabetCrockford32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// CodeLength is the fixed length of generated referral codes (D-02).
// 32^8 ~= 1.1e12 keyspace; collision probability is negligible at any
// conceivable user count.
const CodeLength = 8

// GenerateCode returns a fresh 8-character upper-case Crockford-32 referral
// code. Uses crypto/rand for unpredictability. The caller (the GORM repo)
// is responsible for the UNIQUE-collision retry loop (D-03).
func GenerateCode() string {
	return generate(CodeLength)
}

// InviteCodeLength is the length of a free Reward Hub invite code. It differs
// from CodeLength, so the shape alone says which kind a code is
// (docs/DECISIONS.md, 2026-11-21). 32^6 ~= 1.1e9 keyspace; the caller retries
// on a collision.
const InviteCodeLength = 6

// GenerateInviteCode returns a fresh invite code in the same alphabet.
func GenerateInviteCode() string {
	return generate(InviteCodeLength)
}

// IsValidInviteCodeShape is IsValidCodeShape for an invite code.
func IsValidInviteCodeShape(s string) bool {
	return hasShape(s, InviteCodeLength)
}

func generate(length int) string {
	out := make([]byte, length)
	max := big.NewInt(int64(len(AlphabetCrockford32)))
	for i := 0; i < length; i++ {
		n, err := crand.Int(crand.Reader, max)
		if err != nil {
			// crypto/rand on a posix system effectively cannot fail; if
			// the OS is in such a degraded state that /dev/urandom is
			// unreadable, panicking is the correct response - the program
			// cannot do anything useful.
			panic("referral.GenerateCode: crypto/rand failed: " + err.Error())
		}
		out[i] = AlphabetCrockford32[n.Int64()]
	}
	return string(out)
}

// IsValidCodeShape reports whether s is a syntactically valid Crockford-32
// referral code: exactly CodeLength chars, every char in AlphabetCrockford32.
// Pure shape check — does NOT consult the DB. Pair with
// ReferralRepo.GetUserByCode to determine whether the code is actually
// registered to a user.
//
// Returns false for: empty string, wrong length, lowercase input (caller
// MUST upper-case at the boundary — see HandleRegister),
// any Crockford-confusable (I, L, O, U).
func IsValidCodeShape(s string) bool {
	return hasShape(s, CodeLength)
}

func hasShape(s string, length int) bool {
	if len(s) != length {
		return false
	}
	for i := 0; i < len(s); i++ {
		if strings.IndexByte(AlphabetCrockford32, s[i]) < 0 {
			return false
		}
	}
	return true
}
