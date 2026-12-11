package adminauth

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

// TestPasswordHashRoundTrip proves argon2id hashing verifies the original
// password, rejects everything else, and never emits the same hash twice
// (fresh salt per call).
func TestPasswordHashRoundTrip(t *testing.T) {
	const password = "correct horse battery staple"

	hash, err := HashPassword(password)
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	if !strings.HasPrefix(hash, "$argon2id$v=19$") {
		t.Errorf("hash %q lacks the PHC argon2id prefix", hash)
	}
	if strings.Contains(hash, password) {
		t.Error("hash contains the plaintext password")
	}

	if !VerifyPassword(password, hash) {
		t.Error("VerifyPassword rejected the correct password")
	}
	if VerifyPassword("wrong password", hash) {
		t.Error("VerifyPassword accepted a wrong password")
	}
	if VerifyPassword("", hash) {
		t.Error("VerifyPassword accepted an empty password")
	}

	hash2, err := HashPassword(password)
	if err != nil {
		t.Fatalf("HashPassword (second): %v", err)
	}
	if hash == hash2 {
		t.Error("two hashes of the same password are identical — salt is not fresh")
	}
	if !VerifyPassword(password, hash2) {
		t.Error("second hash does not verify")
	}
}

// TestVerifyPasswordMalformedHash proves every malformed encoding verifies
// false (treated as wrong password), never panics or passes.
func TestVerifyPasswordMalformedHash(t *testing.T) {
	cases := []string{
		"",
		"not a hash",
		"$argon2id$v=19$m=65536,t=1,p=4$badsalt!!!$AAAA",
		"$argon2id$v=19$m=65536,t=1,p=4$QUFBQQ$!!notb64",
		"$argon2i$v=19$m=65536,t=1,p=4$QUFBQQ$QUFBQQ",   // wrong variant
		"$argon2id$v=18$m=65536,t=1,p=4$QUFBQQ$QUFBQQ",  // wrong version
		"$argon2id$v=19$m=0,t=0,p=0$QUFBQQ$QUFBQQ",      // zero params
		"$argon2id$v=19$m=65536,t=1,p=4$QUFBQQ$QUFBQQ$", // extra segment
	}
	for _, encoded := range cases {
		if VerifyPassword("anything", encoded) {
			t.Errorf("VerifyPassword accepted malformed hash %q", encoded)
		}
	}
}

// TestEncryptSecretRoundTrip proves the AES-256-GCM TOTP-seed encryption
// round-trips, produces distinct ciphertexts per call (fresh nonce), and
// authenticates: tampering or a wrong key fails, never yields garbage.
func TestEncryptSecretRoundTrip(t *testing.T) {
	key := bytes.Repeat([]byte{0x42}, EncKeyLen)
	const secret = "JBSWY3DPEHPK3PXP"

	enc, err := EncryptSecret(key, secret)
	if err != nil {
		t.Fatalf("EncryptSecret: %v", err)
	}
	if strings.Contains(enc, secret) {
		t.Error("ciphertext contains the plaintext seed")
	}

	dec, err := DecryptSecret(key, enc)
	if err != nil {
		t.Fatalf("DecryptSecret: %v", err)
	}
	if dec != secret {
		t.Errorf("round trip = %q, want %q", dec, secret)
	}

	enc2, err := EncryptSecret(key, secret)
	if err != nil {
		t.Fatalf("EncryptSecret (second): %v", err)
	}
	if enc == enc2 {
		t.Error("two encryptions are identical — nonce is not fresh")
	}

	// Wrong key must fail the GCM tag check.
	otherKey := bytes.Repeat([]byte{0x24}, EncKeyLen)
	if _, err := DecryptSecret(otherKey, enc); err == nil {
		t.Error("DecryptSecret succeeded with the wrong key")
	}

	// Bit-flip tampering must fail too.
	tampered := []byte(enc)
	tampered[len(tampered)-5] ^= 1
	if _, err := DecryptSecret(key, string(tampered)); err == nil {
		t.Error("DecryptSecret succeeded on tampered ciphertext")
	}
}

// TestEncryptSecretKeyValidation proves the fail-closed key contract: nil/empty
// key → ErrNoEncKey, wrong length → error. Never a silent no-crypto path.
func TestEncryptSecretKeyValidation(t *testing.T) {
	if _, err := EncryptSecret(nil, "seed"); err != ErrNoEncKey {
		t.Errorf("nil key: err = %v, want ErrNoEncKey", err)
	}
	if _, err := DecryptSecret(nil, "whatever"); err != ErrNoEncKey {
		t.Errorf("nil key decrypt: err = %v, want ErrNoEncKey", err)
	}
	if _, err := EncryptSecret(bytes.Repeat([]byte{1}, 16), "seed"); err == nil {
		t.Error("16-byte key accepted — must require exactly 32")
	}
}

// TestNewSessionToken proves tokens are unique, the stored form is the SHA-256
// hash (never the token), and HashSessionToken is deterministic.
func TestNewSessionToken(t *testing.T) {
	token1, hash1, err := NewSessionToken()
	if err != nil {
		t.Fatalf("NewSessionToken: %v", err)
	}
	token2, hash2, err := NewSessionToken()
	if err != nil {
		t.Fatalf("NewSessionToken (second): %v", err)
	}
	if token1 == token2 || hash1 == hash2 {
		t.Error("two session tokens are identical")
	}
	if token1 == hash1 {
		t.Error("stored hash equals the raw token")
	}
	if HashSessionToken(token1) != hash1 {
		t.Error("HashSessionToken(token) != returned hash")
	}
	if len(token1) < 40 { // 32 bytes base64url = 43 chars
		t.Errorf("token %q too short for 256 bits", token1)
	}
}

// TestLimiter proves the (IP,email)-keyed token bucket: 5 immediate requests
// pass, the 6th is rejected, refill restores budget over time, and keys are
// independent.
func TestLimiter(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	l := NewLimiter(5, time.Minute)
	l.SetNowFunc(func() time.Time { return now })

	for i := 0; i < 5; i++ {
		if !l.Allow("ip|alice@example.com") {
			t.Fatalf("request %d rejected within burst", i+1)
		}
	}
	if l.Allow("ip|alice@example.com") {
		t.Error("6th request allowed — burst not enforced")
	}

	// A different key is unaffected.
	if !l.Allow("ip|bob@example.com") {
		t.Error("independent key rejected")
	}

	// 12s refills one token (5/min).
	now = now.Add(12 * time.Second)
	if !l.Allow("ip|alice@example.com") {
		t.Error("request rejected after refill window")
	}
	if l.Allow("ip|alice@example.com") {
		t.Error("second request allowed after only one token refilled")
	}

	// A full minute restores the whole burst.
	now = now.Add(time.Minute)
	for i := 0; i < 5; i++ {
		if !l.Allow("ip|alice@example.com") {
			t.Fatalf("request %d rejected after full refill", i+1)
		}
	}
}
