package solanatx

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

const maxRPCBody = 64 << 20

// Commitment names the confirmation level of a read.
type Commitment string

const (
	Confirmed Commitment = "confirmed"
	Finalized Commitment = "finalized"
)

// RPC calls standard Solana JSON-RPC methods. Errors never carry the endpoint,
// because a provider URL embeds its API key.
type RPC struct {
	endpoint string
	client   *http.Client
}

func NewRPC(endpoint string, client *http.Client) (*RPC, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Host == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return nil, fmt.Errorf("Solana RPC endpoint is invalid")
	}
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	return &RPC{endpoint: endpoint, client: client}, nil
}

type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string { return fmt.Sprintf("Solana RPC %d: %s", e.Code, e.Message) }

// HTTPStatusError is a non-200 HTTP answer from the RPC endpoint.
type HTTPStatusError struct {
	Method     string
	StatusCode int
}

func (e *HTTPStatusError) Error() string {
	return fmt.Sprintf("Solana RPC %s returned HTTP %d", e.Method, e.StatusCode)
}

// minContextSlotNotReached is the JSON-RPC code of a node that is behind a
// request's minContextSlot. Its data names the slot the node serves.
const minContextSlotNotReached = -32016

// IsContextSlotBehind reports a refusal from a node that is behind the
// request's minContextSlot.
func IsContextSlotBehind(err error) bool {
	var rpcErr *RPCError
	return errors.As(err, &rpcErr) && rpcErr.Code == minContextSlotNotReached
}

// ContextSlotBehind returns the slot of a node that refused a request bound by
// minContextSlot, when the refusal names it.
func ContextSlotBehind(err error) (uint64, bool) {
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != minContextSlotNotReached {
		return 0, false
	}
	var data struct {
		ContextSlot *uint64 `json:"contextSlot"`
	}
	if json.Unmarshal(rpcErr.Data, &data) != nil || data.ContextSlot == nil {
		return 0, false
	}
	return *data.ContextSlot, true
}

