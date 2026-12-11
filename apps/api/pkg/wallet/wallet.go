// Package wallet centralizes Ethereum wallet-address canonicalization so the
// backend stores addresses in one form and presents them in another,
// consistently, instead of each call site deciding ad hoc.
//
// The same wallet reaches us in several casings — EIP-55 mixed-case checksummed
// from on-chain event logs (common.Address.Hex()), and whatever a client put in
// a request body. Ethereum addresses are case-insensitive, so these are all the
// same account. Two canonical forms resolve the ambiguity:
//
//   - Normalize → lowercase, for STORAGE and comparison. One stored form means
//     equality and indexes work without a LOWER() wrapper on every query (the
//     existing LOWER() guards stay as defense-in-depth).
//   - Checksum → EIP-55 mixed-case, for PRESENTATION in API responses, the
//     conventional way wallets are surfaced to clients.
package wallet

import (
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// Normalize returns the canonical storage form of a wallet address: surrounding
// whitespace trimmed, and anything that is not a Solana base58 address
// lowercased. It is idempotent and does not validate the input. Base58 keeps its
// case because it is case-sensitive; a hex address, with or without 0x, is
// lowercased.
func Normalize(addr string) string {
	trimmed := strings.TrimSpace(addr)
	if !common.IsHexAddress(trimmed) && isBase58(trimmed) {
		return trimmed
	}
	return strings.ToLower(trimmed)
}

// isBase58 reports whether value has the length and alphabet of a Solana
// public key in base58.
func isBase58(value string) bool {
	if len(value) < 32 || len(value) > 44 {
		return false
	}
	for _, r := range value {
		if !strings.ContainsRune("123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz", r) {
			return false
		}
	}
	return true
}

// Checksum returns the EIP-55 mixed-case checksummed presentation form of a
// stored address. It is the canonical way to surface an address in API
// responses, and is stable regardless of the casing the value was stored in.
// Anything that is not a hex address, such as a Solana address, is returned
// unchanged.
func Checksum(addr string) string {
	if !common.IsHexAddress(addr) {
		return addr
	}
	return common.HexToAddress(addr).Hex()
}
