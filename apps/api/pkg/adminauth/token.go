package adminauth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"time"
)

// NewSessionToken mints one opaque session credential: a 256-bit random token
// (the cookie value, base64url) plus its SHA-256 hash (hex — the ONLY form
// ever stored, admin_sessions.token_hash). SHA-256 without salt/stretching is
// deliberate and sufficient here: the input is 256 bits of CSPRNG output, not
// a human password, so brute-forcing the preimage is infeasible and a DB dump
// yields nothing replayable.
func NewSessionToken() (token, tokenHash string, err error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", "", fmt.Errorf("adminauth: session token generation: %w", err)
	}
	token = base64.RawURLEncoding.EncodeToString(raw)
	return token, HashSessionToken(token), nil
}

// HashSessionToken maps a cookie value to its stored admin_sessions.token_hash.
func HashSessionToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// SessionRevokedByRotation reports whether a password rotation at rotatedAt
// revokes a session created at createdAt. Equal times revoke, because login
// stamps its session before it reads the hash.
func SessionRevokedByRotation(createdAt time.Time, rotatedAt *time.Time) bool {
	return rotatedAt != nil && !createdAt.After(*rotatedAt)
}
