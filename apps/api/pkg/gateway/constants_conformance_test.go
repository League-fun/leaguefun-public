package gateway_test

// The Go mirrors of Gateway.sol's money constants, pinned against the .sol AS
// TEXT.
//
// WHY THIS EXISTS. OWNER_FEE_BPS is declared once in Gateway.sol and hand-copied
// six more times across four languages — twice into the Solidity invariant
// suite, twice into Go (pkg/distribution and pkg/referral, deliberately not
// collapsed: pkg/referral is stdlib-only), once into the Deno e2e suite, and
// once into TypeScript (packages/core/src/money.ts, module-private, feeding
// the league-card pool estimate fallback).
// A copy that is only asserted against a literal typed into its own test
// proves the constant equals itself and nothing about the contract, so a fee
// change in Gateway.sol would leave every such test green while the backend
// computed the wrong prize pool and the wrong referral credit — on a live
// mainnet proxy.
//
// WHY TEXT, AND WHAT THAT IS WORTH. These are `public constant`, so on a live
// chain there is a getter — which is what the Solidity and Deno mirrors now use.
// A Go unit test has no chain, and abigen does not emit constant values (only
// the calling code for their getters), so reading the source is the only guard
// available here. It is a weak pin and worth naming as such: a rename fails
// loudly, which is the point, but a change of representation (`5e2`, an
// expression, a move to an inherited contract) would slip past. That is
// acceptable because the failure it is built for is the likely one — somebody
// edits the number.
//
// Nothing under packages/contracts/ is imported as a module; the source is read
// as raw text. The path is resolved by walking up to the repo root rather than
// counting `../`, so moving this file cannot silently turn the check into a
// skip.

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
)

// repoRoot walks up from the test's working directory until it finds the
// marker that only the repo root carries. Returns "" when it runs out of
// parents, which the caller turns into a hard failure — a conformance check
// that cannot find its subject must never pass quietly.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "pnpm-workspace.yaml")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not find repo root (no pnpm-workspace.yaml in any parent of the test's working directory)")
		}
		dir = parent
	}
}

// solConstant extracts `uint256 public constant NAME = <digits>;` from the
// Gateway source. A missing or unparseable declaration is a hard failure, not a
// skip: the whole value of this test is that it cannot pass without having read
// the contract.
func solConstant(t *testing.T, source, name string) uint64 {
	t.Helper()
	re := regexp.MustCompile(`uint256\s+public\s+constant\s+` + regexp.QuoteMeta(name) + `\s*=\s*(\d+)\s*;`)
	m := re.FindStringSubmatch(source)
	if m == nil {
		t.Fatalf("Gateway.sol: no `uint256 public constant %s = <digits>;` found. "+
			"If the declaration was renamed, moved to an inherited contract, or rewritten as an "+
			"expression, this test must be updated to follow it — do not delete it, the Go mirrors "+
			"below are unguarded without it.", name)
	}
	v, err := strconv.ParseUint(m[1], 10, 64)
	if err != nil {
		t.Fatalf("Gateway.sol: %s = %q is not a uint64: %v", name, m[1], err)
	}
	return v
}

func gatewaySource(t *testing.T) string {
	t.Helper()
	path := filepath.Join(repoRoot(t), "packages", "contracts", "src", "Gateway.sol")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(raw)
}

// TestOwnerFeeBpsMirrorsGateway pins BOTH Go copies of the owner fee to the
// contract. Two packages hold the constant on purpose (see pkg/referral's own
// comment on why they are not collapsed), so both are checked here rather than
// one being trusted to imply the other.
func TestOwnerFeeBpsMirrorsGateway(t *testing.T) {
	want := solConstant(t, gatewaySource(t), "OWNER_FEE_BPS")

	if uint64(distribution.OwnerFeeBps) != want {
		t.Errorf("distribution.OwnerFeeBps = %d, but Gateway.sol OWNER_FEE_BPS = %d. "+
			"The prize pool is computed from this: a mismatch pays out the wrong amount on every league.",
			distribution.OwnerFeeBps, want)
	}
	if uint64(referral.OwnerFeeBps) != want {
		t.Errorf("referral.OwnerFeeBps = %d, but Gateway.sol OWNER_FEE_BPS = %d. "+
			"Referral credit is computed from this: a mismatch mirrors the wrong amount into "+
			"users.referral_earnings_pending, against an on-chain accrual that used the contract's value.",
			referral.OwnerFeeBps, want)
	}
}

// TestTotalBpsMirrorsGateway pins the denominator the same way. It is a
// separate test so a failure names which half drifted: the two are used
// together in every fee computation, and "fees are wrong" is a much worse
// report than "the denominator moved".
func TestTotalBpsMirrorsGateway(t *testing.T) {
	want := solConstant(t, gatewaySource(t), "TOTAL_BPS")

	// pkg/referral spells the denominator inline (`/ 10000`) rather than naming
	// it; pkg/distribution's FloorBps does the same. Checking the literal the
	// contract declares against the value both packages divide by keeps the
	// check honest without inventing a constant neither package has.
	const goTotalBps = 10000
	if goTotalBps != want {
		t.Errorf("Go divides basis points by %d, but Gateway.sol TOTAL_BPS = %d. "+
			"Every fee and split in pkg/distribution and pkg/referral is scaled by this.",
			goTotalBps, want)
	}
}

// TestMaxReferralBpsMirrorsGateway pins the cap the backend must not exceed
// when it signs a voucher. Unlike the two above this one has no Go constant to
// compare against — the ceiling lives in pkg/referral's split ladder, whose top
// tier must stay at or below it. A voucher over the cap is refused on chain, so
// drift here is a join that fails at the last step with the money already
// approved.
func TestMaxReferralBpsMirrorsGateway(t *testing.T) {
	cap := solConstant(t, gatewaySource(t), "MAX_REFERRAL_BPS")

	// The influencer rate is the highest the ladder can yield.
	got := referral.SplitBps(false, true, 0)
	if uint64(got) > cap {
		t.Errorf("referral.SplitBps tops out at %d bps, above Gateway.sol MAX_REFERRAL_BPS = %d. "+
			"The contract reverts a voucher above the cap, so this ships as a join that fails "+
			"on submit rather than as a rejected request.", got, cap)
	}
}
