// PRO codes: an operator generates a batch, a player redeems one, and the
// badge is the same permanent PRO a purchase grants (docs/DECISIONS.md,
// 2026-11-26).

import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import { adminRequest } from "./admin.ts";
import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

interface AdminProCode {
	code: string;
	batch_id: string;
	status: string;
	redeemed_by: string | null;
	redeemed_username: string | null;
	redeemed_at: string | null;
}

async function createBatch(count: number): Promise<AdminProCode[]> {
	const batch = await adminRequest<{ codes: AdminProCode[] }>("/admin/pro-codes", {
		method: "POST",
		body: JSON.stringify({ count, label: `e2e ${crypto.randomUUID()}` }),
	});
	assertEquals(batch.codes.length, count);
	return batch.codes;
}

async function player(): Promise<{ api: apilib.Api; id: string; username: string }> {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user, "player must register");
	return { api, id: user.privy_user_id, username: user.username };
}

Deno.test("API - PRO code: a redeem grants a permanent PRO, once", async () => {
	const [first, second] = await createBatch(2);
	const winner = await player();

	// Lowercase and spaces: the server normalizes the typed form.
	const redeemed = await winner.api.redeemProCode(first.code.toLowerCase().replaceAll("-", " "));
	utils.assertResponse(redeemed, STATUS_CODE.OK);
	assertEquals(redeemed.data!.code, first.code);
	assertEquals(redeemed.data!.claimed_badge, "pro");
	assert(redeemed.data!.referral_code, "a redeemed PRO carries a referral code");

	const streak = await winner.api.getStreak();
	utils.assertResponse(streak, STATUS_CODE.OK);
	assertEquals(streak.data!.claimed_badge, "pro");

	// Exempt from streak demotion, the same flag a purchase sets.
	const flag = await psql(
		`SELECT pro_via_purchase FROM users WHERE privy_user_id = '${winner.id}'`,
	);
	assertEquals(flag.trim(), "t");

	// The same code a second time, by another player.
	const other = await player();
	const reused = await other.api.redeemProCode(first.code);
	assertEquals(reused.status, STATUS_CODE.Conflict);
	assertEquals(reused.error, "code_redeemed");

	// A second code for the winner grants nothing, so it stays unused.
	const twice = await winner.api.redeemProCode(second.code);
	assertEquals(twice.status, STATUS_CODE.Conflict);
	assertEquals(twice.error, "already_pro");

	const page = await adminRequest<{ total: number; codes: AdminProCode[] }>(
		`/admin/pro-codes?batch=${first.batch_id}`,
	);
	assertEquals(page.total, page.codes.length);
	const list = page.codes;
	const row = list.find((c) => c.code === first.code);
	assertEquals(row?.status, "redeemed");
	assertEquals(row?.redeemed_by, winner.id);
	assertEquals(row?.redeemed_username, winner.username);
	assert(row?.redeemed_at, "the admin list says when the code was used");
	assertEquals(list.find((c) => c.code === second.code)?.status, "free");
});

Deno.test("API - PRO code: unknown, malformed and revoked codes are refused", async () => {
	const [code] = await createBatch(1);
	const p = await player();

	const unknown = await p.api.redeemProCode("PRO-ZZZZZ-ZZZZZ");
	assertEquals(unknown.status, STATUS_CODE.NotFound);
	assertEquals(unknown.error, "code_not_found");

	const malformed = await p.api.redeemProCode("ABCD1234");
	assertEquals(malformed.status, STATUS_CODE.BadRequest);
	assertEquals(malformed.error, "invalid_code");

	await adminRequest(`/admin/pro-codes/${code.code}/revoke`, { method: "POST" });
	const revoked = await p.api.redeemProCode(code.code);
	assertEquals(revoked.status, STATUS_CODE.Conflict);
	assertEquals(revoked.error, "code_revoked");

	const streak = await p.api.getStreak();
	assertEquals(streak.data!.claimed_badge, null);
});
