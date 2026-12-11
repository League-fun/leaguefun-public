package adminauth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
)

// EncKeyLen is the required length of the admin_totp_enc_key secret: 32 bytes
// (AES-256). The secrets loader decodes the base64 value and enforces this at
// boot — see pkg/config.LoadAPI.
const EncKeyLen = 32

// ErrNoEncKey is returned when encryption is attempted without a configured
// key. Callers surface it as 503 (the /admin/auth surface is disabled until
// admin_totp_enc_key is provisioned — fail-closed, never fall back to
// plaintext storage).
var ErrNoEncKey = errors.New("adminauth: admin_totp_enc_key not configured")

// EncryptSecret AES-256-GCM-encrypts a TOTP seed under key and returns
// base64(nonce || ciphertext). A fresh random nonce is generated per call.
func EncryptSecret(key []byte, plaintext string) (string, error) {
	aead, err := newAEAD(key)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("adminauth: nonce generation: %w", err)
	}
	sealed := aead.Seal(nonce, nonce, []byte(plaintext), nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

// DecryptSecret reverses EncryptSecret. Any tampering (or a wrong key) fails
// the GCM tag check and returns an error — never garbage plaintext.
func DecryptSecret(key []byte, encoded string) (string, error) {
	aead, err := newAEAD(key)
	if err != nil {
		return "", err
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return "", fmt.Errorf("adminauth: ciphertext decode: %w", err)
	}
	if len(raw) < aead.NonceSize() {
		return "", errors.New("adminauth: ciphertext shorter than nonce")
	}
	nonce, ciphertext := raw[:aead.NonceSize()], raw[aead.NonceSize():]
	plaintext, err := aead.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return "", fmt.Errorf("adminauth: decrypt: %w", err)
	}
	return string(plaintext), nil
}

func newAEAD(key []byte) (cipher.AEAD, error) {
	if len(key) == 0 {
		return nil, ErrNoEncKey
	}
	if len(key) != EncKeyLen {
		return nil, fmt.Errorf("adminauth: enc key must be %d bytes, got %d", EncKeyLen, len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
