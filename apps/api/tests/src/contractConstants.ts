/**
 * contractConstants.ts — the Deno suite's copy of Gateway.sol's money
 * constants, and the ONE place it keeps them.
 *
  * A hand-copy nothing checks against the contract drifts together with the
  * expected values computed from it: a fee change leaves the suite green while
  * it asserts an accrual at the old rate, which is the failure mode a comment
  * cannot catch.
  *
  * The Solidity and Go mirrors are pinned in their own suites
 * (test/invariant/*.sol at setUp, pkg/gateway/constants_conformance_test.go
 * against the .sol text). This one is pinned by reset_chain_state.ts, which
 * reads the getters off the DEPLOYED proxy before the suite starts — the
 * strongest of the three, because it asks the contract the tests actually run
 * against rather than a source file that might not be what was deployed.
 *
 * Kept as literals rather than fetched at import time on purpose: an async
 * module-level read would make every importer async, and a wrong literal is
 * exactly what the pre-suite check exists to catch.
 */

/** Gateway.OWNER_FEE_BPS — the owner's cut of every entry fee, in bps. */
export const OWNER_FEE_BPS = 500n;

/** Gateway.TOTAL_BPS — the basis-point denominator. */
export const TOTAL_BPS = 10000n;

/** Gateway.MAX_REFERRAL_BPS — the ceiling the signer may route to a referrer. */
const MAX_REFERRAL_BPS = 5000n;

/**
 * The getters reset_chain_state.ts reads, paired with the value each must
 * return. Exported as data so the check is a loop over one list rather than
 * three hand-written comparisons that can fall out of step with the constants
 * above.
 */
export const GATEWAY_CONSTANT_PINS: ReadonlyArray<{ getter: string; expected: bigint }> = [
	{ getter: "OWNER_FEE_BPS", expected: OWNER_FEE_BPS },
	{ getter: "TOTAL_BPS", expected: TOTAL_BPS },
	{ getter: "MAX_REFERRAL_BPS", expected: MAX_REFERRAL_BPS },
];
