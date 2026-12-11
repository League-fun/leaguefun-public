package handlers

// Internal test: isMissingSelector is unexported, and its whole job is to
// classify a string that only this package sees.
//
// An external test would need an exported hook, and a hook exists to be called
// by one test — this is the case the two-test-package rule is for.

import (
	"errors"
	"fmt"
	"testing"
)

// Only a Gateway that does not carry sponsorLeague answers 501. A Gateway that
// carries it and refuses the call must say why.
//
// Every real refusal is a custom error, and a node renders those as
// "execution reverted" plus opaque hex — the error NAME never reaches the wire,
// which is what `leagues_nonce_test.go` already pins for InvalidNonce. So an
// exclusion list of names never matches, and the first version of this
// classifier sent almost every revert to 501: a league that ended between the
// panel render and the click told the operator to wait for a contract upgrade.
func TestIsMissingSelector_OnlyAnEmptyRevertMeansNotDeployed(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"no revert data at all", errors.New("execution reverted"), true},
		{"no revert data, trailing colon", errors.New("execution reverted: "), true},
		{
			"a custom error, as a node actually renders one",
			errors.New("execution reverted: custom error 0x756688fe"),
			false,
		},
		{"a decoded custom error", errors.New("execution reverted: LeagueNotSponsorable"), false},
		{"a string reason", errors.New("execution reverted: Pausable: paused"), false},
		{"not a revert", errors.New("dial tcp: connection refused"), false},
		{"no balance", errors.New("insufficient funds for gas * price + value"), false},
		{"nil", nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isMissingSelector(tc.err); got != tc.want {
				t.Fatalf("isMissingSelector(%v) = %t, want %t", tc.err, got, tc.want)
			}
		})
	}
}

// The scale the endpoint sends in. A sub-dollar sponsorship must survive it.
func TestSponsorAtomic_CentsToAtomicUnits(t *testing.T) {
	cases := []struct {
		cents    uint
		decimals uint8
		want     string
	}{
		{2500, 6, "25000000"},
		{100, 6, "1000000"},
		{50, 6, "500000"},   // half a dollar
		{199, 6, "1990000"}, // not 1.00
		{1, 6, "10000"},     // one cent
		{2000, 18, "20000000000000000000"},
	}
	for _, c := range cases {
		if got := sponsorAtomic(c.cents, c.decimals).String(); got != c.want {
			t.Errorf("sponsorAtomic(%d, %d) = %s, want %s", c.cents, c.decimals, got, c.want)
		}
	}
}

// A reverted sponsorship must NOT be reported as "sent, do not send it again".
//
// The 202 path exists for a transaction that may still be in the mempool. A
// status-0 receipt is proof the transfer did not happen, so telling the operator
// to leave it alone leaves the league short forever — the opposite of the
// double-pay this endpoint is otherwise protecting against.
func TestSponsorMayStillMine_ARevertIsSettledAndATimeoutIsNot(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{"no error", nil, false},
		{"reverted", fmt.Errorf("tx 0xabc: %w", errSponsorReverted), false},
		{"reverted, wrapped twice", fmt.Errorf("sponsorLeague: %w",
			fmt.Errorf("tx 0xabc: %w", errSponsorReverted)), false},
		{"wait timed out", errors.New("wait for 0xabc: context deadline exceeded"), true},
		{"connection dropped mid-wait", errors.New("wait for 0xabc: EOF"), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sponsorMayStillMine(tc.err); got != tc.want {
				t.Fatalf("sponsorMayStillMine(%v) = %t, want %t", tc.err, got, tc.want)
			}
		})
	}
}
