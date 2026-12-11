package main

import (
	"context"
	"math/rand"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
)

// Reconnect backoff policy, shared by the blockchain event subscription loop
// (syncBlockchainEvents) and the boot-time gateway dial (dialGatewayWithRetry).
//
// A fixed retry interval keeps a rate-limit window saturated: under a provider
// 429, a scheduler dialing once a second turns a transient WebSocket drop into a
// self-sustaining storm that never recovers. Exponential backoff with a
// 429-aware ceiling drops the dial rate to about once a minute while rate
// limited, which lets the quota recover.
const (
	// reconnectBaseDelay is the first wait after a failure, and the floor the
	// backoff resets to after a healthy subscription session.
	reconnectBaseDelay = 1 * time.Second
	// reconnectMaxDelay caps backoff for ordinary connection failures.
	reconnectMaxDelay = 60 * time.Second
	// rateLimitMaxDelay is the higher ceiling for an HTTP 429, so the backoff
	// reaches minutes and the provider's window can recover.
	rateLimitMaxDelay = 2 * time.Minute
	// healthySessionDuration is how long a subscription session must stay up to
	// count as healthy and reset the backoff to base. A session that dies sooner
	// counts as a continued failure — a dial can succeed and the catch-up
	// FilterLogs call 429 immediately — so the delay keeps growing.
	healthySessionDuration = 30 * time.Second
)

// isRateLimited reports whether err is an RPC provider HTTP 429. go-ethereum
// surfaces it only as a wrapped error string, such as "bad handshake (HTTP
// status 429 Too Many Requests)", so the match is on text, not a typed error.
func isRateLimited(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "429") || strings.Contains(msg, "Too Many Requests")
}

// reconnectDelay is reconnectBaseDelay doubled (failures-1) times, clamped at
// max. failures is 1-based, so the first failure yields reconnectBaseDelay. It
// adds no jitter, so the growth curve is testable; callers wrap it in jittered.
func reconnectDelay(failures int, max time.Duration) time.Duration {
	d := reconnectBaseDelay
	for i := 1; i < failures && d < max; i++ {
		d *= 2
	}
	if d <= 0 || d > max {
		d = max
	}
	return d
}

// jittered returns a random duration in [d/2, d], so reconnect attempts do not
// put perfectly periodic load on the provider.
func jittered(d time.Duration) time.Duration {
	if d <= 1 {
		return d
	}
	half := d / 2
	return half + time.Duration(rand.Int63n(int64(half)+1))
}

// dialGatewayWithRetry establishes the initial Gateway client, retrying with
// bounded backoff. It must not panic on an unreachable RPC: the scheduler
// service has no restart policy, so a panic here turns any RPC outage into a
// dead scheduler with no automatic recovery. Honors ctx, returning ctx.Err() so
// a shutdown while waiting exits cleanly.
func dialGatewayWithRetry(ctx context.Context, rpcURL, contractAddr string) (*gateway.Client, error) {
	failures := 0
	for {
		client, err := gateway.NewClient(rpcURL, contractAddr)
		if err == nil {
			if failures > 0 {
				logln("Connected to Ethereum RPC")
			}
			return client, nil
		}

		failures++
		maxDelay := reconnectMaxDelay
		if isRateLimited(err) {
			maxDelay = rateLimitMaxDelay
		}
		delay := jittered(reconnectDelay(failures, maxDelay))
		logf("Boot: failed to connect to Ethereum RPC: %v — retrying in %s\n", err, delay.Round(time.Millisecond))

		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delay):
		}
	}
}
