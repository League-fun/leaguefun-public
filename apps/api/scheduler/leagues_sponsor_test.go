package main

import (
	"context"
	"errors"
	"math/big"
	"testing"
)

// These tests cover the sponsored-league seeding that production can't
// exercise deterministically: the per-batch allocable-pool tally across the
// SPONSORED leagues, the degrade-to-unseeded fallback when the treasury is short,
// and the exact atomic-unit seed bound into each createLeague voucher. They drive
// scheduleTiers against the fakeLeagueChain (see leagues_nonce_test.go), which
// records the voucher.InitialPrizepool carried by every broadcast. Sponsorship is
// PER-LEAGUE (config.LeagueDef.SponsorAmount), so each test builds defs with
// the amounts it wants rather than a single global.

// The seed is stated in CENTS, so a sub-dollar sponsorship survives the
// conversion. It used to take whole tokens, and 50 cents became 0.
func TestSponsorSeedAtomic(t *testing.T) {
	cases := []struct {
		cents    uint
		decimals uint8
		want     string
	}{
		{0, 6, "0"},           // unsponsored
		{5000, 6, "50000000"}, // 50.00 USDT @ 6 decimals
		{100, 6, "1000000"},
		{2000, 18, "20000000000000000000"}, // 18-decimal token
		// The cases the whole-token version got wrong.
		{50, 6, "500000"},   // half a dollar, not nothing
		{199, 6, "1990000"}, // 1.99, not 1.00
		{1, 6, "10000"},     // one cent
	}
	for _, c := range cases {
		got := sponsorSeedAtomic(c.cents, c.decimals)
		if got.String() != c.want {
			t.Errorf("sponsorSeedAtomic(%d, %d) = %s; want %s", c.cents, c.decimals, got.String(), c.want)
		}
	}
}

// withTokenDecimals sets the package-level TokenDecimals (normally wired from
// config via ApplySchedulerTuning) for the duration of a test and restores it
// after — scheduleTiers reads it to scale each league's whole-token sponsor
// amount into the atomic-unit seed.
func withTokenDecimals(t *testing.T, decimals uint8) {
	t.Helper()
	orig := TokenDecimals
	TokenDecimals = decimals
	t.Cleanup(func() { TokenDecimals = orig })
}

// sponsoredDefs builds league defs with the given per-league sponsor amounts (in
// whole tokens; 0 = unsponsored). Names/fees are synthetic and distinct.
func sponsoredMints(sponsors ...uint) []plannedMint {
	fees := make([]uint, len(sponsors))
	for i := range fees {
		fees[i] = 10
	}
	return mintsFrom(fees, sponsors)
}

func equalBigs(got []*big.Int, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i].String() != want[i] {
			return false
		}
	}
	return true
}

// The allocable pool covers two of three equally-sponsored leagues; the third
// must degrade to unseeded (seed 0) rather than aborting. Seed = 10 * 10^6 =
// 10_000_000 each; allocable 25_000_000 fits exactly two.
func TestScheduleTiers_SponsorSeedBudgetTally(t *testing.T) {
	withTokenDecimals(t, 6)
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 0, allocable: big.NewInt(25_000_000)}

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, sponsoredMints(10, 10, 10)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	want := []string{"10000000", "10000000", "0"}
	if !equalBigs(chain.broadcastSeeds, want) {
		t.Errorf("broadcast seeds = %v; want %v (tally must seed until the pool is short, then degrade to unseeded)", chain.broadcastSeeds, want)
	}
}

// A sufficient pool seeds every sponsored league.
func TestScheduleTiers_SponsorSeedAllTiers(t *testing.T) {
	withTokenDecimals(t, 6)
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 0, allocable: big.NewInt(1_000_000_000)}

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, sponsoredMints(10, 10, 10)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	want := []string{"10000000", "10000000", "10000000"}
	if !equalBigs(chain.broadcastSeeds, want) {
		t.Errorf("broadcast seeds = %v; want all seeded %v", chain.broadcastSeeds, want)
	}
}

// The flagship case: only ONE league in the wave is sponsored (e.g. "Free Money"),
// the rest are plain entry-fee leagues. Only the sponsored one gets a seed; the
// per-league amounts scale independently.
func TestScheduleTiers_SelectiveSponsorship(t *testing.T) {
	withTokenDecimals(t, 6)
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 0, allocable: big.NewInt(1_000_000_000)}

	// leagues: unsponsored, sponsored 5, unsponsored, sponsored 50.
	mints := mintsFrom([]uint{5, 5, 5, 0}, []uint{0, 5, 0, 50})

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, mints); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	want := []string{"0", "5000000", "0", "50000000"}
	if !equalBigs(chain.broadcastSeeds, want) {
		t.Errorf("broadcast seeds = %v; want %v (only sponsored leagues seed, each at its own amount)", chain.broadcastSeeds, want)
	}
}

// A failed allocable read must NOT block league creation: the wave is created
// unseeded (every seed 0) and the batch still succeeds.
func TestScheduleTiers_AllocableReadFailureDegradesUnseeded(t *testing.T) {
	withTokenDecimals(t, 6)
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 0, allocableErr: errors.New("rpc down")}

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, sponsoredMints(10, 10, 10)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v (a treasury read failure must degrade to unseeded, not abort)", err)
	}

	want := []string{"0", "0", "0"}
	if !equalBigs(chain.broadcastSeeds, want) {
		t.Errorf("broadcast seeds = %v; want all unseeded %v", chain.broadcastSeeds, want)
	}
}

// With no league sponsored (the default), no seed is ever bound and the allocable
// read is skipped entirely.
func TestScheduleTiers_UnsponsoredBindsZeroSeed(t *testing.T) {
	withTokenDecimals(t, 6)
	vs, auth := newNonceTestSigner(t)
	// allocableErr would surface if the read path ran; it must not, since no league
	// carries a sponsor amount.
	chain := &fakeLeagueChain{startNonce: 0, allocableErr: errors.New("must not be called")}

	if err := scheduleTiers(context.Background(), newNonceFakeStore(), vs, auth, chain, nonceTestMints(10, 20, 50)); err != nil {
		t.Fatalf("scheduleTiers returned error: %v", err)
	}

	want := []string{"0", "0", "0"}
	if !equalBigs(chain.broadcastSeeds, want) {
		t.Errorf("broadcast seeds = %v; want all zero %v", chain.broadcastSeeds, want)
	}
}
