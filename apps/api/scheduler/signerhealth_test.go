package main

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

type signerReaderFake struct{ balance, gasPrice *big.Int }

func (f signerReaderFake) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return f.balance, nil
}

func (f signerReaderFake) SuggestGasPrice(context.Context) (*big.Int, error) { return f.gasPrice, nil }

type capturedAlert struct {
	msg         string
	fingerprint []string
	tags        map[string]string
}

func TestCheckSignerHealthAlertsPerLevel(t *testing.T) {
	signer := common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138")
	thresholds := signerhealth.Thresholds{Warn: 50, Critical: 10}
	gasPrice := big.NewInt(1_000_000_000)
	perOp := new(big.Int).Mul(signerhealth.FeeCap(gasPrice), new(big.Int).SetUint64(signerhealth.Distribute.Gas))
	for _, tc := range []struct {
		name  string
		runs  int64
		level string
	}{
		{"healthy", 100, ""},
		{"low", 20, "warn"},
		{"empty", 0, "critical"},
	} {
		var alerts []capturedAlert
		alert := func(_ context.Context, msg string, fingerprint []string, tags map[string]string) {
			alerts = append(alerts, capturedAlert{msg, fingerprint, tags})
		}
		balance := new(big.Int).Mul(perOp, big.NewInt(tc.runs))
		// A low runway alerts but is not a failed run.
		if err := checkSignerHealth(context.Background(), signerReaderFake{balance, gasPrice}, signer, thresholds, alert); err != nil {
			t.Fatalf("%s: checkSignerHealth returned %v, want nil", tc.name, err)
		}

		if tc.level == "" {
			if len(alerts) != 0 {
				t.Fatalf("%s: alerted %v, want none", tc.name, alerts)
			}
			continue
		}
		if len(alerts) != 1 {
			t.Fatalf("%s: %d alerts, want 1", tc.name, len(alerts))
		}
		got := alerts[0]
		if strings.Join(got.fingerprint, "/") != "signer-health/"+tc.level || got.tags["signer_level"] != tc.level {
			t.Errorf("%s: fingerprint %v tags %v, want level %s", tc.name, got.fingerprint, got.tags, tc.level)
		}
		for _, fact := range []string{signer.Hex(), balance.String() + " wei", gasPrice.String() + " wei", "fund the signer"} {
			if !strings.Contains(got.msg, fact) {
				t.Errorf("%s: alert %q, want it to contain %q", tc.name, got.msg, fact)
			}
		}
	}
}

type failingSignerReader struct{ err error }

func (f failingSignerReader) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return nil, f.err
}

func (f failingSignerReader) SuggestGasPrice(context.Context) (*big.Int, error) { return nil, f.err }

// A failed read returns its error, so the signer-health cron monitor records a
// failed run.
func TestCheckSignerHealth_ReadFailureReturnsTheError(t *testing.T) {
	rpcErr := errors.New("429 Too Many Requests")
	alert := func(context.Context, string, []string, map[string]string) {
		t.Fatal("a failed read must not alert on the runway")
	}
	err := checkSignerHealth(context.Background(), failingSignerReader{rpcErr},
		common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138"), signerhealth.Thresholds{Warn: 50, Critical: 10}, alert)
	if !errors.Is(err, rpcErr) {
		t.Fatalf("checkSignerHealth returned %v; want an error that wraps the RPC error", err)
	}
}

// The incident's raw RPC string sent an engineer looking for a bad gas limit
// (issue #244). A refused create must name the signer and the funding.
func TestCreateOneTier_AFundingRefusalNamesTheSigner(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{
		startNonce: 5, failBroadcastOn: 1,
		broadcastErr: errors.New("out of gas: gas required exceeds: 77550"),
		balance:      big.NewInt(465_300_601_075), gasPrice: big.NewInt(6_000_000),
	}
	st := newNonceFakeStore()

	err := scheduleTiers(context.Background(), st, vs, auth, chain, engineMints(1))
	if err == nil {
		t.Fatal("scheduleTiers reported success on a refused broadcast")
	}
	if len(st.fireRepo.outcomes) != 1 || st.fireRepo.outcomes[0].status != models.FireFailed {
		t.Fatalf("outcomes = %+v, want one failed fire", st.fireRepo.outcomes)
	}
	reason := st.fireRepo.outcomes[0].reason
	for _, fact := range []string{auth.From.Hex() + " needs funding", "465300601075 wei", "6000000 wei"} {
		if !strings.Contains(reason, fact) {
			t.Errorf("fire reason %q, want it to contain %q", reason, fact)
		}
	}
}

func TestSendSettlementTx_AFundingRefusalNamesTheSigner(t *testing.T) {
	signer := &settlementSenderFake{confirmed: 4, pending: 4, balance: big.NewInt(1), gasPrice: big.NewInt(2)}
	from := common.Address{1}
	send := func() (*types.Transaction, error) {
		return nil, errors.New("insufficient funds for gas * price + value")
	}
	_, err := sendSettlementTx(context.Background(), signer, from, signerhealth.Distribute, settlementReceiptTimeout, send)
	if err == nil || !strings.HasPrefix(err.Error(), "signer "+from.Hex()+" needs funding: it holds 1 wei, the gas price is 2 wei") {
		t.Fatalf("a refused distribute = %v, want the funding explanation", err)
	}
}
