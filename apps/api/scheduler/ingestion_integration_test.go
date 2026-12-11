package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// readerChain is a Solana reader on a real database whose RPC answers each
// method with a JSON-RPC result, or with an error when the answer is "error".
func readerChain(t *testing.T, answers map[string]string) *solanaChain {
	t.Helper()
	return readerChainWith(t, func(method string, _ []json.RawMessage) (string, string) {
		answer, ok := answers[method]
		if !ok || answer == "error" {
			return "", `{"code":-32000,"message":"unavailable"}`
		}
		return answer, ""
	})
}

// readerChainWith answers each call with a result, or with an error object
// when the second value is set.
func readerChainWith(t *testing.T, answer func(method string, params []json.RawMessage) (string, string)) *solanaChain {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana reader watermark tests")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var call struct {
			ID     json.RawMessage   `json:"id"`
			Method string            `json:"method"`
			Params []json.RawMessage `json:"params"`
		}
		_ = json.Unmarshal(body, &call)
		result, rpcErr := answer(call.Method, call.Params)
		if rpcErr != "" {
			_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"error":%s}`, call.ID, rpcErr)
			return
		}
		_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":%s}`, call.ID, result)
	}))
	t.Cleanup(server.Close)
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	return &solanaChain{
		key: "solana-watermark", rpc: rpc, store: st, db: db, genesisProved: true,
		deployment: solanaprogram.Deployment{ID: registerWatermarkDeployment(t, db), Program: solanatx.PublicKey{9}},
	}
}

// registerWatermarkDeployment registers one Solana deployment per test, because
// deployment_cursors references chain_deployments.
func registerWatermarkDeployment(t *testing.T, db *gorm.DB) chainidentity.DeploymentID {
	t.Helper()
	seed := sha256.Sum256([]byte(t.Name()))
	id := "lfd1_" + hex.EncodeToString(seed[:])
	key := "watermark-" + hex.EncodeToString(seed[:6])
	filled := func(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }
	if err := db.Exec(`INSERT INTO chain_deployments (id, family, network_identity, execution_address, configuration_address, registry_key, manifest_path, evidence_kind)
		VALUES (?, 2, ?, ?, ?, ?, 'test', 'intended') ON CONFLICT (id) DO NOTHING`,
		id, seed[:], filled(9), filled(8), key).Error; err != nil {
		t.Fatal(err)
	}
	clear := func() error {
		if err := db.Exec(`DELETE FROM deployment_cursors WHERE deployment_id = ?`, id).Error; err != nil {
			return err
		}
		return db.Exec(`DELETE FROM chain_deployments WHERE id = ?`, id).Error
	}
	t.Cleanup(func() {
		if err := clear(); err != nil {
			t.Error(err)
		}
	})
	if err := db.Exec(`DELETE FROM deployment_cursors WHERE deployment_id = ?`, id).Error; err != nil {
		t.Fatal(err)
	}
	return chainidentity.DeploymentID(id)
}

// processedThrough reads the watermark through the store method the API uses.
func processedThrough(t *testing.T, chain *solanaChain) *time.Time {
	t.Helper()
	reader, ok := chain.store.(interface {
		DeploymentProcessedThrough(ctx context.Context, deploymentID string) (*time.Time, error)
	})
	if !ok {
		t.Fatal("the gorm store does not serve DeploymentProcessedThrough")
	}
	through, err := reader.DeploymentProcessedThrough(t.Context(), string(chain.deployment.ID))
	if err != nil {
		t.Fatal(err)
	}
	return through
}

const finalizedAt = 1_800_000_000

// A pass over a chain where the program was idle still moves the watermark to
// the finalized slot's time.
func TestSolanaReaderMarksAnIdlePass_Integration(t *testing.T) {
	resetIngestion(t)
	chain := readerChain(t, map[string]string{
		"getSlot": "4242", "getBlockTime": fmt.Sprint(finalizedAt), "getSignaturesForAddress": "[]",
	})
	if err := chain.readEvents(t.Context()); err != nil {
		t.Fatal(err)
	}
	if got := ingestedThrough(string(chain.deployment.ID)); !got.Equal(time.Unix(finalizedAt, 0)) {
		t.Fatalf("watermark %v, want the finalized slot's time", got)
	}
	if got := processedThrough(t, chain); got == nil || !got.Equal(time.Unix(finalizedAt, 0)) {
		t.Fatalf("stored watermark %v, want the finalized slot's time", got)
	}
}

