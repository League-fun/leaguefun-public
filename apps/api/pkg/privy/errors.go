package privy

import (
	"errors"
	"fmt"
)

// ErrTransport wraps any failure to reach Privy at all (dial, TLS, timeout,
// context cancellation). Distinct from a Privy HTTP error: the caller's response
// to "we could not reach them" differs from "they answered with an error".
var ErrTransport = errors.New("privy: transport failure")

// ErrDecode wraps a malformed/unparseable Privy response body.
var ErrDecode = errors.New("privy: decode response")

// StatusError is a non-200 response from Privy. It carries ONLY the status code:
// a Privy error response body can contain the DID or other identifiers, so the
// body is deliberately never captured, never wrapped and never echoed.
type StatusError struct{ StatusCode int }

func (e *StatusError) Error() string {
	return fmt.Sprintf("privy: GET user returned status %d", e.StatusCode)
}