// Call sends one JSON-RPC request and decodes its result into result.
func (r *RPC) Call(ctx context.Context, method string, params []any, result any) error {
	body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	if err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, r.endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("Solana RPC %s: build request", method)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := r.client.Do(request)
	if err != nil {
		var requestErr *url.Error
		if errors.As(err, &requestErr) {
			err = requestErr.Err
		}
		return fmt.Errorf("Solana RPC %s: %w", method, err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return &HTTPStatusError{Method: method, StatusCode: response.StatusCode}
	}
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxRPCBody+1))
	if err != nil {
		return err
	}
	if len(raw) > maxRPCBody {
		return fmt.Errorf("Solana RPC %s response exceeds limit", method)
	}
	var envelope struct {
		Result json.RawMessage `json:"result"`
		Error  *RPCError       `json:"error"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return fmt.Errorf("Solana RPC %s: decode response: %w", method, err)
	}
	if envelope.Error != nil {
		return envelope.Error
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(envelope.Result, result)
}

// LatestBlockhash returns a blockhash and the last block height at which a
// transaction naming it can still execute.
func (r *RPC) LatestBlockhash(ctx context.Context, commitment Commitment) (Hash, uint64, error) {
	var result struct {
		Value struct {
			Blockhash            string `json:"blockhash"`
			LastValidBlockHeight uint64 `json:"lastValidBlockHeight"`
		} `json:"value"`
	}
	if err := r.Call(ctx, "getLatestBlockhash", []any{map[string]any{"commitment": commitment}}, &result); err != nil {
		return Hash{}, 0, err
	}
	hash, err := ParseHash(result.Value.Blockhash)
	if err != nil || result.Value.LastValidBlockHeight == 0 {
		return Hash{}, 0, fmt.Errorf("Solana RPC returned an invalid blockhash")
	}
	return hash, result.Value.LastValidBlockHeight, nil
}

func (r *RPC) BlockHeight(ctx context.Context, commitment Commitment) (uint64, error) {
	var height uint64
	err := r.Call(ctx, "getBlockHeight", []any{map[string]any{"commitment": commitment}}, &height)
	return height, err
}

func (r *RPC) Slot(ctx context.Context, commitment Commitment) (uint64, error) {
	var slot uint64
	err := r.Call(ctx, "getSlot", []any{map[string]any{"commitment": commitment}}, &slot)
	return slot, err
}

// BlockTime is the estimated Unix time of a slot.
func (r *RPC) BlockTime(ctx context.Context, slot uint64) (int64, error) {
	var value *int64
	if err := r.Call(ctx, "getBlockTime", []any{slot}, &value); err != nil {
		return 0, err
	}
	if value == nil {
		return 0, fmt.Errorf("Solana RPC has no time for slot %d", slot)
	}
	return *value, nil
}

// BlockHash is the blockhash of a finalized slot.
func (r *RPC) BlockHash(ctx context.Context, slot uint64) (Hash, error) {
	var result *struct {
		Blockhash string `json:"blockhash"`
	}
	options := map[string]any{"commitment": Finalized, "transactionDetails": "none", "rewards": false, "maxSupportedTransactionVersion": 0}
	if err := r.Call(ctx, "getBlock", []any{slot, options}, &result); err != nil {
		return Hash{}, err
	}
	if result == nil {
		return Hash{}, fmt.Errorf("Solana RPC has no finalized block %d", slot)
	}
	return ParseHash(result.Blockhash)
}

// SendTransaction submits signed wire bytes. The node runs its preflight
// simulation unless skipPreflight is set.
func (r *RPC) SendTransaction(ctx context.Context, wire []byte, skipPreflight bool) (Signature, error) {
	var value string
	options := map[string]any{"encoding": "base64", "skipPreflight": skipPreflight, "preflightCommitment": Confirmed, "maxRetries": 0}
	if err := r.Call(ctx, "sendTransaction", []any{base64.StdEncoding.EncodeToString(wire), options}, &value); err != nil {
		return Signature{}, err
	}
	return ParseSignature(value)
}

// SignatureStatus is one entry of getSignatureStatuses. Err is the raw
// transaction error; it is null for a successful transaction.
type SignatureStatus struct {
	Slot               uint64          `json:"slot"`
	Err                json.RawMessage `json:"err"`
	ConfirmationStatus string          `json:"confirmationStatus"`
}

func (s SignatureStatus) Failed() bool {
	trimmed := bytes.TrimSpace(s.Err)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func (s SignatureStatus) Finalized() bool { return s.ConfirmationStatus == string(Finalized) }

// SignatureStatuses searches the whole transaction history, so an old signature
// is found rather than reported absent. A nil entry is a signature the node has
// never seen.
func (r *RPC) SignatureStatuses(ctx context.Context, signatures []Signature) ([]*SignatureStatus, error) {
	encoded := make([]string, len(signatures))
	for i, signature := range signatures {
		encoded[i] = signature.String()
	}
	var result struct {
		Value []*SignatureStatus `json:"value"`
	}
	if err := r.Call(ctx, "getSignatureStatuses", []any{encoded, map[string]any{"searchTransactionHistory": true}}, &result); err != nil {
		return nil, err
	}
	if len(result.Value) != len(signatures) {
		return nil, fmt.Errorf("Solana RPC returned %d statuses for %d signatures", len(result.Value), len(signatures))
	}
	return result.Value, nil
}

// Account is an account's owner, balance, and data.
type Account struct {
	Owner    PublicKey
	Lamports uint64
	Data     []byte
}

// Accounts reads keys at one context slot. A nil entry is an absent account.
func (r *RPC) Accounts(ctx context.Context, keys []PublicKey, commitment Commitment) ([]*Account, uint64, error) {
	encoded := make([]string, len(keys))
	for i, key := range keys {
		encoded[i] = key.String()
	}
	var result struct {
		Context struct {
			Slot uint64 `json:"slot"`
		} `json:"context"`
		Value []*struct {
			Owner    string    `json:"owner"`
			Lamports uint64    `json:"lamports"`
			Data     [2]string `json:"data"`
		} `json:"value"`
	}
	options := map[string]any{"commitment": commitment, "encoding": "base64"}
	if err := r.Call(ctx, "getMultipleAccounts", []any{encoded, options}, &result); err != nil {
		return nil, 0, err
	}
	if len(result.Value) != len(keys) {
		return nil, 0, fmt.Errorf("Solana RPC returned %d accounts for %d keys", len(result.Value), len(keys))
	}
	accounts := make([]*Account, len(keys))
	for i, value := range result.Value {
		if value == nil {
			continue
		}
		owner, err := ParsePublicKey(value.Owner)
		if err != nil || value.Data[1] != "base64" {
			return nil, 0, fmt.Errorf("Solana RPC returned a malformed account")
		}
		data, err := base64.StdEncoding.DecodeString(value.Data[0])
		if err != nil {
			return nil, 0, err
		}
		accounts[i] = &Account{Owner: owner, Lamports: value.Lamports, Data: data}
	}
	return accounts, result.Context.Slot, nil
}

func (r *RPC) Balance(ctx context.Context, key PublicKey, commitment Commitment) (uint64, error) {
	var result struct {
		Value uint64 `json:"value"`
	}
	err := r.Call(ctx, "getBalance", []any{key.String(), map[string]any{"commitment": commitment}}, &result)
	return result.Value, err
}

func (r *RPC) MinimumBalanceForRentExemption(ctx context.Context, size int) (uint64, error) {
	var lamports uint64
	err := r.Call(ctx, "getMinimumBalanceForRentExemption", []any{size}, &lamports)
	return lamports, err
}

// Simulation is the outcome of simulateTransaction.
type Simulation struct {
	Err  json.RawMessage
	Logs []string
}

func (s Simulation) Failed() bool {
	return SignatureStatus{Err: s.Err}.Failed()
}

// Simulate runs the transaction against the confirmed bank. With verify set the
// node checks every signature, so the bytes must be fully signed.
func (r *RPC) Simulate(ctx context.Context, wire []byte, verify bool) (Simulation, error) {
	var result struct {
		Value struct {
			Err  json.RawMessage `json:"err"`
			Logs []string        `json:"logs"`
		} `json:"value"`
	}
	options := map[string]any{"encoding": "base64", "sigVerify": verify, "commitment": Confirmed, "replaceRecentBlockhash": false}
	if err := r.Call(ctx, "simulateTransaction", []any{base64.StdEncoding.EncodeToString(wire), options}, &result); err != nil {
		return Simulation{}, err
	}
	return Simulation{Err: result.Value.Err, Logs: result.Value.Logs}, nil
}
