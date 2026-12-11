import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { adminRequest } from "./admin.ts";
import { psql } from "./db.ts";

// The Reward Hub invites (docs/DECISIONS.md, 2026-11-21): the invite binding, the
// friend's welcome XP, and the repost quest through the admin's post. The
// inviter's reward needs KPI reporter data that the local stack does not
// have; the store tests cover it with kpi_* rows.

type Quest = { id: string; kind: string; state: string; url: string; post_id: string | null };
type Hub = {
	invite: { code: string; inviter_xp: number; friend_xp: number; friends: { username: string; status: string }[]; friends_count: number };
	quests: Quest[];
};

function hub(api: apilib.Api) {
	return api.request<"Unauthorized", "OK", Hub>("/users/self/reward-hub");
}

function claim(api: apilib.Api, quest: string, body?: unknown) {
	return api.request<"BadRequest" | "Conflict" | "Forbidden", "OK", { xp: number }>(
		`/users/self/quests/${quest}/claim`,
		{ method: "POST", body: body === undefined ? undefined : JSON.stringify(body) },
	);
}

Deno.test("API - invite: a friend signs up with the invite code and gets the welcome XP", async () => {
	const inviterApi = new apilib.Api(config.BASE_URL);
	const inviter = await utils.randUser(inviterApi);
	const first = await hub(inviterApi);
	utils.assertResponse(first, STATUS_CODE.OK);
	const code = first.data!.invite.code;
	assert(/^[0-9A-HJKMNP-TV-Z]{6}$/.test(code), `invite code ${code}`);
	assertEquals(first.data!.invite.friends, []);
	assertEquals(first.data!.invite.friends_count, 0);

	// Asked by the inviter, the code is the inviter's own: a stranger asks.
	const verify = await new apilib.Api(config.BASE_URL).request<"BadRequest", "OK", { valid: boolean; kind: string | null }>(
		`/auth/referral/verify?code=${code.toLowerCase()}`,
	);
	utils.assertResponse(verify, STATUS_CODE.OK);
	assertEquals(verify.data?.kind, "invite");

	const friendApi = new apilib.Api(config.BASE_URL);
	const friend = await utils.randUserWithReferrer(friendApi, code);
	assert(friend !== null);
	const row = await psql(
		`SELECT coalesce(referrer_user_id, 'null') || '|' || coalesce(invited_by_user_id, 'null') FROM users WHERE privy_user_id = '${friend.privy_user_id}'`,
		{ aligned: false },
	);
	assertEquals(row, `null|${inviter!.privy_user_id}`, "an invite must never set referrer_user_id");

	const self = await friendApi.request<"NotFound", "OK", { invited?: boolean; has_referrer?: boolean }>("/users/self");
	assertEquals([self.data?.invited, self.data?.has_referrer], [true, false]);
	const addLater = await friendApi.request<"Conflict", "OK", unknown>("/users/self/referrer", {
		method: "POST",
		body: JSON.stringify({ code: "AB12CD34" }),
	});
	assertEquals(addLater.status, STATUS_CODE.Conflict);
	assertEquals(addLater.error, "invited_player");

	// The follow quest pays through the dev gate; the sweep then pays the
	// welcome XP once.
	utils.assertResponse(await claim(friendApi, "x_follow"), STATUS_CODE.OK);
	const mock = new apilib.MockApi(config.MOCK_BASE_URL);
	utils.assertResponse(await mock.sweepInviteXP(), STATUS_CODE.OK);
	utils.assertResponse(await mock.sweepInviteXP(), STATUS_CODE.OK);
	const welcome = await psql(
		`SELECT count(*) || '|' || coalesce(sum(delta), 0)::int FROM xp_ledger WHERE user_id = '${friend.privy_user_id}' AND source = 'invite'`,
		{ aligned: false },
	);
	assertEquals(welcome, "1|25");

	const after = await hub(inviterApi);
	assertEquals(after.data!.invite.friends.map((f) => [f.username, f.status]), [[friend.username, "joined"]]);
	assertEquals(after.data!.invite.friends_count, 1);
});

Deno.test("API - repost quest: the admin's post is claimable once, and a replaced post is refused", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);
	// A tweet ID above 2^53, unique per run.
	const older = (BigInt(Date.now()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1e6))).toString();
	const newer = (BigInt(older) + 1n).toString();

	await adminRequest("/admin/repost-post", { method: "PUT", body: JSON.stringify({ url: `https://x.com/Leaguedotfun/status/${older}` }) });
	let q = (await hub(api)).data!.quests.find((x) => x.id === "repost")!;
	assertEquals([q.state, q.post_id], ["locked", older], "the repost waits for the follow quest");

	utils.assertResponse(await claim(api, "x_follow"), STATUS_CODE.OK);
	q = (await hub(api)).data!.quests.find((x) => x.id === "repost")!;
	assertEquals(q.state, "claimable");
	assertEquals(q.url, `https://x.com/Leaguedotfun/status/${older}`);

	await adminRequest("/admin/repost-post", { method: "PUT", body: JSON.stringify({ url: `https://twitter.com/Leaguedotfun/status/${newer}?s=20` }) });
	const replaced = await claim(api, "repost", { post_id: older });
	assertEquals([replaced.status, replaced.error], [STATUS_CODE.Conflict, "quest_post_replaced"]);

	const paid = await claim(api, "repost", { post_id: newer });
	utils.assertResponse(paid, STATUS_CODE.OK);
	assertEquals(paid.data?.xp, 25);
	const again = await claim(api, "repost", { post_id: newer });
	assertEquals([again.status, again.error], [STATUS_CODE.Conflict, "quest_claimed"]);
});
