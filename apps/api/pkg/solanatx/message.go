package solanatx

import (
	"bytes"
	"crypto/ed25519"
	"errors"
	"fmt"
)

// PacketSize is the largest serialized transaction a validator accepts.
const PacketSize = 1232

const versionPrefix = 0x80

var ErrMalformed = errors.New("Solana transaction is malformed")

type AccountMeta struct {
	Key        PublicKey
	IsSigner   bool
	IsWritable bool
}

type Instruction struct {
	Program  PublicKey
	Accounts []AccountMeta
	Data     []byte
}

// LookupTable is an address lookup table account and its ordered addresses.
type LookupTable struct {
	Address   PublicKey
	Addresses []PublicKey
}

type Header struct {
	RequiredSignatures uint8
	ReadonlySigned     uint8
	ReadonlyUnsigned   uint8
}

type CompiledInstruction struct {
	ProgramIndex uint8
	Accounts     []uint8
	Data         []byte
}

type TableLookup struct {
	Table    PublicKey
	Writable []uint8
	Readonly []uint8
}

// Message is a legacy message when Versioned is false and a version 0 message
// otherwise.
type Message struct {
	Versioned       bool
	Header          Header
	StaticKeys      []PublicKey
	RecentBlockhash Hash
	Instructions    []CompiledInstruction
	Lookups         []TableLookup
}

type keyMeta struct {
	signer, writable, invoked bool
}

// compiledKeys orders accounts exactly as @solana/web3.js does: payer first, then
// first appearance across programs and account metas, partitioned into writable
// signers, readonly signers, writable non-signers, and readonly non-signers.
type compiledKeys struct {
	order []PublicKey
	metas map[PublicKey]*keyMeta
}

func compileKeys(payer PublicKey, instructions []Instruction) *compiledKeys {
	keys := &compiledKeys{metas: make(map[PublicKey]*keyMeta)}
	meta := func(key PublicKey) *keyMeta {
		value, ok := keys.metas[key]
		if !ok {
			value = &keyMeta{}
			keys.metas[key] = value
			keys.order = append(keys.order, key)
		}
		return value
	}
	payerMeta := meta(payer)
	payerMeta.signer, payerMeta.writable = true, true
	for _, instruction := range instructions {
		meta(instruction.Program).invoked = true
		for _, account := range instruction.Accounts {
			value := meta(account.Key)
			value.signer = value.signer || account.IsSigner
			value.writable = value.writable || account.IsWritable
		}
	}
	return keys
}

func (k *compiledKeys) drain(table []PublicKey, writable bool) ([]uint8, []PublicKey, error) {
	var indexes []uint8
	var drained []PublicKey
	remaining := k.order[:0:0]
	for _, key := range k.order {
		meta := k.metas[key]
		position := -1
		if !meta.signer && !meta.invoked && meta.writable == writable {
			for i, entry := range table {
				if entry == key {
					position = i
					break
				}
			}
		}
		if position < 0 {
			remaining = append(remaining, key)
			continue
		}
		if position > 255 {
			return nil, nil, fmt.Errorf("lookup table index %d exceeds 255", position)
		}
		indexes = append(indexes, uint8(position))
		drained = append(drained, key)
		delete(k.metas, key)
	}
	k.order = remaining
	return indexes, drained, nil
}

func (k *compiledKeys) components() (Header, []PublicKey, error) {
	var groups [4][]PublicKey
	for _, key := range k.order {
		meta := k.metas[key]
		switch {
		case meta.signer && meta.writable:
			groups[0] = append(groups[0], key)
		case meta.signer:
			groups[1] = append(groups[1], key)
		case meta.writable:
			groups[2] = append(groups[2], key)
		default:
			groups[3] = append(groups[3], key)
		}
	}
	signers := len(groups[0]) + len(groups[1])
	if len(k.order) > 256 || signers > 255 || len(groups[3]) > 255 {
		return Header{}, nil, fmt.Errorf("message has too many accounts")
	}
	keys := append(append(append(append([]PublicKey(nil), groups[0]...), groups[1]...), groups[2]...), groups[3]...)
	return Header{RequiredSignatures: uint8(signers), ReadonlySigned: uint8(len(groups[1])), ReadonlyUnsigned: uint8(len(groups[3]))}, keys, nil
}

// CompileLegacy builds a legacy message.
func CompileLegacy(payer PublicKey, instructions []Instruction, blockhash Hash) (Message, error) {
	return compile(false, payer, instructions, blockhash, nil)
}

