package main

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

func TestIsRateLimited(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"plain dial error", errors.New("dial tcp: connection refused"), false},
		{"eof close", errors.New("websocket: close 1006 (abnormal closure): unexpected EOF"), false},
		{"429 status", errors.New("failed to connect to Ethereum RPC: websocket: bad handshake (HTTP status 429 Too Many Requests)"), true},
		{"too many requests text", errors.New("Too Many Requests"), true},
		{"wrapped 429", fmt.Errorf("catch-up failed: %w", errors.New("HTTP status 429")), true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := isRateLimited(c.err); got != c.want {
				t.Fatalf("isRateLimited(%v) = %v, want %v", c.err, got, c.want)
			}
		})
	}
}

func TestReconnectDelay_ExponentialAndCapped(t *testing.T) {
	// Ordinary ceiling: 1s,2s,4s,...,60s then clamped.
	want := []time.Duration{
		1 * time.Second,  // failures=1
		2 * time.Second,  // 2
		4 * time.Second,  // 3
		8 * time.Second,  // 4
		16 * time.Second, // 5
		32 * time.Second, // 6
		60 * time.Second, // 7 -> 64s clamped to 60s
		60 * time.Second, // 8 clamped
		60 * time.Second, // 9 clamped
	}
	for i, w := range want {
		failures := i + 1
		if got := reconnectDelay(failures, reconnectMaxDelay); got != w {
			t.Errorf("reconnectDelay(%d, 60s) = %s, want %s", failures, got, w)
		}
	}
}

func TestReconnectDelay_RateLimitCeilingHigher(t *testing.T) {
	// Under the 429 ceiling the delay keeps doubling past 60s up to 2m, so a
	// rate-limited scheduler dials ~1/min instead of pinning the provider.
	if got := reconnectDelay(20, rateLimitMaxDelay); got != rateLimitMaxDelay {
		t.Fatalf("reconnectDelay(20, 2m) = %s, want %s", got, rateLimitMaxDelay)
	}
	// At failures=8 (128s) it clamps to 120s; the ordinary ceiling would have
	// clamped much earlier at 60s — proving the 429 path backs off further.
	if got := reconnectDelay(8, rateLimitMaxDelay); got != rateLimitMaxDelay {
		t.Fatalf("reconnectDelay(8, 2m) = %s, want %s", got, rateLimitMaxDelay)
	}
	if got := reconnectDelay(8, reconnectMaxDelay); got != reconnectMaxDelay {
		t.Fatalf("reconnectDelay(8, 60s) = %s, want %s", got, reconnectMaxDelay)
	}
}

func TestReconnectDelay_FloorAtBase(t *testing.T) {
	for _, failures := range []int{0, 1} {
		if got := reconnectDelay(failures, reconnectMaxDelay); got != reconnectBaseDelay {
			t.Errorf("reconnectDelay(%d) = %s, want base %s", failures, got, reconnectBaseDelay)
		}
	}
}

func TestJittered_WithinBounds(t *testing.T) {
	d := 8 * time.Second
	for i := 0; i < 1000; i++ {
		got := jittered(d)
		if got < d/2 || got > d {
			t.Fatalf("jittered(%s) = %s, want within [%s, %s]", d, got, d/2, d)
		}
	}
	// Tiny durations are returned unchanged (no panic on Int63n(0)).
	if got := jittered(1); got != 1 {
		t.Fatalf("jittered(1) = %s, want 1ns", got)
	}
	if got := jittered(0); got != 0 {
		t.Fatalf("jittered(0) = %s, want 0", got)
	}
}

func TestDialGatewayWithRetry_HonorsContextCancel(t *testing.T) {
	// A cancelled context must abort the retry loop promptly with ctx.Err()
	// rather than blocking forever on an unreachable RPC. Use an unroutable
	// address so NewClient fails fast and we exercise the backoff/ctx path.
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()

	done := make(chan error, 1)
	go func() {
		_, err := dialGatewayWithRetry(ctx, "ws://127.0.0.1:1", "0x0000000000000000000000000000000000000000")
		done <- err
	}()

	select {
	case err := <-done:
		if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context error, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("dialGatewayWithRetry did not return after context cancellation")
	}
}
