package solanaprogram

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

func TestSignaturesRequiresTheObservedFinalizedSlot(t *testing.T) {
	var minContextSlot float64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call struct {
			Params []json.RawMessage `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil {
			t.Fatal(err)
		}
		var options map[string]any
		if len(call.Params) != 2 || json.Unmarshal(call.Params[1], &options) != nil {
			t.Fatalf("params = %s", call.Params)
		}
		minContextSlot, _ = options["minContextSlot"].(float64)
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": []any{}})
	}))
	defer server.Close()
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Signatures(context.Background(), rpc, PublicKey{1}, nil, 1000, 4242); err != nil {
		t.Fatal(err)
	}
	if minContextSlot != 4242 {
		t.Fatalf("minContextSlot = %v, want 4242", minContextSlot)
	}
}

// One transaction joins a league on each of two Configs of the same program.
// The two readers must give the two events different identities, or the shared
// inbox skips one of them.
func TestEventOrdinalIsUniqueAcrossDeploymentsInOneTransaction(t *testing.T) {
	vectors, d := loadProgramVectors(t)
	joined, err := hex.DecodeString(vectors.Events["leagueJoined"])
	if err != nil {
		t.Fatal(err)
	}
	other := d
	other.Config = PublicKey{42}
	otherJoined := append([]byte(nil), joined...)
	copy(otherJoined[16:48], other.Config[:])

	event := func(data []byte) map[string]any {
		return map[string]any{
			"programId": d.Program.String(),
			"accounts":  []string{d.EventAuthority().String()},
			"data":      solanatx.EncodeBase58(data),
		}
	}
	transaction := map[string]any{
		"slot": 5,
		"meta": map[string]any{
			"err": nil,
			"innerInstructions": []any{
				map[string]any{"index": 0, "instructions": []any{event(otherJoined)}},
				map[string]any{"index": 1, "instructions": []any{event(joined)}},
			},
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": transaction})
	}))
	defer server.Close()
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}

	mine, err := d.Events(t.Context(), rpc, solanatx.Signature{1})
	if err != nil || len(mine) != 1 {
		t.Fatalf("events = %+v, %v", mine, err)
	}
	theirs, err := other.Events(t.Context(), rpc, solanatx.Signature{1})
	if err != nil || len(theirs) != 1 {
		t.Fatalf("other events = %+v, %v", theirs, err)
	}
	if mine[0].Ordinal == theirs[0].Ordinal {
		t.Fatalf("both deployments read ordinal %d", mine[0].Ordinal)
	}
}

// Mainnet and devnet carry version 1 transactions. A provider answers null for
// one unless the request allows version 1, and the reader would fail its pass
// on that transaction forever.
func TestEventsReadsAVersionOneTransaction(t *testing.T) {
	vectors, d := loadProgramVectors(t)
	joined, err := hex.DecodeString(vectors.Events["leagueJoined"])
	if err != nil {
		t.Fatal(err)
	}
	transaction := map[string]any{
		"slot":    5,
		"version": 1,
		"meta": map[string]any{
			"err": nil,
			"innerInstructions": []any{map[string]any{"index": 0, "instructions": []any{map[string]any{
				"programId":   d.Program.String(),
				"accounts":    []string{d.EventAuthority().String()},
				"data":        solanatx.EncodeBase58(joined),
				"stackHeight": 2,
			}}}},
		},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call struct {
			Params []json.RawMessage `json:"params"`
		}
		var options struct {
			MaxVersion *int `json:"maxSupportedTransactionVersion"`
		}
		if err := json.NewDecoder(r.Body).Decode(&call); err != nil || len(call.Params) != 2 || json.Unmarshal(call.Params[1], &options) != nil {
			t.Fatalf("params = %s", call.Params)
		}
		var result any
		if options.MaxVersion != nil && *options.MaxVersion >= 1 {
			result = transaction
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": result})
	}))
	defer server.Close()
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	events, err := d.Events(t.Context(), rpc, solanatx.Signature{1})
	if err != nil || len(events) != 1 {
		t.Fatalf("events of a version 1 transaction = %+v, %v", events, err)
	}
}
