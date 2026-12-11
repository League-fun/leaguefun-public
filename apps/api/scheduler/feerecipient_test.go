package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
)

var (
	// The Base mainnet fee recipient and USDC on 2026-12-01.
	testFeeRecipient = common.HexToAddress("0xdefe181ace7738005100aaf92d347aed557310a8")
	testPaymentToken = common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
)

type feeRecipientGatewayFake struct{ recipientErr, tokenErr error }

func (f feeRecipientGatewayFake) FeeRecipient(*bind.CallOpts) (common.Address, error) {
	return testFeeRecipient, f.recipientErr
}

func (f feeRecipientGatewayFake) PaymentToken(*bind.CallOpts) (common.Address, error) {
	return testPaymentToken, f.tokenErr
}

// tokenCallerFake answers every eth_call with out or err, and records the last
// call so a test can check the selector, the argument and the target.
type tokenCallerFake struct {
	out  []byte
	err  error
	last ethereum.CallMsg
}

func (f *tokenCallerFake) CallContract(_ context.Context, msg ethereum.CallMsg, _ *big.Int) ([]byte, error) {
	f.last = msg
	return f.out, f.err
}

func abiBool(v bool) []byte {
	out := make([]byte, 32)
	if v {
		out[31] = 1
	}
	return out
}

func TestFeeRecipientCheck(t *testing.T) {
	rpcErr := errors.New("429 Too Many Requests")
	for _, tc := range []struct {
		name       string
		gateway    feeRecipientGatewayFake
		caller     *tokenCallerFake
		wantAlert  bool
		wantErr    error
		wantInfo   string
		wantErrLog bool
	}{
		{name: "not blacklisted", caller: &tokenCallerFake{out: abiBool(false)}, wantInfo: "is not blacklisted"},
		{name: "blacklisted", caller: &tokenCallerFake{out: abiBool(true)}, wantAlert: true, wantInfo: "is blacklisted"},
		{name: "fee recipient read fails", gateway: feeRecipientGatewayFake{recipientErr: rpcErr}, caller: &tokenCallerFake{out: abiBool(true)}, wantErr: rpcErr, wantErrLog: true},
		{name: "payment token read fails", gateway: feeRecipientGatewayFake{tokenErr: rpcErr}, caller: &tokenCallerFake{out: abiBool(true)}, wantErr: rpcErr, wantErrLog: true},
		{name: "isBlacklisted read fails", caller: &tokenCallerFake{err: rpcErr}, wantErr: rpcErr, wantErrLog: true},
		// The local stack's MockFiatToken has no isBlacklisted view and reverts.
		{name: "token reverts", caller: &tokenCallerFake{err: errors.New("execution reverted")}, wantInfo: "has no isBlacklisted view"},
		// A token address with no code answers empty.
		{name: "token answers empty", caller: &tokenCallerFake{out: []byte{}}, wantInfo: "has no isBlacklisted view"},
		{name: "token answers a non-bool", caller: &tokenCallerFake{out: bytes.Repeat([]byte{0xff}, 32)}, wantInfo: "has no isBlacklisted view"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logs := captureSchedulerLogs(t)
			var alerts []capturedAlert
			check := &feeRecipientCheck{gateway: tc.gateway, token: tc.caller,
				alert: func(_ context.Context, msg string, fingerprint []string, tags map[string]string) {
					alerts = append(alerts, capturedAlert{msg, fingerprint, tags})
				}}

			err := check.run(context.Background())
			if tc.wantErr == nil && err != nil {
				t.Fatalf("run returned %v, want nil", err)
			}
			if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
				t.Fatalf("run returned %v, want an error that wraps %v", err, tc.wantErr)
			}

			var errorLogs, infoLogs []string
			for _, l := range logs() {
				if l.level == slog.LevelError {
					errorLogs = append(errorLogs, l.msg)
				} else {
					infoLogs = append(infoLogs, l.msg)
				}
			}
			// An alert logs at Info: the Error forwarder would add a second Sentry event.
			if tc.wantErrLog != (len(errorLogs) == 1) || len(errorLogs) > 1 {
				t.Errorf("error logs %q, want one: %v", errorLogs, tc.wantErrLog)
			}
			if tc.wantInfo != "" && (len(infoLogs) != 1 || !strings.Contains(infoLogs[0], tc.wantInfo)) {
				t.Errorf("info logs %q, want one that contains %q", infoLogs, tc.wantInfo)
			}

			if !tc.wantAlert {
				if len(alerts) != 0 {
					t.Fatalf("alerted %v, want none", alerts)
				}
				return
			}
			if len(alerts) != 1 {
				t.Fatalf("%d alerts, want 1", len(alerts))
			}
			got := alerts[0]
			if strings.Join(got.fingerprint, "/") != "fee-recipient-blacklisted" {
				t.Errorf("fingerprint %v, want fee-recipient-blacklisted", got.fingerprint)
			}
			if got.tags[feeRecipientTag] != feeRecipientBlacklisted || got.tags["logger"] != "fee-recipient" {
				t.Errorf("tags %v", got.tags)
			}
			for _, fact := range []string{testFeeRecipient.Hex(), testPaymentToken.Hex(), "every paid join and every PRO purchase reverts",
				"setFeeRecipient", "admin Safe", "docs/SAFE_OPERATIONS.md"} {
				if !strings.Contains(got.msg, fact) {
					t.Errorf("alert %q, want it to contain %q", got.msg, fact)
				}
			}
		})
	}
}