// CompileV0 builds a version 0 message. Non-signer accounts that a table holds
// and that no instruction invokes are loaded from the tables.
func CompileV0(payer PublicKey, instructions []Instruction, blockhash Hash, tables []LookupTable) (Message, error) {
	return compile(true, payer, instructions, blockhash, tables)
}

func compile(versioned bool, payer PublicKey, instructions []Instruction, blockhash Hash, tables []LookupTable) (Message, error) {
	keys := compileKeys(payer, instructions)
	var lookups []TableLookup
	var loadedWritable, loadedReadonly []PublicKey
	for _, table := range tables {
		writable, writableKeys, err := keys.drain(table.Addresses, true)
		if err != nil {
			return Message{}, err
		}
		readonly, readonlyKeys, err := keys.drain(table.Addresses, false)
		if err != nil {
			return Message{}, err
		}
		if len(writable) == 0 && len(readonly) == 0 {
			continue
		}
		lookups = append(lookups, TableLookup{Table: table.Address, Writable: writable, Readonly: readonly})
		loadedWritable = append(loadedWritable, writableKeys...)
		loadedReadonly = append(loadedReadonly, readonlyKeys...)
	}
	header, static, err := keys.components()
	if err != nil {
		return Message{}, err
	}
	all := append(append(append([]PublicKey(nil), static...), loadedWritable...), loadedReadonly...)
	if len(all) > 256 {
		return Message{}, fmt.Errorf("message has too many accounts")
	}
	index := make(map[PublicKey]uint8, len(all))
	for i, key := range all {
		index[key] = uint8(i)
	}
	compiled := make([]CompiledInstruction, len(instructions))
	for i, instruction := range instructions {
		accounts := make([]uint8, len(instruction.Accounts))
		for j, account := range instruction.Accounts {
			accounts[j] = index[account.Key]
		}
		compiled[i] = CompiledInstruction{ProgramIndex: index[instruction.Program], Accounts: accounts, Data: append([]byte(nil), instruction.Data...)}
	}
	return Message{Versioned: versioned, Header: header, StaticKeys: static, RecentBlockhash: blockhash, Instructions: compiled, Lookups: lookups}, nil
}

func appendCompact(out []byte, value int) []byte {
	for {
		part := byte(value & 0x7f)
		value >>= 7
		if value == 0 {
			return append(out, part)
		}
		out = append(out, part|0x80)
	}
}

func (m Message) Serialize() ([]byte, error) {
	if len(m.StaticKeys) > 256 || len(m.Instructions) > 0xffff {
		return nil, fmt.Errorf("%w: message is too large", ErrMalformed)
	}
	var out []byte
	if m.Versioned {
		out = append(out, versionPrefix)
	}
	out = append(out, m.Header.RequiredSignatures, m.Header.ReadonlySigned, m.Header.ReadonlyUnsigned)
	out = appendCompact(out, len(m.StaticKeys))
	for _, key := range m.StaticKeys {
		out = append(out, key[:]...)
	}
	out = append(out, m.RecentBlockhash[:]...)
	out = appendCompact(out, len(m.Instructions))
	for _, instruction := range m.Instructions {
		out = append(out, instruction.ProgramIndex)
		out = appendCompact(out, len(instruction.Accounts))
		out = append(out, instruction.Accounts...)
		out = appendCompact(out, len(instruction.Data))
		out = append(out, instruction.Data...)
	}
	if m.Versioned {
		out = appendCompact(out, len(m.Lookups))
		for _, lookup := range m.Lookups {
			out = append(out, lookup.Table[:]...)
			out = appendCompact(out, len(lookup.Writable))
			out = append(out, lookup.Writable...)
			out = appendCompact(out, len(lookup.Readonly))
			out = append(out, lookup.Readonly...)
		}
	} else if len(m.Lookups) > 0 {
		return nil, fmt.Errorf("%w: a legacy message has no lookups", ErrMalformed)
	}
	return out, nil
}

// Signers are the accounts whose signatures the message requires, in order.
func (m Message) Signers() []PublicKey {
	count := min(int(m.Header.RequiredSignatures), len(m.StaticKeys))
	return append([]PublicKey(nil), m.StaticKeys[:count]...)
}

// IsWritableStatic reports the writability of static key index i.
func (m Message) IsWritableStatic(i int) bool {
	signers := int(m.Header.RequiredSignatures)
	if i < signers {
		return i < signers-int(m.Header.ReadonlySigned)
	}
	return i < len(m.StaticKeys)-int(m.Header.ReadonlyUnsigned)
}

// ResolvedAccount is one account of the message's full key list.
type ResolvedAccount struct {
	Key        PublicKey
	IsSigner   bool
	IsWritable bool
	FromTable  bool
}

