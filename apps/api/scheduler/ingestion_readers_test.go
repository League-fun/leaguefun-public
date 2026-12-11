package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/ethclient"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// rpcServer answers JSON-RPC calls by method name.
func rpcServer(t *testing.T, results map[string]string) string {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var call struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if err := json.Unmarshal(body, &call); err != nil {
			t.Errorf("request %s: %v", body, err)
			return
		}
		result, ok := results[call.Method]
		if !ok {
			t.Errorf("unexpected call %s", call.Method)
			result = "null"
		}
		_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":%s}`, call.ID, result)
	}))
	t.Cleanup(server.Close)
	return server.URL
}

func baseHeader(number, seconds uint64) string {
	zero32 := "0x" + fmt.Sprintf("%064x", 0)
	return fmt.Sprintf(`{"parentHash":%q,"sha3Uncles":%q,"miner":"0x0000000000000000000000000000000000000000","stateRoot":%q,`+
		`"transactionsRoot":%q,"receiptsRoot":%q,"logsBloom":"0x%0512x","difficulty":"0x0","number":"0x%x","gasLimit":"0x1",`+
		`"gasUsed":"0x0","timestamp":"0x%x","extraData":"0x","mixHash":%q,"nonce":"0x0000000000000000","hash":%q}`,
		zero32, zero32, zero32, zero32, zero32, 0, number, seconds, zero32, zero32)
}

type cursorStore struct {
	store.Store
	cursor uint64
}

func (s *cursorStore) ChainSyncState() store.ChainSyncStateRepo { return cursorRepo{s} }

type cursorRepo struct{ s *cursorStore }

func (r cursorRepo) Get(context.Context) (models.ChainSyncState, error) {
	return models.ChainSyncState{LastProcessedBlock: r.s.cursor}, nil
}
func (r cursorRepo) Update(_ context.Context, block uint64) error { r.s.cursor = block; return nil }

func baseClient(t *testing.T, results map[string]string) *gateway.Client {
	t.Helper()
	client, err := ethclient.Dial(rpcServer(t, results))
	if err != nil {
		t.Fatal(err)
	}
	return &gateway.Client{EthClient: client}
}

// A finished catch-up marks the Base watermark at its last confirmed block,
// whether it scanned new blocks or found the cursor already there.
func TestBaseCatchUpMarksTheConfirmedHeadsTime(t *testing.T) {
	for name, cursor := range map[string]uint64{"scanned": 90, "at head": 98} {
		t.Run(name, func(t *testing.T) {
			resetIngestion(t)
			client := baseClient(t, map[string]string{
				"eth_blockNumber":      `"0x64"`,
				"eth_getLogs":          `[]`,
				"eth_getBlockByNumber": baseHeader(98, 1_800_000_000),
			})
			if err := processNewEvents(context.Background(), &cursorStore{cursor: cursor}, client, 2); err != nil {
				t.Fatal(err)
			}
			if got := ingestedThrough(baseReader); !got.Equal(time.Unix(1_800_000_000, 0)) {
				t.Fatalf("Base watermark %v, want block 98's time", got)
			}
		})
	}
}

// A catch-up stopped by shutdown has not read every block, so it marks nothing.
func TestBaseCatchUpStoppedEarlyMarksNothing(t *testing.T) {
	resetIngestion(t)
	client := baseClient(t, map[string]string{"eth_blockNumber": `"0x64"`})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := processNewEvents(ctx, &cursorStore{cursor: 10}, client, 2); err != nil {
		t.Fatal(err)
	}
	if !ingestedThrough(baseReader).IsZero() {
		t.Fatal("an interrupted catch-up marked the Base watermark")
	}
}

// The Solana watermark is the finalized slot's time, which moves on an idle
// chain as well.
func TestSolanaFinalizedTimeIsTheFinalizedSlotsTime(t *testing.T) {
	rpc, err := solanatx.NewRPC(rpcServer(t, map[string]string{
		"getSlot":      `4242`,
		"getBlockTime": `1800000000`,
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	slot, got, err := (&solanaChain{rpc: rpc}).finalizedTime(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if slot != 4242 {
		t.Fatalf("finalized slot %d", slot)
	}
	if !got.Equal(time.Unix(1_800_000_000, 0)) {
		t.Fatalf("finalized time %v", got)
	}
}
