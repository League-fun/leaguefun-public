package solanatx

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"math/big"
)

const (
	maxSeeds      = 16
	maxSeedLength = 32
	pdaMarker     = "ProgramDerivedAddress"
)

var ErrOnCurve = errors.New("derived address is on the Ed25519 curve")

// CreateProgramAddress is the runtime's derivation. A result on the curve is an
// error, because a key with a private half cannot be a program-signed address.
func CreateProgramAddress(seeds [][]byte, program PublicKey) (PublicKey, error) {
	if len(seeds) > maxSeeds {
		return PublicKey{}, fmt.Errorf("at most %d seeds", maxSeeds)
	}
	digest := sha256.New()
	for _, seed := range seeds {
		if len(seed) > maxSeedLength {
			return PublicKey{}, fmt.Errorf("seed exceeds %d bytes", maxSeedLength)
		}
		digest.Write(seed)
	}
	digest.Write(program[:])
	digest.Write([]byte(pdaMarker))
	var address PublicKey
	copy(address[:], digest.Sum(nil))
	if IsOnCurve(address) {
		return PublicKey{}, ErrOnCurve
	}
	return address, nil
}

// FindProgramAddress returns the address of the highest bump that is off the curve.
func FindProgramAddress(seeds [][]byte, program PublicKey) (PublicKey, uint8, error) {
	withBump := append(append([][]byte(nil), seeds...), nil)
	for bump := 255; bump >= 0; bump-- {
		withBump[len(seeds)] = []byte{byte(bump)}
		address, err := CreateProgramAddress(withBump, program)
		if err == nil {
			return address, uint8(bump), nil
		}
		if !errors.Is(err, ErrOnCurve) {
			return PublicKey{}, 0, err
		}
	}
	return PublicKey{}, 0, fmt.Errorf("no bump yields an off-curve address")
}

// AssociatedTokenAddress is the associated token account of wallet for mint.
func AssociatedTokenAddress(wallet, mint, tokenProgram PublicKey) (PublicKey, error) {
	address, _, err := FindProgramAddress([][]byte{wallet[:], tokenProgram[:], mint[:]}, AssociatedTokenProgram)
	return address, err
}

var (
	fieldPrime = new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 255), big.NewInt(19))
	edwardsD   = func() *big.Int {
		numerator := new(big.Int).Sub(fieldPrime, big.NewInt(121665))
		inverse := new(big.Int).ModInverse(big.NewInt(121666), fieldPrime)
		return numerator.Mul(numerator, inverse).Mod(numerator, fieldPrime)
	}()
	legendreExponent = new(big.Int).Rsh(new(big.Int).Sub(fieldPrime, big.NewInt(1)), 1)
)

// IsOnCurve reports whether the 32 bytes decompress to an Edwards point, with the
// runtime's rule: the sign bit is ignored, y is reduced modulo p, and x exists
// when (y^2 - 1) / (d*y^2 + 1) is a square. d*y^2 + 1 is never zero, because
// -1/d is not a square.
func IsOnCurve(key [32]byte) bool {
	little := key
	little[31] &= 0x7f
	for left, right := 0, 31; left < right; left, right = left+1, right-1 {
		little[left], little[right] = little[right], little[left]
	}
	y := new(big.Int).SetBytes(little[:])
	y.Mod(y, fieldPrime)
	ySquared := new(big.Int).Mul(y, y)
	ySquared.Mod(ySquared, fieldPrime)
	u := new(big.Int).Sub(ySquared, big.NewInt(1))
	u.Mod(u, fieldPrime)
	if u.Sign() == 0 {
		return true
	}
	v := new(big.Int).Mul(edwardsD, ySquared)
	v.Add(v, big.NewInt(1)).Mod(v, fieldPrime)
	ratio := new(big.Int).ModInverse(v, fieldPrime)
	ratio.Mul(ratio, u).Mod(ratio, fieldPrime)
	return new(big.Int).Exp(ratio, legendreExponent, fieldPrime).Cmp(big.NewInt(1)) == 0
}