// Accounts is the full key list: static keys, then every table's writable
// addresses, then every table's readonly addresses. tables must hold each
// table the message names.
func (m Message) Accounts(tables map[PublicKey][]PublicKey) ([]ResolvedAccount, error) {
	result := make([]ResolvedAccount, 0, len(m.StaticKeys))
	for i, key := range m.StaticKeys {
		result = append(result, ResolvedAccount{Key: key, IsSigner: i < int(m.Header.RequiredSignatures), IsWritable: m.IsWritableStatic(i)})
	}
	for _, writable := range []bool{true, false} {
		for _, lookup := range m.Lookups {
			addresses, ok := tables[lookup.Table]
			if !ok {
				return nil, fmt.Errorf("%w: lookup table %s is not resolved", ErrMalformed, lookup.Table)
			}
			indexes := lookup.Readonly
			if writable {
				indexes = lookup.Writable
			}
			for _, index := range indexes {
				if int(index) >= len(addresses) {
					return nil, fmt.Errorf("%w: lookup index %d is outside table %s", ErrMalformed, index, lookup.Table)
				}
				result = append(result, ResolvedAccount{Key: addresses[index], IsWritable: writable, FromTable: true})
			}
		}
	}
	if len(result) > 256 {
		return nil, fmt.Errorf("%w: too many accounts", ErrMalformed)
	}
	return result, nil
}

type reader struct {
	data   []byte
	offset int
}

func (r *reader) take(size int) ([]byte, error) {
	if size < 0 || r.offset > len(r.data)-size {
		return nil, ErrMalformed
	}
	value := r.data[r.offset : r.offset+size]
	r.offset += size
	return value, nil
}

func (r *reader) byte() (byte, error) {
	value, err := r.take(1)
	if err != nil {
		return 0, err
	}
	return value[0], nil
}

// compact reads a compact-u16 in its shortest encoding, as the runtime requires.
func (r *reader) compact() (int, error) {
	value := 0
	for i := 0; i < 3; i++ {
		part, err := r.byte()
		if err != nil {
			return 0, err
		}
		value |= int(part&0x7f) << (7 * i)
		if part&0x80 == 0 {
			if (i > 0 && part == 0) || value > 0xffff {
				return 0, ErrMalformed
			}
			return value, nil
		}
	}
	return 0, ErrMalformed
}

func (r *reader) bytes(size int) ([]byte, error) {
	value, err := r.take(size)
	return append([]byte(nil), value...), err
}

func ParseMessage(data []byte) (Message, error) {
	r := &reader{data: data}
	var m Message
	first, err := r.byte()
	if err != nil {
		return Message{}, err
	}
	if first&versionPrefix != 0 {
		if first != versionPrefix {
			return Message{}, fmt.Errorf("%w: unsupported message version %d", ErrMalformed, first&0x7f)
		}
		m.Versioned = true
		if first, err = r.byte(); err != nil {
			return Message{}, err
		}
	}
	m.Header.RequiredSignatures = first
	if m.Header.ReadonlySigned, err = r.byte(); err != nil {
		return Message{}, err
	}
	if m.Header.ReadonlyUnsigned, err = r.byte(); err != nil {
		return Message{}, err
	}
	count, err := r.compact()
	if err != nil {
		return Message{}, err
	}
	for range count {
		key, takeErr := r.take(32)
		if takeErr != nil {
			return Message{}, takeErr
		}
		m.StaticKeys = append(m.StaticKeys, PublicKey(key))
	}
	if int(m.Header.RequiredSignatures) > len(m.StaticKeys) || m.Header.ReadonlySigned > m.Header.RequiredSignatures ||
		int(m.Header.RequiredSignatures)+int(m.Header.ReadonlyUnsigned) > len(m.StaticKeys) || m.Header.RequiredSignatures == 0 {
		return Message{}, fmt.Errorf("%w: header does not fit the keys", ErrMalformed)
	}
	blockhash, err := r.take(32)
	if err != nil {
		return Message{}, err
	}
	m.RecentBlockhash = Hash(blockhash)
	if count, err = r.compact(); err != nil {
		return Message{}, err
	}
	for range count {
		var instruction CompiledInstruction
		if instruction.ProgramIndex, err = r.byte(); err != nil {
			return Message{}, err
		}
		size, sizeErr := r.compact()
		if sizeErr != nil {
			return Message{}, sizeErr
		}
		if instruction.Accounts, err = r.bytes(size); err != nil {
			return Message{}, err
		}
		if size, err = r.compact(); err != nil {
			return Message{}, err
		}
		if instruction.Data, err = r.bytes(size); err != nil {
			return Message{}, err
		}
		m.Instructions = append(m.Instructions, instruction)
	}
	if m.Versioned {
		if count, err = r.compact(); err != nil {
			return Message{}, err
		}
		for range count {
			var lookup TableLookup
			table, takeErr := r.take(32)
			if takeErr != nil {
				return Message{}, takeErr
			}
			lookup.Table = PublicKey(table)
			size, sizeErr := r.compact()
			if sizeErr != nil {
				return Message{}, sizeErr
			}
			if lookup.Writable, err = r.bytes(size); err != nil {
				return Message{}, err
			}
			if size, err = r.compact(); err != nil {
				return Message{}, err
			}
			if lookup.Readonly, err = r.bytes(size); err != nil {
				return Message{}, err
			}
			m.Lookups = append(m.Lookups, lookup)
		}
	}
	if r.offset != len(data) {
		return Message{}, fmt.Errorf("%w: trailing message bytes", ErrMalformed)
	}
	return m, nil
}

