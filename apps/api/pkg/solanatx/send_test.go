package solanatx

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

// sendCluster answers SendAndConfirm's calls. The blockhash is valid through
// height 150 and the cluster is already past it; statuses are served in order,
// and the last one repeats.
func sendCluster(t *testing.T, statuses ...string) *RPC {
	t.Helper()
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&request)
		result := map[string]string{
			"getLatestBlockhash": `{"context":{"slot":9},"value":{"blockhash":"11111111111111111111111111111112","lastValidBlockHeight":150}}`,
			"sendTransaction":    `"` + Signature{1}.String() + `"`,
			"getBlockHeight":     `151`,
		}[request.Method]
		if request.Method == "getSignatureStatuses" {
			status := statuses[min(calls, len(statuses)-1)]
			calls++
			result = `{"context":{"slot":9},"value":[` + status + `]}`
		}
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":` + result + `}`))
	}))
	t.Cleanup(server.Close)
	rpc, err := NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	return rpc
}

func sendOne(t *testing.T, rpc *RPC) error {
	_, payer, _ := ed25519.GenerateKey(nil)
	_, err := rpc.SendAndConfirm(t.Context(), payer, Instruction{Program: PublicKey{9}, Data: []byte{1}})
	return err
}

const (
	statusProcessed = `{"slot":7,"err":null,"confirmationStatus":"processed"}`
	statusConfirmed = `{"slot":7,"err":null,"confirmationStatus":"confirmed"}`
)

func TestSendAndConfirmExpiresOnlyWhenTheSignatureIsAbsent(t *testing.T) {
	if err := sendOne(t, sendCluster(t, `null`)); !errors.Is(err, ErrExpired) {
		t.Fatalf("err = %v, want ErrExpired", err)
	}
}

// The transaction lands between the status read and the height read.
func TestSendAndConfirmRereadsTheStatusAfterTheHeightPasses(t *testing.T) {
	if err := sendOne(t, sendCluster(t, `null`, statusConfirmed)); err != nil {
		t.Fatalf("err = %v, want the landed transaction", err)
	}
}

// A processed transaction past its height is waited out, not reported unsent.
func TestSendAndConfirmWaitsForAProcessedTransaction(t *testing.T) {
	if err := sendOne(t, sendCluster(t, statusProcessed, statusProcessed, statusConfirmed)); err != nil {
		t.Fatalf("err = %v, want the confirmed transaction", err)
	}
}
