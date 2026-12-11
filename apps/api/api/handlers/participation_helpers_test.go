package handlers

import "math/big"

// sumAtomicHelperForTest sums atomic-units strings using *big.Int for
// invariant assertions in participation_test.go. Test-only.
func sumAtomicHelperForTest(atomicStrs []string) string {
	sum := new(big.Int)
	for _, s := range atomicStrs {
		n, ok := new(big.Int).SetString(s, 10)
		if !ok {
			return "PARSE_ERROR:" + s
		}
		sum.Add(sum, n)
	}
	return sum.String()
}
