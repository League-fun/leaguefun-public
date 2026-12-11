package signerhealth

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

var thresholds = Thresholds{Warn: 50, Critical: 10}

func TestRunwayFallsAsTheGasPriceRises(t *testing.T) {
	balance := big.NewInt(1_000_000_000_000_000_000) // 1 ETH
	previous := uint64(Unbounded)
	for _, gwei := range []int64{1, 2, 5, 10, 50} {
		report := Assess(balance, big.NewInt(gwei*1_000_000_000), thresholds)
		if report.Min >= previous {
			t.Fatalf("runway at %d gwei = %d, want below %d", gwei, report.Min, previous)
		}
		previous = report.Min
	}
}

func TestRunwayIsTheSmallestOperation(t *testing.T) {
	report := Assess(big.NewInt(1_000_000_000_000_000), big.NewInt(1_000_000_000), thresholds)
	if want := Covers(report.Balance, FeeCap(report.GasPrice), Distribute.Gas); report.Min != want {
		t.Fatalf("min = %d, want the distribute runway %d", report.Min, want)
	}
	if len(report.Runways) != len(Operations) {
		t.Fatalf("runways = %d, want %d", len(report.Runways), len(Operations))
	}
}

// The 2026-09-10 test box signer: 465,300,601,075 wei covered 77,550 gas.
func TestTheIncidentBalanceIsCritical(t *testing.T) {
	balance := big.NewInt(465_300_601_075)
	gasPrice := new(big.Int).Quo(balance, big.NewInt(77_550))
	report := Assess(balance, gasPrice, thresholds)
	if report.Min != 0 || report.Level != Critical {
		t.Fatalf("incident report = %d %s, want 0 critical", report.Min, report.Level)
	}
}

func TestCoversEdges(t *testing.T) {
	for _, tc := range []struct {
		name              string
		balance, gasPrice int64
		gas               uint64
		want              uint64
	}{
		{"zero balance", 0, 1, 100, 0},
		{"zero gas price", 1, 0, 100, Unbounded},
		{"zero gas", 1, 1, 0, Unbounded},
		{"exact fit", 300, 1, 100, 3},
		{"floor", 299, 1, 100, 2},
		{"one short", 99, 1, 100, 0},
	} {
		if got := Covers(big.NewInt(tc.balance), big.NewInt(tc.gasPrice), tc.gas); got != tc.want {
			t.Errorf("%s: Covers = %d, want %d", tc.name, got, tc.want)
		}
	}
	huge := new(big.Int).Lsh(big.NewInt(1), 200)
	if got := Covers(huge, big.NewInt(1), 1); got != Unbounded {
		t.Errorf("a runway past uint64 = %d, want Unbounded", got)
	}
}

func TestThresholds(t *testing.T) {
	for runway, want := range map[uint64]Level{0: Critical, 9: Critical, 10: Warn, 49: Warn, 50: OK, Unbounded: OK} {
		if got := thresholds.Level(runway); got != want {
			t.Errorf("Level(%d) = %s, want %s", runway, got, want)
		}
	}
}

type fakeReader struct {
	balance, gasPrice *big.Int
	err               error
}

func (f fakeReader) BalanceAt(context.Context, common.Address, *big.Int) (*big.Int, error) {
	return f.balance, f.err
}

func (f fakeReader) SuggestGasPrice(context.Context) (*big.Int, error) { return f.gasPrice, f.err }

var signer = common.HexToAddress("0x57EE9d4a6ED17B2817C686917089948363F00138")

// The raw RPC text sent an engineer looking for a bad gas limit (issue #244).
func TestExplainNamesTheSignerAndTheFunding(t *testing.T) {
	reader := fakeReader{balance: big.NewInt(465_300_601_075), gasPrice: big.NewInt(6_000_000)}
	for _, raw := range []string{
		"out of gas: gas required exceeds: 77550",
		"gas required exceeds allowance (77550)",
		"insufficient funds for gas * price + value: have 1 want 2",
	} {
		rpc := errors.New(raw)
		err := Explain(context.Background(), reader, signer, CreateLeague, rpc)
		msg := err.Error()
		if !strings.HasPrefix(msg, "signer "+signer.Hex()+" needs funding") {
			t.Fatalf("%q explained as %q, want it to lead with the signer and the funding", raw, msg)
		}
		for _, fact := range []string{"465300601075 wei", "6000000 wei", "createLeague needs about 129305 gas"} {
			if !strings.Contains(msg, fact) {
				t.Errorf("%q explained as %q, want it to contain %q", raw, msg, fact)
			}
		}
		if strings.Contains(raw, "77550") && !strings.Contains(msg, "allows 77550 gas") {
			t.Errorf("%q explained as %q, want the allowance", raw, msg)
		}
		if !errors.Is(err, rpc) {
			t.Errorf("%q: the explanation does not wrap the RPC error", raw)
		}
	}
}

// A legacy distribute near the loop limit runs out of gas at the block gas
// limit with a funded signer. That is the call's fault, not the balance's.
func TestExplainKeepsAGasLimitFailureOfAFundedSigner(t *testing.T) {
	funded := fakeReader{balance: big.NewInt(1_000_000_000_000_000_000), gasPrice: big.NewInt(6_000_000)}
	rpc := errors.New("gas required exceeds allowance (30000000)")
	if err := Explain(context.Background(), funded, signer, Distribute, rpc); err != rpc {
		t.Fatalf("a funded gas-limit failure = %v, want it unchanged", err)
	}
}

func TestExplainKeepsOtherErrors(t *testing.T) {
	rpc := errors.New("execution reverted: custom error 0x756688fe")
	if err := Explain(context.Background(), fakeReader{}, signer, CreateLeague, rpc); err != rpc {
		t.Fatalf("a revert = %v, want it unchanged", err)
	}
	if err := Explain(context.Background(), fakeReader{}, signer, CreateLeague, nil); err != nil {
		t.Fatalf("nil = %v, want nil", err)
	}
}

func TestExplainSurvivesAFailedRead(t *testing.T) {
	rpc := errors.New("insufficient funds for gas * price + value")
	err := Explain(context.Background(), fakeReader{err: errors.New("rpc down")}, signer, Distribute, rpc)
	if msg := err.Error(); !strings.Contains(msg, "needs funding: it holds unavailable") || !strings.Contains(msg, rpc.Error()) {
		t.Fatalf("explained as %q, want the funding message and the RPC error", msg)
	}
}

func TestReadAssessesTheLiveFigures(t *testing.T) {
	report, err := Read(context.Background(), fakeReader{balance: big.NewInt(0), gasPrice: big.NewInt(1)}, signer, thresholds)
	if err != nil || report.Level != Critical {
		t.Fatalf("Read = %+v, %v, want critical", report, err)
	}
	if _, err := Read(context.Background(), fakeReader{err: errors.New("rpc down")}, signer, thresholds); err == nil {
		t.Fatal("a failed read returned no error")
	}
}
