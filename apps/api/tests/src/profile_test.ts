import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { createTestUser, signTestJwt } from "./auth.ts";

// ============================================================================
// Case 1: Register with pfp_index succeeds and returns new fields.
// ============================================================================
Deno.test("API - Valid POST /auth/register with pfp_index", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const username = `test-user-${crypto.randomUUID()}`;

	await createTestUser(api);
	const resp = await api.register(username, 7);

	utils.assertResponse(resp, STATUS_CODE.Created);
	assert(resp.data !== null);
	assertEquals(resp.data!.pfp_index, 7);
	assertEquals(resp.data!.status, null);
	assertEquals(resp.data!.username, username);
});

// ============================================================================
// Case 2: Register without pfp_index returns 400.
// ============================================================================
Deno.test("API - Invalid POST /auth/register, missing pfp_index", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const userId = await createTestUser(api);

	// Bypass the typed register() (which would refuse to compile without pfp_index)
	// and hit the endpoint directly so we can omit the field. Use the public
	// signTestJwt helper to mint the raw token — never reach into api's private
	// authProvider field.
	const token = await signTestJwt(userId);
	const resp = await fetch(`${config.BASE_URL}/auth/register`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Authorization": `Bearer ${token}`,
		},
		body: JSON.stringify({ username: `test-user-${crypto.randomUUID()}` }),
	});

	assertEquals(resp.status, STATUS_CODE.BadRequest);
	const body = await resp.json();
	assert(typeof body.error === "string", "error message must be a string");
});

// ============================================================================
// Case 3: GET /users/self with valid JWT returns caller profile.
// ============================================================================
Deno.test("API - Valid GET /users/self", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const created = await utils.randUser(api, 3);

	const resp = await api.getUser("self");

	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(resp.data !== null);
	assertEquals(resp.data!.privy_user_id, created.privy_user_id);
	assertEquals(resp.data!.pfp_index, 3);
	assertEquals(resp.data!.status, null);
});

// ============================================================================
// Case 4: GET /users/{other_id} with no auth returns public profile.
// ============================================================================
Deno.test("API - Valid GET /users/{other_id} no auth", async () => {
	// Create a user with one client.
	const ownerApi = new apilib.Api(config.BASE_URL);
	const owner = await utils.randUser(ownerApi, 5);

	// Look them up with an UNAUTHENTICATED client (no setAuthProvider call).
	const publicApi = new apilib.Api(config.BASE_URL);
	const resp = await publicApi.getUser(owner.privy_user_id);

	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(resp.data !== null);
	assertEquals(resp.data!.privy_user_id, owner.privy_user_id);
	assertEquals(resp.data!.pfp_index, 5);
		// privy_user_id IS exposed publicly. Sanity-check:
	assertEquals(resp.data!.username, owner.username);
});

// ============================================================================
// Case 5: GET /users/{nonexistent} returns 404.
// ============================================================================
Deno.test("API - Invalid GET /users/{nonexistent}", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const resp = await api.getUser(`did:privy:does-not-exist-${crypto.randomUUID()}`);

	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

// ============================================================================
// A freshly-created zero-LP user has a numeric global_rank
// (sorted to the bottom of the leaderboard, never null).
// ============================================================================
Deno.test("API - GET /users/self - zero-LP user has a positive integer global_rank", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api, 0);

	const resp = await api.getUser("self");
	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(resp.data !== null);

	// Zod (api-lib) enforces global_rank: number().int().positive(); reaching here
	// proves the field came back as a positive integer rather than null.
	assertEquals(typeof resp.data!.global_rank, "number");
	assert(resp.data!.global_rank >= 1, `expected global_rank >= 1, got ${resp.data!.global_rank}`);
});

// ============================================================================
// Case 6: POST /users/self partial update — only the sent field changes.
// ============================================================================
Deno.test("API - Valid POST /users/self partial update", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api, 1);

	// Update ONLY status. pfp_index must stay untouched.
	const resp = await api.updateSelf({ status: "feeling lucky" });

	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(resp.data !== null);
	assertEquals(resp.data!.status, "feeling lucky");
	assertEquals(resp.data!.pfp_index, 1); // unchanged

	// Round-trip via GET /users/self confirms the partial-update was actually
	// persisted, not just echoed.
	const fetched = await api.getUser("self");
	utils.assertResponse(fetched, STATUS_CODE.OK);
	assertEquals(fetched.data!.status, "feeling lucky");
	assertEquals(fetched.data!.pfp_index, 1);
});

