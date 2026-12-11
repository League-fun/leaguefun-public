package walletresolve

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

func TestClassify(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want Bucket
	}{
		{"nil -> resolved", nil, BucketResolved},
		{
			"wrapped ErrNoEmbeddedWallet -> no_embedded_wallet",
			fmt.Errorf("wrap: %w", privy.ErrNoEmbeddedWallet),
			BucketNoEmbeddedWallet,
		},
		{
			"StatusError 429 -> rate_limited",
			&privy.StatusError{StatusCode: 429},
			BucketRateLimited,
		},
		{
			"StatusError 500 -> http_error",
			&privy.StatusError{StatusCode: 500},
			BucketHTTPError,
		},
		{
			"StatusError 404 -> http_error",
			&privy.StatusError{StatusCode: 404},
			BucketHTTPError,
		},
		{
			"wrapped ErrDecode -> decode_error",
			fmt.Errorf("wrap: %w", privy.ErrDecode),
			BucketDecodeError,
		},
		{
			"wrapped ErrTransport -> unreachable",
			fmt.Errorf("wrap: %w", privy.ErrTransport),
			BucketUnreachable,
		},
		{"context.DeadlineExceeded -> unreachable", context.DeadlineExceeded, BucketUnreachable},
		{"context.Canceled -> unreachable", context.Canceled, BucketUnreachable},
		{"unrecognised error -> unreachable (conservative default)", errors.New("boom"), BucketUnreachable},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := Classify(tc.err)
			if got != tc.want {
				t.Errorf("Classify(%v) = %q, want %q", tc.err, got, tc.want)
			}
		})
	}
}

// TestClassify_NeverCallsErrorString guards the no-err.Error() invariant structurally:
// an error whose Error() method panics must still classify correctly, proving
// Classify never invokes it.
func TestClassify_NeverCallsErrorString(t *testing.T) {
	got := Classify(&panicOnErrorString{})
	if got != BucketUnreachable {
		t.Errorf("Classify(panicOnErrorString) = %q, want %q", got, BucketUnreachable)
	}
}

type panicOnErrorString struct{}

func (p *panicOnErrorString) Error() string {
	panic("Classify must never call err.Error()")
}
