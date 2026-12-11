// Package signerhealth turns the Base signer's balance into a runway: the
// number of transactions it can still pay for at the live gas price.
//
// An empty signer stops every league creation and every payout in one wave,
// with no gradual warning (issue #244). A count of operations reads as an
// emergency; a balance in ether does not.
package signerhealth

import (
	"context"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// Operation is one transaction the backend signer sends, with the gas it uses.
type Operation struct {
	Name string
	Gas  uint64
}

var (
	// CreateLeague is the seeded create, the larger of the two mainnet gasUsed figures in issue #244.
	CreateLeague = Operation{Name: "createLeague", Gas: 129_305}
	// PublishSettlement is 88,829 execution gas (test_gas_publishSettlement in packages/contracts/test/GatewayGas.t.sol) plus the 21,000 base cost.
	// Calldata adds a little more; the fee cap's margin covers it, here and below.
	PublishSettlement = Operation{Name: "publishSettlement", Gas: 109_829}
	// Distribute is the legacy payout: 291,244 for 10 winners (packages/contracts/docs/OPS.md) plus the 21,000 base cost.
	// A payout to more winners costs more, so the thresholds carry that margin.
	Distribute = Operation{Name: "distribute", Gas: 312_244}
	// SponsorLeague is the first top-up of a league: 82,641 (packages/contracts/docs/OPS.md) plus the 21,000 base cost.
	SponsorLeague = Operation{Name: "sponsorLeague", Gas: 103_641}
	// Approve is an upper bound, not a measurement: an ERC-20 approve that writes a fresh allowance slot.
	Approve = Operation{Name: "approve", Gas: 60_000}
)

// Operations is every transaction the scheduler signer sends. Any one of them
// failing is an outage, so the runway is the smallest of theirs. The admin
// sponsorship's two sends cost less than Distribute, so they cannot lower it.
var Operations = []Operation{CreateLeague, PublishSettlement, Distribute}

// Unbounded is the runway at a zero gas price, where no balance runs out.
const Unbounded = math.MaxUint64

// FeeCapFactor budgets each send at twice the suggested gas price. bind sends
// EIP-1559 with a fee cap near 2x the base fee, and the node refuses a send
// the balance cannot cover at that cap. The runway leaves out Base's L1 data
// fee, so the thresholds carry the margin for it.
const FeeCapFactor = 2

// FeeCap is the per-gas price a runway budgets at.
func FeeCap(gasPrice *big.Int) *big.Int {
	return new(big.Int).Mul(gasPrice, big.NewInt(FeeCapFactor))
}

// Level is the alert level of a runway.
type Level string

const (
	OK       Level = "ok"
	Warn     Level = "warn"
	Critical Level = "critical"
)

// Thresholds are runways in operations, not wei: a fixed wei threshold goes
// wrong when the gas price moves.
type Thresholds struct {
	// Warn is the runway below which the level is Warn.
	Warn uint64
	// Critical is the runway below which the level is Critical.
	Critical uint64
}

// Level grades a runway against the thresholds.
func (t Thresholds) Level(runway uint64) Level {
	switch {
	case runway < t.Critical:
		return Critical
	case runway < t.Warn:
		return Warn
	default:
		return OK
	}
}

// Runway is how many more times the signer can pay for one operation.
type Runway struct {
	Operation Operation
	Count     uint64
}

// Report is the signer's health at one balance and one gas price.
type Report struct {
	Balance  *big.Int
	GasPrice *big.Int
	Runways  []Runway
	// Min is the smallest runway in Runways.
	Min   uint64
	Level Level
}

// Covers returns floor(balance / (gasPrice * gas)), saturated at Unbounded.
func Covers(balance, gasPrice *big.Int, gas uint64) uint64 {
	if balance.Sign() <= 0 {
		return 0
	}
	cost := new(big.Int).Mul(gasPrice, new(big.Int).SetUint64(gas))
	if cost.Sign() <= 0 {
		return Unbounded
	}
	count := new(big.Int).Quo(balance, cost)
	if !count.IsUint64() {
		return Unbounded
	}
	return count.Uint64()
}

// Assess computes the runway of every operation at the fee cap and grades the smallest.
func Assess(balance, gasPrice *big.Int, t Thresholds) Report {
	report := Report{Balance: balance, GasPrice: gasPrice, Min: Unbounded}
	feeCap := FeeCap(gasPrice)
	for _, op := range Operations {
		count := Covers(balance, feeCap, op.Gas)
		report.Runways = append(report.Runways, Runway{Operation: op, Count: count})
		report.Min = min(report.Min, count)
	}
	report.Level = t.Level(report.Min)
	return report
}

// Reader is the part of an Ethereum client a health read uses.
type Reader interface {
	BalanceAt(ctx context.Context, account common.Address, blockNumber *big.Int) (*big.Int, error)
	SuggestGasPrice(ctx context.Context) (*big.Int, error)
}

// Read assesses signer at the latest balance and the node's gas price.
func Read(ctx context.Context, r Reader, signer common.Address, t Thresholds) (Report, error) {
	balance, err := r.BalanceAt(ctx, signer, nil)
	if err != nil {
		return Report{}, fmt.Errorf("read the balance of signer %s: %w", signer.Hex(), err)
	}
	gasPrice, err := r.SuggestGasPrice(ctx)
	if err != nil {
		return Report{}, fmt.Errorf("read the gas price: %w", err)
	}
	return Assess(balance, gasPrice, t), nil
}

// allowancePattern finds the gas the node allows, as go-ethereum renders it:
// "gas required exceeds allowance (77550)" or "gas required exceeds: 77550".
var allowancePattern = regexp.MustCompile(`gas required exceeds\D*(\d+)`)

// isFunding reports whether a node refused a send because the signer cannot pay.
// "gas required exceeds" is the estimate's form: the node caps the gas at
// balance / gasPrice, so an engineer reads it as a bad gas limit (issue #244).
func isFunding(err error) bool {
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "insufficient funds") || strings.Contains(msg, "gas required exceeds")
}

// Explain returns err unchanged unless the node refused the send because the
// signer cannot pay. Then it returns an error that names the signer, its
// balance, the gas price, and the gas, and says the signer needs funding. A
// failed read is named in the message and never hides err.
func Explain(ctx context.Context, r Reader, signer common.Address, op Operation, err error) error {
	if err == nil || !isFunding(err) {
		return err
	}
	balanceWei, berr := r.BalanceAt(ctx, signer, nil)
	gasPriceWei, gerr := r.SuggestGasPrice(ctx)
	// The estimator says "gas required exceeds" for any call that runs out of
	// gas, at the block gas limit too. A balance that covers the operation
	// means the cause is the call, not the signer.
	if berr == nil && gerr == nil && !strings.Contains(strings.ToLower(err.Error()), "insufficient funds") &&
		Covers(balanceWei, FeeCap(gasPriceWei), op.Gas) > 0 {
		return err
	}
	balance, gasPrice := "unavailable", "unavailable"
	if berr == nil {
		balance = balanceWei.String() + " wei"
	}
	if gerr == nil {
		gasPrice = gasPriceWei.String() + " wei"
	}
	allowance := ""
	if m := allowancePattern.FindStringSubmatch(err.Error()); m != nil {
		allowance = fmt.Sprintf(", the node allows %s gas at that balance", m[1])
	}
	// The node's text stays at the end for the exact figures it carries.
	return fmt.Errorf("signer %s needs funding: it holds %s, the gas price is %s%s, and %s needs about %d gas; the node said: %w",
		signer.Hex(), balance, gasPrice, allowance, op.Name, op.Gas, err)
}
