package walletresolve

import (
	"context"
	"errors"

	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// Bucket is the closed set of wallet-resolution outcomes. It is a distinct Go
// type, never a bare string, so the type system enforces the closed set even
// though the DB column (users.wallet_resolution_last_error) is plain text. A
// Bucket is the ONLY thing this package ever persists or logs about a failure:
// a Privy error body can carry the user's DID, so raw error text never leaves
// this package.
type Bucket string

const (
	// BucketResolved is the success marker. It is internal — a resolved user is
	// not unresolved, so it never appears in the operator surface.
	BucketResolved Bucket = "resolved"
	// BucketNeverAttempted is derived at read time (attempts == 0 and wallet
	// NULL); it is never written by Classify.
	BucketNeverAttempted   Bucket = "never_attempted"
	BucketNoEmbeddedWallet Bucket = "no_embedded_wallet"
	BucketHTTPError        Bucket = "privy_http_error"
	BucketRateLimited      Bucket = "privy_rate_limited"
	BucketUnreachable      Bucket = "privy_unreachable"
	BucketDecodeError      Bucket = "privy_decode_error"
	BucketUnconfigured     Bucket = "privy_unconfigured"
)

// AllOperatorBuckets is the zero-fill list the admin surface renders, so an
// operator sees "privy_rate_limited: 0" explicitly rather than an absent key.
var AllOperatorBuckets = []Bucket{
	BucketNeverAttempted, BucketNoEmbeddedWallet, BucketHTTPError,
	BucketRateLimited, BucketUnreachable, BucketDecodeError, BucketUnconfigured,
}

// Classify maps a Privy resolution error into the closed bucket set. It branches
// only on typed errors via errors.Is/errors.As — it MUST NEVER call err.Error()
// (a Privy error body can carry the user's DID, so classification-by-string-
// matching would risk that text leaking into a log or the persisted bucket
// column). Any unrecognised error, including
// context.DeadlineExceeded/context.Canceled from this package's own detached
// timeout, falls back to BucketUnreachable as the documented conservative default
// — "we don't know why, so treat it like a transient reachability problem and
// retry" is always safe (no path ever gives up).
func Classify(err error) Bucket {
	if err == nil {
		return BucketResolved
	}
	if errors.Is(err, privy.ErrNoEmbeddedWallet) {
		return BucketNoEmbeddedWallet
	}
	if errors.Is(err, privy.ErrDecode) {
		return BucketDecodeError
	}
	if errors.Is(err, privy.ErrTransport) {
		return BucketUnreachable
	}
	var statusErr *privy.StatusError
	if errors.As(err, &statusErr) {
		if statusErr.StatusCode == 429 {
			return BucketRateLimited
		}
		return BucketHTTPError
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return BucketUnreachable
	}
	return BucketUnreachable
}
