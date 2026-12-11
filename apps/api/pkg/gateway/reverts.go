package gateway

import (
	"encoding/hex"
	"strings"
)

// selectorInvalidNonce is Gateway's InvalidNonce() custom error.
//
// _verifyVoucher checks voucher.nonce == _nonces[msg.sender] before it recovers
// the signature, so this is what a caller sees when the signer's voucher nonce
// moved under it — another process, an operator, or a relayer sharing the
// address. go-ethereum's estimateGas path drops the revert data and renders an
// unknown custom error as its bare 4-byte selector, so the rendered selector is
// all a caller has to match on.
var selectorInvalidNonce = computeSelector("InvalidNonce()")

// IsInvalidNonce reports whether err is the Gateway refusing a voucher whose
// nonce is not the caller's current one.
func IsInvalidNonce(err error) bool {
	if err == nil {
		return false
	}
	return strings.Contains(
		strings.ToLower(err.Error()),
		"0x"+hex.EncodeToString(selectorInvalidNonce),
	)
}