// The check asks the Gateway's payment token about the Gateway's fee
// recipient, with FiatToken's isBlacklisted(address) selector.
func TestFeeRecipientCheck_AsksThePaymentTokenAboutTheFeeRecipient(t *testing.T) {
	captureSchedulerLogs(t)
	caller := &tokenCallerFake{out: abiBool(false)}
	check := &feeRecipientCheck{gateway: feeRecipientGatewayFake{}, token: caller,
		alert: func(context.Context, string, []string, map[string]string) {}}
	if err := check.run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if caller.last.To == nil || *caller.last.To != testPaymentToken {
		t.Fatalf("called %v, want the payment token %s", caller.last.To, testPaymentToken.Hex())
	}
	want := append(common.FromHex("0xfe575a87"), common.LeftPadBytes(testFeeRecipient.Bytes(), 32)...)
	if !bytes.Equal(caller.last.Data, want) {
		t.Fatalf("calldata %x, want %x", caller.last.Data, want)
	}
}

// A token with no isBlacklisted view logs one line per process, not one every
// 5 minutes, and still asks on every pass.
func TestFeeRecipientCheck_UnsupportedTokenLogsOnce(t *testing.T) {
	logs := captureSchedulerLogs(t)
	caller := &tokenCallerFake{err: errors.New("execution reverted")}
	check := &feeRecipientCheck{gateway: feeRecipientGatewayFake{}, token: caller,
		alert: func(context.Context, string, []string, map[string]string) {
			t.Fatal("an unsupported token must not alert")
		}}
	for range 3 {
		caller.last = ethereum.CallMsg{}
		if err := check.run(context.Background()); err != nil {
			t.Fatalf("run returned %v, want nil", err)
		}
		if caller.last.To == nil {
			t.Fatal("a pass skipped the isBlacklisted call")
		}
	}
	if got := matching(logs(), "fee recipient: payment token"); len(got) != 1 {
		t.Fatalf("unsupported lines %q, want 1", got)
	}

	// The token starts to answer: the check reports again.
	caller.err, caller.out = nil, abiBool(false)
	if err := check.run(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := matching(logs(), "fee recipient: "+testFeeRecipient.Hex()); len(got) != 1 {
		t.Fatalf("lines after the token answers %q, want 1", got)
	}
}
