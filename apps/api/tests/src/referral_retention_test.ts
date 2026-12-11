// Referral-code retention tests.
//
// Pins the invariant: a user who loses Pro (via /dev/user/remove_pro) OR who
// is flipped from influencer ON to influencer OFF retains their referral_code.
// The doc-comment on UserRepo.ClearClaimedBadge is the inline reminder; these
// tests fail CI if a change ever drops the code.
//
// Both tests require DEV_API=true.
//
// Read-back: direct psql query via utils.getUserReferralCode.

import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function assertValidCodeShape(code: string | null, ctx: string): asserts code is string {
	assert(code !== null && code !== "", `${ctx}: expected non-empty referral_code, got ${code}`);
	assertEquals(code.length, 8, `${ctx}: expected length-8 code, got length ${code.length} (code=${code})`);
	for (const ch of code) {
		assert(ALPHABET.includes(ch), `${ctx}: code ${code} contains non-Crockford char ${ch}`);
	}
}

// ─── Test 1 — premium-loss retention ─────────────────────────────────────────
//
// Become Pro via /dev/user/become_pro (ClaimBadgeAtomicWithReferralCode
// issues a referral_code in the same tx). Capture the code. Call
// /dev/user/remove_pro (ClearClaimedBadge must not touch referral_code).
// Re-read and assert equality.
Deno.test("API - REF-04 retention: dev becomePro issues code, removePro preserves code (D-14 mechanism 2)", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user !== null && user !== undefined, "fresh user fixture must register cleanly");

		// 1. Become Pro — this issues a code in the same tx via
		//    ClaimBadgeAtomicWithReferralCode.
	const becomeProResp = await api.becomePro();
	utils.assertResponse(becomeProResp, STATUS_CODE.OK);

		// 2. Capture the issued code via a direct psql read.
	const codeAfterBecomePro = await utils.getUserReferralCode(user!.privy_user_id);
	assertValidCodeShape(codeAfterBecomePro, "after dev/become_pro");

	// 3. Smoke that becomePro actually landed: streak endpoint should now
	//    surface claimed_badge=pro (mirrors badges_test.ts:61-72 assertion).
	const streakAfterBecome = await api.getStreak();
	utils.assertResponse(streakAfterBecome, STATUS_CODE.OK);
	assertEquals(
		streakAfterBecome.data!.claimed_badge,
		"pro",
		"becomePro should have set claimed_badge=pro before remove_pro",
	);

		// 4. Remove Pro — ClearClaimedBadge fires; MUST NOT touch referral_code.
	const removeProResp = await api.removePro();
	utils.assertResponse(removeProResp, STATUS_CODE.OK);

		// 5. Re-read the code via the same psql path.
	const codeAfterRemovePro = await utils.getUserReferralCode(user!.privy_user_id);

		// 6. THE INVARIANT.
	assertEquals(
		codeAfterRemovePro,
		codeAfterBecomePro,
		`REF-04 violation: removePro dropped/altered the referral_code from ${codeAfterBecomePro} to ${codeAfterRemovePro}`,
	);

	// 7. Smoke that removePro actually fired: claimed_badge should now be null
	//    (badges_test.ts:119-130 establishes this assertion pattern). This
	//    prevents a false-pass where removePro silently no-op'd and the code
	//    "stayed" because the dev call never executed.
	const streakAfterRemove = await api.getStreak();
	utils.assertResponse(streakAfterRemove, STATUS_CODE.OK);
	assertEquals(
		streakAfterRemove.data!.claimed_badge,
		null,
		`expected claimed_badge=null after removePro, got ${JSON.stringify(streakAfterRemove.data!.claimed_badge)}`,
	);
});

// ─── Test 2 — influencer-OFF retention ───────────────────────────────────────
//
// Flip influencer ON via POST /dev/referrals/influencer; the underlying
// SetInfluencerFlag auto-generates a code if missing.
// Capture. Flip OFF. Re-read. Assert the code is unchanged.
//
// The dev route is not exposed via a typed api-lib method, so the test hits
// the underlying request<>() method directly.
Deno.test("API - REF-04 retention: dev influencer ON issues code, OFF preserves code (D-14 mechanism 3)", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user !== null && user !== undefined, "fresh user fixture must register cleanly");

		// 1. Flip influencer ON. HandleDevSetInfluencer expects
		//    {user_id, is_influencer}; route is gated by cfg.DevAPI.
	const flipOnResp = await api.request<
		"BadRequest" | "InternalServerError" | "NotFound" | "Unauthorized",
		"OK",
		Record<PropertyKey, never>
	>(
		"/dev/referrals/influencer",
		{
			method: "POST",
			body: JSON.stringify({
				user_id: user!.privy_user_id,
				is_influencer: true,
			}),
		},
	);
	utils.assertResponse(flipOnResp, STATUS_CODE.OK);

		// 2. Capture the issued code via psql.
	const codeAfterInfluencerOn = await utils.getUserReferralCode(user!.privy_user_id);
	assertValidCodeShape(codeAfterInfluencerOn, "after dev/referrals/influencer ON");

		// 3. Flip influencer OFF. SetInfluencerFlag(false) MUST preserve the code
		//    (pinned by this assertion).
	const flipOffResp = await api.request<
		"BadRequest" | "InternalServerError" | "NotFound" | "Unauthorized",
		"OK",
		Record<PropertyKey, never>
	>(
		"/dev/referrals/influencer",
		{
			method: "POST",
			body: JSON.stringify({
				user_id: user!.privy_user_id,
				is_influencer: false,
			}),
		},
	);
	utils.assertResponse(flipOffResp, STATUS_CODE.OK);

	// 4. Re-read.
	const codeAfterInfluencerOff = await utils.getUserReferralCode(user!.privy_user_id);

	// 5. THE INVARIANT.
	assertEquals(
		codeAfterInfluencerOff,
		codeAfterInfluencerOn,
		`REF-04 violation (mechanism 3): influencer OFF dropped/altered the referral_code from ${codeAfterInfluencerOn} to ${codeAfterInfluencerOff}`,
	);
});
