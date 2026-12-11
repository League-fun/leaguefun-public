package kpireport

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type scriptedSolanaReader struct {
	errs  []error
	calls int
}

func (s *scriptedSolanaReader) Call(context.Context, string, []any, any) error {
	call := s.calls
	s.calls++
	if call < len(s.errs) {
		return s.errs[call]
	}
	return nil
}

func (s *scriptedSolanaReader) Slot(ctx context.Context, _ solanatx.Commitment) (uint64, error) {
	return 7, s.Call(ctx, "getSlot", nil, nil)
}

func (s *scriptedSolanaReader) BlockTime(ctx context.Context, _ uint64) (int64, error) {
	return 9, s.Call(ctx, "getBlockTime", nil, nil)
}

type fakeClock struct {
	now    time.Time
	sleeps []time.Duration
}

func pacedForTest(reader SolanaReader, interval, backoff time.Duration, retries int) (*PacedSolanaReader, *fakeClock) {
	clock := &fakeClock{now: time.Date(2026, 11, 13, 0, 0, 0, 0, time.UTC)}
	paced := NewPacedSolanaReader(reader, interval, backoff, retries)
	paced.now = func() time.Time { return clock.now }
	paced.sleep = func(_ context.Context, duration time.Duration) error {
		clock.sleeps = append(clock.sleeps, duration)
		if duration > 0 {
			clock.now = clock.now.Add(duration)
		}
		return nil
	}
	return paced, clock
}

func TestPacedSolanaReaderRetriesRateLimitAndLaggingNode(t *testing.T) {
	reader := &scriptedSolanaReader{errs: []error{
		&solanatx.HTTPStatusError{Method: "getSignaturesForAddress", StatusCode: http.StatusTooManyRequests},
		&solanatx.RPCError{Code: -32016, Message: "Minimum context slot has not been reached"},
	}}
	paced, clock := pacedForTest(reader, 0, time.Second, 3)

	if err := paced.Call(t.Context(), "getSignaturesForAddress", nil, nil); err != nil {
		t.Fatalf("Call() = %v, want success after two refusals", err)
	}
	if reader.calls != 3 {
		t.Fatalf("calls = %d, want 3", reader.calls)
	}
	backoffs := []time.Duration{}
	for _, sleep := range clock.sleeps {
		if sleep > 0 {
			backoffs = append(backoffs, sleep)
		}
	}
	if len(backoffs) != 2 || backoffs[0] != time.Second || backoffs[1] != 2*time.Second {
		t.Fatalf("backoffs = %v, want [1s 2s]", backoffs)
	}
}

func TestPacedSolanaReaderStopsAfterRetries(t *testing.T) {
	limited := &solanatx.HTTPStatusError{Method: "getTransaction", StatusCode: http.StatusTooManyRequests}
	reader := &scriptedSolanaReader{errs: []error{limited, limited, limited}}
	paced, _ := pacedForTest(reader, 0, time.Millisecond, 2)

	err := paced.Call(t.Context(), "getTransaction", nil, nil)
	if !errors.Is(err, limited) || reader.calls != 3 {
		t.Fatalf("Call() = %v after %d calls, want the 429 after 3 calls", err, reader.calls)
	}
}

func TestPacedSolanaReaderDoesNotRetryOtherErrors(t *testing.T) {
	for name, failure := range map[string]error{
		"HTTP 503":  &solanatx.HTTPStatusError{Method: "getSlot", StatusCode: http.StatusServiceUnavailable},
		"RPC error": &solanatx.RPCError{Code: -32602, Message: "invalid params"},
		"transport": errors.New("connection reset"),
	} {
		t.Run(name, func(t *testing.T) {
			reader := &scriptedSolanaReader{errs: []error{failure}}
			paced, _ := pacedForTest(reader, 0, time.Second, 3)
			if _, err := paced.Slot(t.Context(), solanatx.Finalized); !errors.Is(err, failure) || reader.calls != 1 {
				t.Fatalf("Slot() = %v after %d calls, want %v after 1 call", err, reader.calls, failure)
			}
		})
	}
}

func TestPacedSolanaReaderSpacesRequests(t *testing.T) {
	reader := &scriptedSolanaReader{}
	paced, clock := pacedForTest(reader, 250*time.Millisecond, time.Second, 3)
	start := clock.now

	for range 5 {
		if _, err := paced.BlockTime(t.Context(), 1); err != nil {
			t.Fatal(err)
		}
	}
	if got := clock.now.Sub(start); got != time.Second {
		t.Fatalf("five requests took %s, want 1s at one request per 250ms", got)
	}
}

func TestSolanaIndexerThroughPacedReaderSurvivesRefusals(t *testing.T) {
	db, userID := solanaTransferTestDB(t, solanaTestWallet)
	tokenAccount := solanaTestTokenAccount(t, solanaTestWallet)
	signature := solanaTestSignature(50)
	transaction := solanaTransactionFixture(
		solanaTestLaunch.Add(time.Hour),
		[]solanatx.PublicKey{solanaTestOutsideToken, tokenAccount},
		[]solanaTokenBalanceFixture{{0, 2_000_000}, {1, 0}},
		[]solanaTokenBalanceFixture{{0, 1_000_000}, {1, 1_000_000}},
		solanatx.TokenProgram,
	)
	rpc := solanaTestRPC(tokenAccount, signature, transaction)
	refusals := []error{
		&solanatx.HTTPStatusError{Method: "getSignaturesForAddress", StatusCode: http.StatusTooManyRequests},
		&solanatx.RPCError{Code: -32016, Message: "Minimum context slot has not been reached"},
	}
	rpc.callError = func(method string, _ []any) error {
		if method != "getSignaturesForAddress" || len(refusals) == 0 {
			return nil
		}
		err := refusals[0]
		refusals = refusals[1:]
		return err
	}
	paced, _ := pacedForTest(rpc, 0, time.Millisecond, 4)

	if err := IndexSolanaTransfers(t.Context(), paced, db, []config.SolanaDeployment{solanaTestDeployment()}, solanaTestLaunch, solanaTestLaunch, true); err != nil {
		t.Fatalf("IndexSolanaTransfers: %v", err)
	}
	if rows := solanaTransfersForUser(t, db, userID); len(rows) != 1 {
		t.Fatalf("transfers = %+v, want one deposit", rows)
	}
	assertSolanaCursor(t, db, solanaIndexedThroughCursor, solanaTestLaunch.Add(12*time.Hour).Format(time.RFC3339))
}
