import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals, assertExists } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

// Direct psql peek — mirrors badges_test.ts. Lets us assert on rows the
// HTTP surface might not yet expose (e.g. when verifying emission counts
// without round-tripping through the GET endpoint).
async function countNotifications(privyUserId: string, type?: string): Promise<number> {
	const typeClause = type ? ` AND type = '${type}'` : "";
	const out = await psql(`SELECT COUNT(*) FROM notifications WHERE user_id = '${privyUserId}'${typeClause}`);
	const n = parseInt(out, 10);
	assert(!isNaN(n), `non-numeric count: ${out}`);
	return n;
}

// ─── NOTIF-01 — fresh user sees an empty feed ────────────────────────────────
Deno.test("API - GET /notifications - fresh user has empty unread feed", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const resp = await api.getNotifications();
	utils.assertResponse(resp, STATUS_CODE.OK);
	// A league that another test publishes in the parallel batch is broadcast to
	// every user, this one included.
	const personal = (resp.data ?? []).filter((n) => (n.type as string) !== "league_published");
	assertEquals(personal, []);
});

// ─── NOTIF-02..05 — refused requests ─────────────────────────────────────────
//
// The typed getNotifications accepts a boolean only, so the include_read row
// goes through the raw request<>() helper.
Deno.test("API - /notifications refuses bad requests with 401, 400 or 404", async () => {
	const anonymous = new apilib.Api(config.BASE_URL);
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const cases: { name: string; want: number; call: () => Promise<{ status: number; error: string | null }> }[] = [
		{ name: "GET without auth", want: STATUS_CODE.Unauthorized, call: () => anonymous.getNotifications() },
		{
			name: "GET include_read=banana",
			want: STATUS_CODE.BadRequest,
			call: () => api.request<"BadRequest" | "Unauthorized" | "InternalServerError", "OK", unknown>(
				"/notifications?include_read=banana",
				{ method: "GET" },
			),
		},
		{ name: "mark read, invalid UUID", want: STATUS_CODE.BadRequest, call: () => api.markNotificationRead("not-a-uuid") },
		{ name: "mark read, unknown id", want: STATUS_CODE.NotFound, call: () => api.markNotificationRead(crypto.randomUUID()) },
	];
	for (const c of cases) {
		const resp = await c.call();
		assertEquals(resp.status, c.want, `${c.name}: status ${resp.status}: ${resp.error}`);
	}
});

// ─── NOTIF-06 — referral_signup emission to the referrer ──────────────────────
//
// Pro referrer A → fresh referee B registers with A's code → A's notification
// feed must include a `referral_signup` whose payload identifies B.
//
// The preamble is inline: become-pro to auto-issue a code, then
// randUserWithReferrer. No league or participation is needed for a signup
// notification, so only that prefix is replayed.
Deno.test("API - referral_signup notification fires for the referrer on referee signup", async () => {
	const referrerApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(referrerApi);
	assertExists(referrer);
	utils.assertResponse(await referrerApi.becomePro(), STATUS_CODE.OK);

	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "Pro user must have an auto-issued referral_code");

	const refereeApi = new apilib.Api(config.BASE_URL);
	const referee = await utils.randUserWithReferrer(refereeApi, code!);
	assertExists(referee);

	const feed = await referrerApi.getNotifications();
	utils.assertResponse(feed, STATUS_CODE.OK);

	const signups = feed.data!.filter((n) => n.type === "referral_signup");
	assertEquals(signups.length, 1, `expected exactly 1 referral_signup, got ${signups.length}`);

	const n = signups[0];
	// Discriminated-union narrowing — payload is now NotifReferralSignupPayload.
	assert(n.type === "referral_signup");
	assertEquals(n.payload.referee_user_id, referee!.privy_user_id);
	assertEquals(n.payload.referee_username, referee!.username);
	assertEquals(n.payload.amount_earned_usdt, "0");
	assertEquals(n.read_at, null);
});

// ─── NOTIF-07 — mark-read is idempotent and preserves the timestamp ──────────
Deno.test("API - POST /notifications/{id}/read - marks then idempotent on retry", async () => {
	// Create a referrer with one referral_signup notification (NOTIF-06's setup).
	const referrerApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(referrerApi);
	assertExists(referrer);
	utils.assertResponse(await referrerApi.becomePro(), STATUS_CODE.OK);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	const refereeApi = new apilib.Api(config.BASE_URL);
	await utils.randUserWithReferrer(refereeApi, code!);

	const feedBefore = await referrerApi.getNotifications();
	assert(feedBefore.data!.length >= 1, "fixture must produce at least one notification");
	const notifId = feedBefore.data![0].id;

	// First mark — unread → marked.
	utils.assertResponse(await referrerApi.markNotificationRead(notifId), STATUS_CODE.OK);

	// Second mark on the same id — already read, still 200 (idempotent).
	utils.assertResponse(await referrerApi.markNotificationRead(notifId), STATUS_CODE.OK);

	// Default feed (unread only) no longer contains it.
	const feedAfter = await referrerApi.getNotifications();
	utils.assertResponse(feedAfter, STATUS_CODE.OK);
	assert(
		!feedAfter.data!.some((n) => n.id === notifId),
		"marked notification must drop off the unread feed",
	);

	// include_read=true brings it back, with a non-null read_at.
	const fullFeed = await referrerApi.getNotifications({ includeRead: true });
	utils.assertResponse(fullFeed, STATUS_CODE.OK);
	const found = fullFeed.data!.find((n) => n.id === notifId);
	assertExists(found);
	assert(found!.read_at !== null, "read_at must be populated after mark-read");
});

// ─── NOTIF-08 — cross-user mark-read returns 404 (no leak) ───────────────────
Deno.test("API - POST /notifications/{id}/read - 404 when marking another user's notification", async () => {
	// User A produces a notification (via referral signup).
	const refrApi = new apilib.Api(config.BASE_URL);
	const refr = await utils.randUser(refrApi);
	assertExists(refr);
	utils.assertResponse(await refrApi.becomePro(), STATUS_CODE.OK);
	const code = await utils.getUserReferralCode(refr!.privy_user_id);
	const refereeApi = new apilib.Api(config.BASE_URL);
	await utils.randUserWithReferrer(refereeApi, code!);

	const feed = await refrApi.getNotifications();
	utils.assertResponse(feed, STATUS_CODE.OK);
	assert(feed.data!.length >= 1);
	const notifId = feed.data![0].id;

	// User B (unrelated) tries to mark A's notification → 404.
	const otherApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(otherApi);
	const resp = await otherApi.markNotificationRead(notifId);
	utils.assertResponse(resp, STATUS_CODE.NotFound);

	// A's notification is still unread (sanity check).
	const count = await countNotifications(refr!.privy_user_id, "referral_signup");
	assertEquals(count, 1, "the original notification must still exist for the rightful owner");
});
