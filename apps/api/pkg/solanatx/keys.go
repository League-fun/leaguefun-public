// Package solanatx builds, signs, parses, and sends Solana transactions through
// the standard JSON-RPC methods only. It holds no program knowledge: the league
// program's instructions live in pkg/solanaprogram.
package solanatx

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strings"
)

type PublicKey [32]byte
type Signature [64]byte
type Hash [32]byte

func (k PublicKey) String() string { return EncodeBase58(k[:]) }
func (s Signature) String() string { return EncodeBase58(s[:]) }
func (h Hash) String() string      { return EncodeBase58(h[:]) }

// ParsePublicKey accepts canonical base58 of exactly 32 bytes. The all-zero key
// is valid: it is the System Program.
func ParsePublicKey(value string) (PublicKey, error) {
	decoded, err := DecodeBase58(value)
	if err != nil || len(decoded) != 32 || EncodeBase58(decoded) != value {
		return PublicKey{}, fmt.Errorf("public key is not canonical 32-byte base58")
	}
	return PublicKey(decoded), nil
}

func MustPublicKey(value string) PublicKey {
	key, err := ParsePublicKey(value)
	if err != nil {
		panic(err)
	}
	return key
}

func ParseSignature(value string) (Signature, error) {
	decoded, err := DecodeBase58(value)
	if err != nil || len(decoded) != 64 {
		return Signature{}, fmt.Errorf("signature is not 64-byte base58")
	}
	return Signature(decoded), nil
}

func ParseHash(value string) (Hash, error) {
	decoded, err := DecodeBase58(value)
	if err != nil || len(decoded) != 32 {
		return Hash{}, fmt.Errorf("hash is not 32-byte base58")
	}
	return Hash(decoded), nil
}

var (
	SystemProgram             = PublicKey{}
	TokenProgram              = MustPublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
	AssociatedTokenProgram    = MustPublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
	ComputeBudgetProgram      = MustPublicKey("ComputeBudget111111111111111111111111111111")
	Ed25519Program            = MustPublicKey("Ed25519SigVerify111111111111111111111111111")
	InstructionsSysvar        = MustPublicKey("Sysvar1nstructions1111111111111111111111111")
	AddressLookupTableProgram = MustPublicKey("AddressLookupTab1e1111111111111111111111111")
)

var ErrPrivateKey = errors.New("Solana private key is malformed")

// ParsePrivateKey reads a keypair in either Solana CLI form: the JSON array of 64
// bytes, or base58 of the same 64 bytes. The second half must be the public key
// the first half derives, so a truncated or mixed keypair is refused.
func ParsePrivateKey(value string) (ed25519.PrivateKey, error) {
	value = strings.TrimSpace(value)
	var raw []byte
	if strings.HasPrefix(value, "[") {
		var numbers []int
		if err := json.Unmarshal([]byte(value), &numbers); err != nil {
			return nil, ErrPrivateKey
		}
		raw = make([]byte, len(numbers))
		for i, number := range numbers {
			if number < 0 || number > 255 {
				return nil, ErrPrivateKey
			}
			raw[i] = byte(number)
		}
	} else {
		decoded, err := DecodeBase58(value)
		if err != nil {
			return nil, ErrPrivateKey
		}
		raw = decoded
	}
	if len(raw) != ed25519.PrivateKeySize {
		return nil, ErrPrivateKey
	}
	key := ed25519.NewKeyFromSeed(raw[:ed25519.SeedSize])
	if string(key[ed25519.SeedSize:]) != string(raw[ed25519.SeedSize:]) {
		return nil, ErrPrivateKey
	}
	return key, nil
}

// PublicKeyOf is the Solana address of an Ed25519 private key.
func PublicKeyOf(key ed25519.PrivateKey) PublicKey {
	return PublicKey(key.Public().(ed25519.PublicKey))
}

const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

func DecodeBase58(value string) ([]byte, error) {
	if value == "" {
		return nil, fmt.Errorf("base58 value is empty")
	}
	number := new(big.Int)
	base := big.NewInt(58)
	for _, character := range value {
		position := strings.IndexRune(base58Alphabet, character)
		if position < 0 {
			return nil, fmt.Errorf("invalid base58 character")
		}
		number.Mul(number, base)
		number.Add(number, big.NewInt(int64(position)))
	}
	zeroes := 0
	for zeroes < len(value) && value[zeroes] == '1' {
		zeroes++
	}
	return append(make([]byte, zeroes), number.Bytes()...), nil
}

func EncodeBase58(value []byte) string {
	zeroes := 0
	for zeroes < len(value) && value[zeroes] == 0 {
		zeroes++
	}
	number := new(big.Int).SetBytes(value)
	base := big.NewInt(58)
	remainder := new(big.Int)
	encoded := make([]byte, 0, len(value)*2)
	for number.Sign() > 0 {
		number.QuoRem(number, base, remainder)
		encoded = append(encoded, base58Alphabet[remainder.Int64()])
	}
	for range zeroes {
		encoded = append(encoded, base58Alphabet[0])
	}
	for left, right := 0, len(encoded)-1; left < right; left, right = left+1, right-1 {
		encoded[left], encoded[right] = encoded[right], encoded[left]
	}
	return string(encoded)
}
