package solanatx

import (
	"encoding/binary"
	"fmt"
)

const (
	systemTransfer             = 2
	computeUnitLimit           = 2
	computeUnitPrice           = 3
	ataCreate                  = 0
	ataCreateIdempotent        = 1
	tokenTransferChecked       = 12
	ed25519HeaderSize          = 16
	ed25519SelfInstruction     = 0xffff
	ed25519PublicKeyOffset     = ed25519HeaderSize
	ed25519SignatureOffset     = ed25519PublicKeyOffset + 32
	ed25519MessageOffset       = ed25519SignatureOffset + 64
	lookupTableAddressesOffset = 56
)

// DefaultComputeUnitLimit is the runtime's limit for one non-budget instruction
// when a transaction sets none.
const DefaultComputeUnitLimit = 200_000

// MaxComputeUnitLimit is the runtime's ceiling for one transaction.
const MaxComputeUnitLimit = 1_400_000

// LamportsPerSignature is the base fee of one required signature.
const LamportsPerSignature = 5_000

func Transfer(from, to PublicKey, lamports uint64) Instruction {
	data := binary.LittleEndian.AppendUint32(nil, systemTransfer)
	data = binary.LittleEndian.AppendUint64(data, lamports)
	return Instruction{Program: SystemProgram, Accounts: []AccountMeta{{from, true, true}, {to, false, true}}, Data: data}
}

// ParseTransfer reads a System Program transfer: its source and destination are
// the instruction's first two accounts.
func ParseTransfer(data []byte) (uint64, bool) {
	if len(data) != 12 || binary.LittleEndian.Uint32(data) != systemTransfer {
		return 0, false
	}
	return binary.LittleEndian.Uint64(data[4:]), true
}

func SetComputeUnitLimit(units uint32) Instruction {
	return Instruction{Program: ComputeBudgetProgram, Data: binary.LittleEndian.AppendUint32([]byte{computeUnitLimit}, units)}
}

func SetComputeUnitPrice(microLamports uint64) Instruction {
	return Instruction{Program: ComputeBudgetProgram, Data: binary.LittleEndian.AppendUint64([]byte{computeUnitPrice}, microLamports)}
}

// ComputeBudget is a parsed Compute Budget instruction.
type ComputeBudget struct {
	Limit    *uint32
	Price    *uint64
	Unsigned bool
}

// ParseComputeBudget reads the unit-limit and unit-price instructions. Any other
// Compute Budget instruction is reported as unsupported.
func ParseComputeBudget(data []byte) (ComputeBudget, error) {
	switch {
	case len(data) == 5 && data[0] == computeUnitLimit:
		value := binary.LittleEndian.Uint32(data[1:])
		return ComputeBudget{Limit: &value}, nil
	case len(data) == 9 && data[0] == computeUnitPrice:
		value := binary.LittleEndian.Uint64(data[1:])
		return ComputeBudget{Price: &value}, nil
	default:
		return ComputeBudget{}, fmt.Errorf("unsupported Compute Budget instruction")
	}
}

// CreateAssociatedTokenAccount builds the idempotent create, payer first.
func CreateAssociatedTokenAccount(payer, wallet, mint, tokenProgram PublicKey) (Instruction, error) {
	account, err := AssociatedTokenAddress(wallet, mint, tokenProgram)
	if err != nil {
		return Instruction{}, err
	}
	return Instruction{Program: AssociatedTokenProgram, Data: []byte{ataCreateIdempotent}, Accounts: []AccountMeta{
		{payer, true, true}, {account, false, true}, {wallet, false, false}, {mint, false, false},
		{SystemProgram, false, false}, {tokenProgram, false, false},
	}}, nil
}

// TransferChecked moves amount of mint from source to destination, signed by
// owner. The token program checks the mint and its decimals against both
// accounts, so a transfer built for the wrong mint fails.
func TransferChecked(source, mint, destination, owner PublicKey, amount uint64, decimals uint8, tokenProgram PublicKey) Instruction {
	data := make([]byte, 10)
	data[0] = tokenTransferChecked
	binary.LittleEndian.PutUint64(data[1:], amount)
	data[9] = decimals
	return Instruction{Program: tokenProgram, Data: data, Accounts: []AccountMeta{
		{source, false, true}, {mint, false, false}, {destination, false, true}, {owner, true, false},
	}}
}

// IsCreateAssociatedTokenAccount accepts the create and the idempotent create.
func IsCreateAssociatedTokenAccount(data []byte) bool {
	return len(data) == 0 || (len(data) == 1 && (data[0] == ataCreate || data[0] == ataCreateIdempotent))
}

// Ed25519Verification is the native verification instruction for one signature,
// in the layout of @solana/web3.js: header, public key, signature, message, with
// every instruction index set to the instruction itself.
func Ed25519Verification(public PublicKey, signature Signature, message []byte) (Instruction, error) {
	if ed25519MessageOffset+len(message) > 0xffff {
		return Instruction{}, fmt.Errorf("Ed25519 message is too long")
	}
	data := make([]byte, ed25519HeaderSize, ed25519MessageOffset+len(message))
	data[0], data[1] = 1, 0
	for i, value := range []uint16{
		ed25519SignatureOffset, ed25519SelfInstruction, ed25519PublicKeyOffset, ed25519SelfInstruction,
		ed25519MessageOffset, uint16(len(message)), ed25519SelfInstruction,
	} {
		binary.LittleEndian.PutUint16(data[2+2*i:], value)
	}
	data = append(data, public[:]...)
	data = append(data, signature[:]...)
	data = append(data, message...)
	return Instruction{Program: Ed25519Program, Data: data}, nil
}

// ParseLookupTable reads the addresses of an address lookup table account.
func ParseLookupTable(data []byte) ([]PublicKey, error) {
	if len(data) < lookupTableAddressesOffset || (len(data)-lookupTableAddressesOffset)%32 != 0 ||
		binary.LittleEndian.Uint32(data) != 1 {
		return nil, fmt.Errorf("address lookup table account is malformed")
	}
	addresses := make([]PublicKey, (len(data)-lookupTableAddressesOffset)/32)
	for i := range addresses {
		copy(addresses[i][:], data[lookupTableAddressesOffset+32*i:])
	}
	return addresses, nil
}

// TokenAccountReceives reports whether account is an initialized, unfrozen
// token account of mint that owner controls. A plain address holds any SOL a
// stranger sends it, and classic SPL Token lets an account change its owner,
// so the address alone proves neither.
func TokenAccountReceives(account *Account, tokenProgram, mint, owner PublicKey) bool {
	const stateOffset, initialized = 108, 1
	if account == nil || account.Owner != tokenProgram || len(account.Data) < 165 {
		return false
	}
	return PublicKey(account.Data[0:32]) == mint && PublicKey(account.Data[32:64]) == owner &&
		account.Data[stateOffset] == initialized
}

// TokenAccountAmount is the balance of a token account: the u64 after its mint
// and owner.
func TokenAccountAmount(data []byte) (uint64, error) {
	if len(data) < 72 {
		return 0, fmt.Errorf("token account is %d bytes, want at least 72", len(data))
	}
	return binary.LittleEndian.Uint64(data[64:72]), nil
}