// A signature node 3 slots behind the getSlot node refuses the first query.
// The pass rebinds to the slot that node serves, and marks that slot's time.
func TestSolanaReaderRebindsToALaggingSignatureNode_Integration(t *testing.T) {
	resetIngestion(t)
	const head, behind = 4242, 4239
	var bounds []uint64
	chain := readerChainWith(t, func(method string, params []json.RawMessage) (string, string) {
		switch method {
		case "getSlot":
			return fmt.Sprint(head), ""
		case "getBlockTime":
			var slot uint64
			_ = json.Unmarshal(params[0], &slot)
			return fmt.Sprint(finalizedAt - int64(head-slot)), ""
		case "getSignaturesForAddress":
			var options struct {
				MinContextSlot uint64 `json:"minContextSlot"`
			}
			_ = json.Unmarshal(params[1], &options)
			bounds = append(bounds, options.MinContextSlot)
			if options.MinContextSlot > behind {
				return "", fmt.Sprintf(`{"code":-32016,"message":"Minimum context slot has not been reached","data":{"contextSlot":%d}}`, behind)
			}
			return "[]", ""
		}
		return "", `{"code":-32000,"message":"unavailable"}`
	})
	if err := chain.readEvents(t.Context()); err != nil {
		t.Fatalf("a pass on a lagging node failed: %v", err)
	}
	if len(bounds) != 2 || bounds[0] != head || bounds[1] != behind {
		t.Fatalf("signature queries bound to %v, want [%d %d]", bounds, head, behind)
	}
	want := time.Unix(finalizedAt-(head-behind), 0)
	if got := processedThrough(t, chain); got == nil || !got.Equal(want) {
		t.Fatalf("stored watermark %v, want the lagging node's slot time %v", got, want)
	}
}

// A node that keeps falling behind fails the pass, which marks nothing.
func TestSolanaReaderGivesUpOnANodeThatKeepsLagging_Integration(t *testing.T) {
	resetIngestion(t)
	queries := 0
	chain := readerChainWith(t, func(method string, _ []json.RawMessage) (string, string) {
		switch method {
		case "getSlot":
			return "4242", ""
		case "getBlockTime":
			return fmt.Sprint(finalizedAt), ""
		case "getSignaturesForAddress":
			queries++
			return "", fmt.Sprintf(`{"code":-32016,"message":"Minimum context slot has not been reached","data":{"contextSlot":%d}}`, 4242-10*queries)
		}
		return "", `{"code":-32000,"message":"unavailable"}`
	})
	if err := chain.readEvents(t.Context()); err == nil {
		t.Fatal("a pass that never reached a serving node reported success")
	}
	if queries != 1+solanaLaggingNodeRetries {
		t.Fatalf("%d signature queries, want %d", queries, 1+solanaLaggingNodeRetries)
	}
	if got := processedThrough(t, chain); got != nil {
		t.Fatalf("a failed pass stored watermark %v", got)
	}
}

// A cursor row exists from the first slot a pass reads, before any pass has
// finished, so its watermark is NULL: unknown, not an error.
func TestSolanaReaderCursorWithoutAWatermarkReadsAsUnknown_Integration(t *testing.T) {
	chain := readerChain(t, map[string]string{})
	if err := chain.saveCursor(t.Context(), 42); err != nil {
		t.Fatal(err)
	}
	if got := processedThrough(t, chain); got != nil {
		t.Fatalf("stored watermark %v for a cursor no pass has finished", got)
	}
}

// The stored watermark never moves back, so a pass served by a lagging node
// cannot reopen a join the API already failed.
func TestSolanaReaderStoredWatermarkNeverMovesBack_Integration(t *testing.T) {
	resetIngestion(t)
	chain := readerChain(t, map[string]string{
		"getSlot": "4242", "getBlockTime": fmt.Sprint(finalizedAt), "getSignaturesForAddress": "[]",
	})
	if err := chain.readEvents(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := chain.saveIngested(t.Context(), 0, time.Unix(finalizedAt-60, 0)); err != nil {
		t.Fatal(err)
	}
	if got := processedThrough(t, chain); got == nil || !got.Equal(time.Unix(finalizedAt, 0)) {
		t.Fatalf("stored watermark %v moved back from the finalized slot's time", got)
	}
}

// A pass that stops on a transaction it cannot read has not applied every
// event, so it marks nothing.
func TestSolanaReaderMarksNothingWhenAPassFails_Integration(t *testing.T) {
	resetIngestion(t)
	signature := solanatx.Signature{1}
	chain := readerChain(t, map[string]string{
		"getSlot": "4242", "getBlockTime": fmt.Sprint(finalizedAt),
		"getSignaturesForAddress": fmt.Sprintf(`[{"signature":%q,"slot":4000,"err":null}]`, signature.String()),
		"getTransaction":          "error",
	})
	if err := chain.readEvents(t.Context()); err == nil {
		t.Fatal("a pass that could not read a transaction reported success")
	}
	if !ingestedThrough(string(chain.deployment.ID)).IsZero() {
		t.Fatal("a failed pass marked the watermark")
	}
	if got := processedThrough(t, chain); got != nil {
		t.Fatalf("stored watermark %v after a pass that did not finish", got)
	}
}

// Without the finalized time the pass may ingest events, but reports failure
// and cannot expire pending rows or advance the watermark.
func TestSolanaReaderReadsOnWithoutAFinalizedTime_Integration(t *testing.T) {
	resetIngestion(t)
	chain := readerChain(t, map[string]string{
		"getSlot": "4242", "getBlockTime": "null", "getSignaturesForAddress": "[]",
	})
	if err := chain.readEvents(t.Context()); err == nil {
		t.Fatal("a missing block time reported a healthy reader pass")
	}
	if !ingestedThrough(string(chain.deployment.ID)).IsZero() {
		t.Fatal("a pass with no finalized time marked the watermark")
	}
	if got := processedThrough(t, chain); got != nil {
		t.Fatalf("stored watermark %v after a pass that did not finish", got)
	}
}
