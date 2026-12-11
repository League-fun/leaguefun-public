package main

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
)

// The Sentry workflow "Fee recipient blacklisted" in deploy/sentry/provision.sh
// filters on this tag. TestProvisionAttachesEveryMonitorDetector holds the two
// equal.
const (
	feeRecipientTag         = "fee_recipient"
	feeRecipientBlacklisted = "blacklisted"
)

// feeRecipientViews is the read-only part of the Gateway binding that the
// check reads. It has no transactor method.
type feeRecipientViews interface {
	FeeRecipient(opts *bind.CallOpts) (common.Address, error)
	PaymentToken(opts *bind.CallOpts) (common.Address, error)
}

// isBlacklistedABI is the blacklist view of Circle's FiatToken (USDC). It stays
// out of erc20.abi, which binds the standard ERC-20 surface that any payment
// token has (docs/DECISIONS.md, 2026-12-01).
var isBlacklistedABI = func() abi.ABI {
	parsed, err := abi.JSON(strings.NewReader(`[{"type":"function","name":"isBlacklisted","stateMutability":"view",
		"inputs":[{"name":"account","type":"address"}],"outputs":[{"name":"","type":"bool"}]}]`))
	if err != nil {
		panic(err)
	}
	return parsed
}()

// feeRecipientCheck alerts when the payment token blacklists the Gateway's fee
// recipient. The Gateway pays the fee to that address inside each paid join and
// each PRO purchase, so a blacklisted recipient reverts all of them. The player
// sends those transactions from the browser, so no other alert sees the
// reverts (docs/DECISIONS.md, 2026-12-01).
type feeRecipientCheck struct {
	gateway feeRecipientViews
	token   ethereum.ContractCaller
	alert   alertFunc

	// unsupportedLogged keeps a token with no isBlacklisted view, such as the
	// local stack's MockFiatToken, to one log line per process.
	unsupportedLogged atomic.Bool
}

// run logs at Info and alerts through the seam, as checkSignerHealth does. It
// returns an error only when it cannot read the answer.
func (c *feeRecipientCheck) run(ctx context.Context) error {
	opts := &bind.CallOpts{Context: ctx}
	recipient, err := c.gateway.FeeRecipient(opts)
	if err != nil {
		return feeRecipientReadError("read the Gateway's fee recipient", err)
	}
	token, err := c.gateway.PaymentToken(opts)
	if err != nil {
		return feeRecipientReadError("read the Gateway's payment token", err)
	}
	blacklisted, supported, err := readIsBlacklisted(ctx, c.token, token, recipient)
	if err != nil {
		return feeRecipientReadError(fmt.Sprintf("read isBlacklisted(%s) on payment token %s", recipient.Hex(), token.Hex()), err)
	}
	if !supported {
		if !c.unsupportedLogged.Swap(true) {
			logf("fee recipient: payment token %s has no isBlacklisted view, so the blacklist check does not apply\n", token.Hex())
		}
		return nil
	}
	if !blacklisted {
		logf("fee recipient: %s is not blacklisted by payment token %s\n", recipient.Hex(), token.Hex())
		return nil
	}
	msg := fmt.Sprintf("fee recipient %s is blacklisted by payment token %s: every paid join and every PRO purchase reverts for every player. "+
		"Fix: call setFeeRecipient on the Gateway from the admin Safe with an address that is not blacklisted (docs/SAFE_OPERATIONS.md)",
		recipient.Hex(), token.Hex())
	logf("%s\n", msg)
	// One Sentry issue, whatever the addresses; provision.sh pages on the tag.
	c.alert(ctx, msg, []string{"fee-recipient-blacklisted"},
		map[string]string{"logger": "fee-recipient", feeRecipientTag: feeRecipientBlacklisted})
	return nil
}

func feeRecipientReadError(what string, err error) error {
	logErrorf("ERROR: fee recipient: %s: %v\n", what, err)
	return fmt.Errorf("fee recipient: %s: %w", what, err)
}

// readIsBlacklisted reports supported=false when the token has no
// isBlacklisted view: the call reverts, or answers something other than one
// ABI bool. An address with no code answers empty, so it is unsupported too.
func readIsBlacklisted(ctx context.Context, caller ethereum.ContractCaller, token, account common.Address) (blacklisted, supported bool, err error) {
	data, err := isBlacklistedABI.Pack("isBlacklisted", account)
	if err != nil {
		return false, false, err
	}
	out, err := caller.CallContract(ctx, ethereum.CallMsg{To: &token, Data: data}, nil)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "execution reverted") {
			return false, false, nil
		}
		return false, false, err
	}
	values, err := isBlacklistedABI.Unpack("isBlacklisted", out)
	if err != nil || len(values) != 1 {
		return false, false, nil
	}
	answer, ok := values[0].(bool)
	return answer, ok, nil
}
