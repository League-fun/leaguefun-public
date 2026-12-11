// Package referral — split.go hosts the pure tier-ladder function used at
// referral attribution time.
//
// Stdlib-only: pkg/referral MUST NOT depend on pkg/models, pkg/badges,
// pkg/store, or any third-party module. All struct-to-primitive translation
// happens at the call site, which calls badges.UserIsPro before invoking
// SplitBps.
package referral

// OwnerFeeBps mirrors Gateway.sol's OWNER_FEE_BPS = 500 (i.e., 5% of each
// league entry fee accrues to the platform owner; the referrer's split is
// taken out of THIS slice, not added on top). The constant is duplicated
// here rather than imported from pkg/gateway's contract binding to preserve
// the stdlib-only invariant of this package. If the on-chain value ever
// changes, this constant changes in lockstep with the regenerated binding
// in pkg/gateway/gateway.go.
//
// Used in the credit-amount computation, in *big.Int at the call site:
//
//	creditUnits = ev.Fee * OwnerFeeBps / 10000 * splitBps / 10000
const OwnerFeeBps = 500

// proSplitTiers is the SINGLE source of the pro referral-split ladder. Each
// entry is an upper-exclusive referee-count bound and the bps that a pro
// non-influencer earns while refereesCount < MaxReferees. Once refereesCount
// reaches the last MaxReferees (100), the top tier applies (proTopTierBps).
// Both SplitBps and ReferralsToNextSplit read this table so the thresholds
// live in exactly one place ("derive, don't duplicate"). The ladder is:
//
//	<10  -> 3000 ; <20 -> 3500 ; <50 -> 4000 ; <100 -> 4500 ; >=100 -> 5000.
var proSplitTiers = []struct {
	MaxReferees int
	Bps         uint16
}{
	{10, 3000},
	{20, 3500},
	{50, 4000},
	{100, 4500},
}

// proTopTierBps is the split for a pro non-influencer at or above the last
// proSplitTiers threshold (refereesCount >= 100). Also the influencer split.
const proTopTierBps uint16 = 5000

// SplitBps returns the basis-points share of the 5% owner fee that the
// referrer earns on each referee's league join. Pure: no DB, no
// allocation, no package-level state beyond OwnerFeeBps.
//
// Inputs are primitive booleans + int rather than a *models.User so that
// pkg/referral stays stdlib-only. The caller is responsible
// for the models.User → (isPro, isInfluencer) translation, typically via
// badges.UserIsPro(user) and user.IsInfluencerReferrer.
//
// Returns:
//   - 5000 (50%)  if isInfluencer (influencer status beats the pro ladder
//     at every count).
//   - 3000/3500/4000/4500/5000 for isPro && !isInfluencer at
//     <10 / <20 / <50 / <100 / >=100 referees respectively.
//   - 0           otherwise (non-pro AND non-influencer).
//
// Tier evaluation MUST happen at the call site (attribution time); the
// returned value is then frozen on the referral_credits row so historical
// credits never reprice when the referrer's pro status, influencer flag, or
// referee count later changes.
func SplitBps(isPro, isInfluencer bool, refereesCount int) uint16 {
	if isInfluencer {
		return proTopTierBps
	}
	if !isPro {
		return 0
	}
	for _, tier := range proSplitTiers {
		if refereesCount < tier.MaxReferees {
			return tier.Bps
		}
	}
	return proTopTierBps
}

// ReferralsToNextSplit returns how many ADDITIONAL referees the user needs
// before their referral split (SplitBps) increases to the next tier. It reads
// the same proSplitTiers ladder as SplitBps so thresholds are never duplicated.
//
// Returns 0 (nothing more to reach) when:
//   - isInfluencer — an influencer is already at the top split (5000) at every
//     referee count.
//   - !isPro (and not influencer) — the ladder only ENGAGES once the user is
//     Pro. A non-pro's split is frozen at 0 regardless of referee count, so
//     adding referees changes nothing until they become Pro; there is no
//     meaningful "next split" to count toward. (SplitBps returns 0 for them.)
//   - refereesCount >= the top threshold (100) — the pro is already at 5000.
//
// For a pro non-influencer below the top tier, returns the count needed to
// cross the FIRST proSplitTiers threshold strictly greater than refereesCount
// (e.g. pro with 3 referees → 10-3 = 7 more to reach the 3500 tier).
func ReferralsToNextSplit(isPro, isInfluencer bool, refereesCount int) int {
	if isInfluencer || !isPro {
		return 0
	}
	for _, tier := range proSplitTiers {
		if refereesCount < tier.MaxReferees {
			return tier.MaxReferees - refereesCount
		}
	}
	return 0
}
