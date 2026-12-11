package solanaprogram

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// eventInstructionTag is Anchor's EVENT_IX_TAG in little-endian: the first
// bytes of every emit_cpi! self-invocation.
var eventInstructionTag = [8]byte{0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d}

// Event is one decoded program event. Account is the event's actor: the
// creator, joining wallet, sponsor, buyer, referrer, or paid account.
type Event struct {
	Name           string
	Signature      solanatx.Signature
	Slot           uint64
	Ordinal        int
	League         PublicKey
	Account        PublicKey
	Referrer       PublicKey
	UUID           [16]byte
	Amount         uint64
	Refundable     uint64
	ReferralAmount uint64
	ProtocolFee    uint64
	EntryFee       uint64
	TreasurySeed   uint64
	EligibleAt     uint64
	Total          uint64
	Index          uint64
	Refund         bool
	Root           [32]byte
	ListHash       [32]byte
}

type eventLayout struct {
	name   string
	config bool
	decode func(*reader, *Event)
}

var eventLayouts = func() map[[8]byte]eventLayout {
	layouts := []eventLayout{
		{"ProBought", true, func(r *reader, e *Event) { e.Account, e.Amount = r.key(), r.u64() }},
		{"ReferralClaimed", true, func(r *reader, e *Event) { e.Account, e.Amount = r.key(), r.u64() }},
		{"LeagueCreated", true, func(r *reader, e *Event) {
			e.League, e.UUID, e.Account = r.key(), [16]byte(r.take(16)), r.key()
			e.EntryFee, e.TreasurySeed, e.EligibleAt = r.u64(), r.u64(), r.u64()
		}},
		{"LeagueJoined", true, func(r *reader, e *Event) {
			e.League, e.Account, e.Amount, e.Refundable = r.key(), r.key(), r.u64(), r.u64()
			e.ProtocolFee, e.Referrer, e.ReferralAmount = r.u64(), r.key(), r.u64()
		}},
		{"LeagueSponsored", true, func(r *reader, e *Event) { e.League, e.Account, e.Amount = r.key(), r.key(), r.u64() }},
		{"LeagueCancelled", true, func(r *reader, e *Event) { e.League, e.Amount = r.key(), r.u64() }},
		{"SettlementPublished", false, func(r *reader, e *Event) {
			e.League, e.Refund, e.Root, e.Total = r.key(), r.flag(), r.hash(), r.u64()
			r.u64()
			e.ListHash = r.hash()
		}},
		{"SettlementClaimed", false, func(r *reader, e *Event) {
			e.League, e.Index, e.Account, e.Amount = r.key(), r.u64(), r.key(), r.u64()
		}},
	}
	byTag := make(map[[8]byte]eventLayout, len(layouts))
	for _, layout := range layouts {
		byTag[discriminator("event", layout.name)] = layout
	}
	return byTag
}()

// decodeEvent reads one emit_cpi! payload. ok is false for an event the server
// does not use, or one of another Config of the same program.
func (d Deployment) decodeEvent(data []byte) (Event, bool, error) {
	if len(data) < 16 || [8]byte(data[:8]) != eventInstructionTag {
		return Event{}, false, nil
	}
	layout, known := eventLayouts[[8]byte(data[8:16])]
	if !known {
		return Event{}, false, nil
	}
	r := reader{data: data[16:]}
	if layout.config && r.key() != d.Config {
		return Event{}, false, r.err
	}
	event := Event{Name: layout.name}
	layout.decode(&r, &event)
	if r.err == nil && len(r.data) != 0 {
		r.err = fmt.Errorf("%s event has trailing bytes", layout.name)
	}
	return event, r.err == nil, r.err
}

type SignatureInfo struct {
	Signature solanatx.Signature
	Slot      uint64
	Failed    bool
}

// Signatures returns the finalized signatures that name address, newest first,
// strictly before before when it is set. minContextSlot binds the request to a
// node at least as current as the finalized slot used for the reader watermark.
func Signatures(ctx context.Context, rpc *solanatx.RPC, address PublicKey, before *solanatx.Signature, limit int, minContextSlot uint64) ([]SignatureInfo, error) {
	options := map[string]any{"commitment": "finalized", "limit": limit}
	if before != nil {
		options["before"] = before.String()
	}
	if minContextSlot > 0 {
		options["minContextSlot"] = minContextSlot
	}
	var values []struct {
		Signature string          `json:"signature"`
		Slot      uint64          `json:"slot"`
		Err       json.RawMessage `json:"err"`
	}
	if err := rpc.Call(ctx, "getSignaturesForAddress", []any{address.String(), options}, &values); err != nil {
		return nil, err
	}
	result := make([]SignatureInfo, len(values))
	for i, value := range values {
		signature, err := solanatx.ParseSignature(value.Signature)
		if err != nil {
			return nil, err
		}
		result[i] = SignatureInfo{Signature: signature, Slot: value.Slot, Failed: !isNull(value.Err)}
	}
	return result, nil
}

// Events reads a finalized transaction and returns its events in execution
// order. Only a self-invocation of the program whose first account is the event
// authority carries an event: the program alone can sign for that address.
func (d Deployment) Events(ctx context.Context, rpc *solanatx.RPC, signature solanatx.Signature) ([]Event, error) {
	var value *struct {
		Slot uint64 `json:"slot"`
		Meta struct {
			Err               json.RawMessage `json:"err"`
			InnerInstructions []struct {
				Instructions []struct {
					ProgramID string   `json:"programId"`
					Accounts  []string `json:"accounts"`
					Data      string   `json:"data"`
				} `json:"instructions"`
			} `json:"innerInstructions"`
		} `json:"meta"`
	}
	// Version 1 transactions are live on mainnet and devnet. A lower maximum
	// makes the provider answer null, and the pass would stop on that
	// transaction. Their meta carries the same inner instructions.
	options := map[string]any{"commitment": "finalized", "encoding": "jsonParsed", "maxSupportedTransactionVersion": 1}
	if err := rpc.Call(ctx, "getTransaction", []any{signature.String(), options}, &value); err != nil {
		return nil, err
	}
	if value == nil {
		return nil, fmt.Errorf("finalized transaction %s is unavailable", signature)
	}
	if !isNull(value.Meta.Err) {
		return nil, nil
	}
	program, authority := d.Program.String(), d.EventAuthority().String()
	var events []Event
	// The ordinal counts every inner instruction, so each event keeps one
	// identity in the transaction whichever deployment reads it.
	position := -1
	for _, group := range value.Meta.InnerInstructions {
		for _, instruction := range group.Instructions {
			position++
			if instruction.ProgramID != program || len(instruction.Accounts) == 0 || instruction.Accounts[0] != authority {
				continue
			}
			raw, err := solanatx.DecodeBase58(instruction.Data)
			if err != nil {
				return nil, fmt.Errorf("event data of %s: %w", signature, err)
			}
			event, ok, err := d.decodeEvent(raw)
			if err != nil {
				return nil, fmt.Errorf("event of %s: %w", signature, err)
			}
			if ok {
				event.Signature, event.Slot, event.Ordinal = signature, value.Slot, position
				events = append(events, event)
			}
		}
	}
	return events, nil
}

func isNull(value json.RawMessage) bool { return len(value) == 0 || string(value) == "null" }