// Transaction is a message and one signature slot per required signer. A zero
// signature is an empty slot.
type Transaction struct {
	Signatures []Signature
	Message    Message
}

// NewTransaction prepares empty signature slots for message.
func NewTransaction(message Message) Transaction {
	return Transaction{Signatures: make([]Signature, message.Header.RequiredSignatures), Message: message}
}

// Sign fills the slot of each key's public address. A key the message does not
// require is an error.
func (t *Transaction) Sign(keys ...ed25519.PrivateKey) error {
	message, err := t.Message.Serialize()
	if err != nil {
		return err
	}
	signers := t.Message.Signers()
	for _, key := range keys {
		public := PublicKeyOf(key)
		slot := -1
		for i, signer := range signers {
			if signer == public {
				slot = i
				break
			}
		}
		if slot < 0 {
			return fmt.Errorf("%s is not a required signer", public)
		}
		t.Signatures[slot] = Signature(ed25519.Sign(key, message))
	}
	return nil
}

// Verify checks every filled signature slot and reports the empty ones.
func (t Transaction) Verify() (empty []int, err error) {
	message, err := t.Message.Serialize()
	if err != nil {
		return nil, err
	}
	signers := t.Message.Signers()
	if len(t.Signatures) != len(signers) {
		return nil, fmt.Errorf("%w: signature count differs from the header", ErrMalformed)
	}
	for i, signature := range t.Signatures {
		if signature == (Signature{}) {
			empty = append(empty, i)
			continue
		}
		if !ed25519.Verify(signers[i][:], message, signature[:]) {
			return nil, fmt.Errorf("%w: signature %d does not verify", ErrMalformed, i)
		}
	}
	return empty, nil
}

// ID is the transaction's first signature, which names it on chain.
func (t Transaction) ID() Signature {
	if len(t.Signatures) == 0 {
		return Signature{}
	}
	return t.Signatures[0]
}

func (t Transaction) Serialize() ([]byte, error) {
	message, err := t.Message.Serialize()
	if err != nil {
		return nil, err
	}
	if len(t.Signatures) != int(t.Message.Header.RequiredSignatures) {
		return nil, fmt.Errorf("%w: signature count differs from the header", ErrMalformed)
	}
	out := appendCompact(nil, len(t.Signatures))
	for _, signature := range t.Signatures {
		out = append(out, signature[:]...)
	}
	return append(out, message...), nil
}

func ParseTransaction(data []byte) (Transaction, error) {
	if len(data) > PacketSize {
		return Transaction{}, fmt.Errorf("%w: %d bytes exceed the %d-byte packet", ErrMalformed, len(data), PacketSize)
	}
	r := &reader{data: data}
	count, err := r.compact()
	if err != nil {
		return Transaction{}, err
	}
	signatures := make([]Signature, count)
	for i := range signatures {
		value, takeErr := r.take(64)
		if takeErr != nil {
			return Transaction{}, takeErr
		}
		signatures[i] = Signature(value)
	}
	message, err := ParseMessage(data[r.offset:])
	if err != nil {
		return Transaction{}, err
	}
	if count != int(message.Header.RequiredSignatures) {
		return Transaction{}, fmt.Errorf("%w: signature count differs from the header", ErrMalformed)
	}
	reserialized, err := message.Serialize()
	if err != nil || !bytes.Equal(reserialized, data[r.offset:]) {
		return Transaction{}, fmt.Errorf("%w: message is not canonical", ErrMalformed)
	}
	return Transaction{Signatures: signatures, Message: message}, nil
}
