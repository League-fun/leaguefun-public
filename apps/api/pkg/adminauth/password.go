// Package adminauth holds the pure crypto/auth primitives behind the admin
// panel's session auth (docs/ADMIN_AUTH.md): argon2id password hashing,
// AES-256-GCM encryption for TOTP seeds, opaque session tokens, and the
// login-endpoint rate limiter. It deliberately has NO gin/gorm imports — every
// function is a leaf usable from handlers, middleware, and cmd/adminuser, and
// testable hermetically.
package adminauth

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"strings"

	"golang.org/x/crypto/argon2"
)

// argon2id parameters. These follow the golang.org/x/crypto/argon2 IDKey
// recommendation (time=1, memory=64 MiB, threads=4) — well above the OWASP
// minimum. Encoded into every hash string, so they can be raised later without
// invalidating existing hashes (verification reads the stored parameters).
const (
	argonTime    = 1
	argonMemory  = 64 * 1024 // KiB → 64 MiB
	argonThreads = 4
	argonKeyLen  = 32
	argonSaltLen = 16
)

// HashPassword derives a PHC-encoded argon2id hash of password with a fresh
// random salt: $argon2id$v=19$m=65536,t=1,p=4$<b64salt>$<b64key>.
func HashPassword(password string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("adminauth: salt generation: %w", err)
	}
	key := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	return fmt.Sprintf(
		"$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version,
		argonMemory, argonTime, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(key),
	), nil
}

// VerifyPassword reports whether password matches the PHC-encoded argon2id
// hash. It re-derives with the parameters STORED IN THE HASH (not the current
// package constants), so parameter bumps never lock out existing users, and
// compares in constant time. A malformed hash simply verifies false — the
// caller treats it as a wrong password, never as a reason to bypass.
func VerifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	// ["", "argon2id", "v=19", "m=...,t=...,p=...", salt, key]
	if len(parts) != 6 || parts[1] != "argon2id" {
		return false
	}
	var version int
	if _, err := fmt.Sscanf(parts[2], "v=%d", &version); err != nil || version != argon2.Version {
		return false
	}
	var memory, timeCost uint32
	var threads uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &timeCost, &threads); err != nil {
		return false
	}
	if memory == 0 || timeCost == 0 || threads == 0 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(want) == 0 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, timeCost, memory, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

// GeneratePassword returns a strong random initial password for cmd/adminuser
// create: 24 random bytes, base64url-encoded (32 chars, ~144 bits of entropy).
// Printed once by the CLI and never stored in the clear.
func GeneratePassword() (string, error) {
	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("adminauth: password generation: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}