// ============================================================================
// Case 7: POST /users/self with explicit null clears nullable fields.
// ============================================================================
Deno.test("API - Valid POST /users/self explicit null clears", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api, 0);

	// First, set status.
	const set = await api.updateSelf({ status: "online" });
	utils.assertResponse(set, STATUS_CODE.OK);
	assertEquals(set.data!.status, "online");

	// Now clear it with explicit null.
	const cleared = await api.updateSelf({ status: null });
	utils.assertResponse(cleared, STATUS_CODE.OK);
	assertEquals(cleared.data!.status, null);
	assertEquals(cleared.data!.pfp_index, 0); // pfp_index untouched
});

// ============================================================================
// Invalid POST /users/self bodies return a 400 that names the field, and the
// row does not change. Raw fetch, because the typed client cannot send null.
// An explicit null is refused: username is NOT NULL and pfp_index has no
// "cleared" value.
// ============================================================================
Deno.test("API - Invalid POST /users/self validation returns 400 naming the field", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const created = await utils.randUser(api, 2);
	const token = await signTestJwt(created!.privy_user_id);

	const cases: { name: string; body: Record<string, unknown>; field: string; fieldKey?: boolean }[] = [
		{ name: "negative pfp_index", body: { pfp_index: -1 }, field: "pfp_index" },
		{ name: "status over 280 chars", body: { status: "x".repeat(281) }, field: "status" },
		{ name: "empty username", body: { username: "" }, field: "username" },
		{ name: "username null", body: { username: null }, field: "username", fieldKey: true },
		{ name: "pfp_index null", body: { pfp_index: null }, field: "pfp_index", fieldKey: true },
	];
	for (const c of cases) {
		const resp = await fetch(`${config.BASE_URL}/users/self`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Authorization": `Bearer ${token}`,
			},
			body: JSON.stringify(c.body),
		});
		assertEquals(resp.status, STATUS_CODE.BadRequest, `${c.name}: status`);
		const body = await resp.json();
		assert(
			typeof body.error === "string" && body.error.includes(c.field),
			`${c.name}: error must name ${c.field}, got: ${body.error}`,
		);
		if (c.fieldKey) assertEquals(body.field, c.field, `${c.name}: field key`);
	}

	const fetched = await api.getUser("self");
	utils.assertResponse(fetched, STATUS_CODE.OK);
	assertEquals(fetched.data!.username, created!.username);
	assertEquals(fetched.data!.pfp_index, 2);
	assertEquals(fetched.data!.status, null);
});

// ============================================================================
// Case 9: POST /users/self without JWT returns 401.
// ============================================================================
Deno.test("API - Invalid POST /users/self no auth", async () => {
	// New client with NO authProvider set.
	const api = new apilib.Api(config.BASE_URL);
	const resp = await api.updateSelf({ pfp_index: 4 });
	utils.assertResponse(resp, STATUS_CODE.Unauthorized);
});

// ============================================================================
// Extra body keys are silently ignored. username is editable, so only
// privy_user_id, claimed_badge, and created_at are server-controlled.
// ============================================================================
Deno.test("API - Valid POST /users/self ignores extra fields", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const created = await utils.randUser(api, 2);

	// Bypass the typed updateSelf and POST raw JSON with poison fields. We need
	// the raw token; mint it via the public signTestJwt helper using the userId
	// we already have in `created.privy_user_id` (no private-field access).
	const token = await signTestJwt(created.privy_user_id);
	const resp = await fetch(`${config.BASE_URL}/users/self`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Authorization": `Bearer ${token}`,
		},
		body: JSON.stringify({
			pfp_index: 9,
			privy_user_id: "did:privy:HACKED",
			claimed_badge: "pro",
			created_at: "1970-01-01T00:00:00Z",
		}),
	});

	assertEquals(resp.status, STATUS_CODE.OK);
	const body = await resp.json();
	// pfp_index DID change.
	assertEquals(body.pfp_index, 9);
	// Server-controlled fields ignored.
	assertEquals(body.privy_user_id, created.privy_user_id);
	assertEquals(body.claimed_badge, null); // randUser doesn't claim a badge
});

// ============================================================================
// username is editable via POST /users/self.
// Round-trip via GET /users/self confirms persistence.
// ============================================================================
Deno.test("API - Valid POST /users/self updates username", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const created = await utils.randUser(api, 4);

	const newName = `renamed-${crypto.randomUUID()}`;
	const resp = await api.updateSelf({ username: newName });

	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(resp.data !== null);
	assertEquals(resp.data!.username, newName);
	assertEquals(resp.data!.pfp_index, 4); // other fields untouched

	// Round-trip via GET /users/self to confirm the change was persisted, not
	// just echoed.
	const fetched = await api.getUser("self");
	utils.assertResponse(fetched, STATUS_CODE.OK);
	assertEquals(fetched.data!.username, newName);
	assertEquals(fetched.data!.privy_user_id, created.privy_user_id);
});
