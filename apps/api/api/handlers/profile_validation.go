package handlers

import (
	"fmt"
	"regexp"
	"strings"
)

// statusMaxLen is the maximum length of users.status in runes: Twitter's 280.
const statusMaxLen = 280

// ValidatePfpIndex returns nil iff i >= 0. Otherwise it returns a 400-style
// error with the field name baked in so callers can pass the message straight
// to gin.H{"error": err.Error()}.
func ValidatePfpIndex(i int) error {
	if i < 0 {
		return fmt.Errorf("pfp_index must be >= 0")
	}
	return nil
}

// ValidateUsername mirrors the signup-side `binding:"required"` rule:
// the field must be a non-empty string. No length cap, no character set —
// kept identical to HandleRegister so edit and signup accept the same inputs.
func ValidateUsername(s string) error {
	if s == "" {
		return fmt.Errorf("username must not be empty")
	}
	return nil
}

// ValidateStatus returns nil iff len(s) (in runes, NOT bytes) <= 280.
// Empty string is valid (means "set status to empty"); to clear status the
// caller passes JSON null at a higher layer, not "".
func ValidateStatus(s string) error {
	// Use len([]rune) so multi-byte characters count as 1.
	if n := len([]rune(s)); n > statusMaxLen {
		return fmt.Errorf("status exceeds %d characters (got %d)", statusMaxLen, n)
	}
	return nil
}

// xHandleMaxLen is X's own cap on a handle: 15 characters. Enforcing it here
// rather than accepting anything means a row can never hold a value that could
// not be a real handle — the column feeds a public leaderboard, and "identity"
// nobody can look up is worse than no identity at all.
const xHandleMaxLen = 15

// xHandlePattern is X's character set: ASCII letters, digits and underscore.
// Anchored, so a handle carrying a slash or an embedded "@" cannot slip
// through and be rendered as `@evil.com/x` on a public leaderboard row.
var xHandlePattern = regexp.MustCompile(`^[A-Za-z0-9_]+$`)

// NormalizeXHandle strips one leading "@" and surrounding whitespace.
//
// Callers paste handles both ways and Privy returns the bare form; storing
// exactly one canonical form (no sigil — see models.User.XHandle) is what lets
// every display layer prepend "@" unconditionally without ever printing "@@".
func NormalizeXHandle(s string) string {
	return strings.TrimPrefix(strings.TrimSpace(s), "@")
}

// ValidateXHandle returns nil iff s is a plausible X handle AFTER
// NormalizeXHandle: 1-15 characters of [A-Za-z0-9_].
//
// Deliberately NOT a uniqueness check. Two rows may hold the same handle,
// because this column records what Privy reported for a linked account and
// nothing here re-verifies ownership. A unique index would let whoever wrote
// first squat a handle and lock out the person who actually owns it on X. If
// handle impersonation ever becomes a real problem the fix is verifying with
// Privy at write time, not a constraint that punishes the victim.
func ValidateXHandle(s string) error {
	h := NormalizeXHandle(s)
	if h == "" {
		return fmt.Errorf("x_handle must not be empty (send null to unlink)")
	}
	if n := len([]rune(h)); n > xHandleMaxLen {
		return fmt.Errorf("x_handle exceeds %d characters (got %d)", xHandleMaxLen, n)
	}
	if !xHandlePattern.MatchString(h) {
		return fmt.Errorf("x_handle may contain only letters, digits and underscores")
	}
	return nil
}
