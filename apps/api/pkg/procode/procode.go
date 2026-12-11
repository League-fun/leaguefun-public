// Package procode generates and parses the single-use codes that grant the
// PRO badge (docs/DECISIONS.md, 2026-11-26). It is pure: no database, no
// network.
package procode

import (
	crand "crypto/rand"
	"math/big"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
)

// BodyLength is 10 so that a code body never has the shape of an 8-character
// premium referral code or a 6-character invite code. 32^10 is about 1.1e15.
const BodyLength = 10

// Prefix starts every formatted code.
const Prefix = "PRO"

// MaxBatch is the largest batch one admin request can generate.
const MaxBatch = 500

// Generate returns a fresh code in its formatted form, PRO-XXXXX-XXXXX.
func Generate() string {
	body := make([]byte, BodyLength)
	max := big.NewInt(int64(len(referral.AlphabetCrockford32)))
	for i := range body {
		n, err := crand.Int(crand.Reader, max)
		if err != nil {
			panic("procode.Generate: crypto/rand failed: " + err.Error())
		}
		body[i] = referral.AlphabetCrockford32[n.Int64()]
	}
	return format(string(body))
}

// Normalize turns what a player typed into the stored form. It accepts any
// case, spaces and dashes, and the prefix is optional. It reads O as 0 and
// I or L as 1, the Crockford decoding rule, because a player copies a code
// from an image or a message by eye. ok is false for anything that cannot be
// a code.
func Normalize(input string) (code string, ok bool) {
	compact := strings.Map(func(r rune) rune {
		if r == ' ' || r == '-' || r == '\t' {
			return -1
		}
		return r
	}, strings.ToUpper(strings.TrimSpace(input)))
	// The prefix comes off before the O-to-0 rule, which would read it as PR0.
	if len(compact) == len(Prefix)+BodyLength {
		compact = strings.TrimPrefix(compact, Prefix)
	}
	if len(compact) != BodyLength {
		return "", false
	}
	body := []byte(compact)
	for i, c := range body {
		switch c {
		case 'O':
			body[i] = '0'
		case 'I', 'L':
			body[i] = '1'
		}
		if strings.IndexByte(referral.AlphabetCrockford32, body[i]) < 0 {
			return "", false
		}
	}
	return format(string(body)), true
}

func format(body string) string {
	return Prefix + "-" + body[:5] + "-" + body[5:]
}
