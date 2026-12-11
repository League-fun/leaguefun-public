import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import * as env from "./env.ts";
import { createTestUser } from "./auth.ts";
import { psql } from "./db.ts";

// Admin key configured in config/secrets.yaml (admin_keys: "test:<key>") for the
// local stack. RequireAdmin() matches the bearer against that map. Same constant
// admin_note_test.ts uses.
const ADMIN_KEY = env.ADMIN_KEY;

/** An Api whose bearer is the admin key (independent of Privy JWT auth). */
function adminApi(): apilib.Api {
	const api = new apilib.Api(config.BASE_URL);
	api.setAuthProvider(() => ADMIN_KEY);
	return api;
}

// The closed bucket set, verbatim — the client-side mirror.
const ALL_BUCKETS: apilib.WalletResolutionBucket[] = [
	"never_attempted",
	"no_embedded_wallet",
	"privy_http_error",
	"privy_rate_limited",
	"privy_unreachable",
	"privy_decode_error",
	"privy_unconfigured",
];

const ADMIN_PAGE_MAX_LIMIT = 200;

// THIS FILE RUNS ALONE, AFTER THE PARALLEL RUN (apps/api/tests/deno.json).
// `utils.isolateWalletToUser` parks every user whose wallet has not resolved
// yet — exactly the state the first test below registers a user into and then
// waits to observe. Under `deno test --parallel` another file's isolation runs
// during that wait and parks the user before it can appear. The "sorts last"
// assumption the comment below relies on is enforced by the task, not by the
// alphabet.

/**
 * Find one user's row in GET /admin/wallets/unresolved.
 *
 * The store orders by `wallet_resolution_last_attempt_at ASC NULLS FIRST`, so a
 * row that was JUST attempted (or is about to be) sorts toward the END of the
 * list — it now carries the most recent timestamp of any resolved-at-least-once
 * row. This suite runs after every other API test file (alphabetically last),
 * each of which registers users that also land in `no_embedded_wallet` under the
 * dev-mode MockResolver, so the unresolved table can be large by the time this
 * file runs. Rather than assume our row fits on the first page, read `total`
 * from a 1-row probe and scan backward from the tail in
 * ADMIN_PAGE_MAX_LIMIT-sized windows until found or the table is exhausted.
 */
async function findUnresolvedRow(
	admin: apilib.Api,
	privyUserId: string,
): Promise<apilib.UnresolvedWalletRow | null> {
	const probe = await admin.getUnresolvedWallets({ limit: 1, offset: 0 });
	utils.assertResponse(probe, STATUS_CODE.OK);
	const total = probe.data!.total;

	let offset = Math.max(0, total - ADMIN_PAGE_MAX_LIMIT);
	for (;;) {
		const page = await admin.getUnresolvedWallets({ limit: ADMIN_PAGE_MAX_LIMIT, offset });
		utils.assertResponse(page, STATUS_CODE.OK);
		const row = page.data!.entries.find((e) => e.privy_user_id === privyUserId);
		if (row) return row;
		if (offset === 0) return null;
		offset = Math.max(0, offset - ADMIN_PAGE_MAX_LIMIT);
	}
}

Deno.test(
	"API - wallet resolution: registration returns 201 under a failing Privy, and the detached retry raises attempts above 1",
	async () => {
		const admin = adminApi();
		const api = new apilib.Api(config.BASE_URL);
		const username = `test-user-${crypto.randomUUID()}`;

		// Dev mode wires privy.MockResolver with an empty Wallets map, so
		// GetEmbeddedWallet ALWAYS returns ErrNoEmbeddedWallet for a freshly
		// created test DID (pkg/privy/mock.go). This must never block
		// registration.
		const privyUserId = await createTestUser(api);
		const registerResp = await api.register(username, 0);
		utils.assertResponse(registerResp, STATUS_CODE.Created);
		assertEquals(registerResp.data!.privy_user_id, privyUserId);

		// (2) The detached retry really runs after the response is flushed.
		// attempts == 1 is the inline registration attempt (D-05); anything
		// above 1 can ONLY come from the post-201 detached job (D-06), so a
		// rising attempt count is the end-to-end proof that the goroutine
		// survived c.Request.Context() being cancelled the moment Gin wrote
		// the 201. Schedule is ~1s -> 3s -> 8s; give it a generous deadline.
		// Deadline is generous on purpose. This file sorts last, so by the time it
		// runs every earlier test file has registered users whose own detached jobs
		// are still occupying the pool — and a worker holds its slot for the whole
		// ~12s schedule. Our job therefore starts behind a queue, and the wait is
		// dominated by drain time, not by the 1+3+8s schedule itself.
		let row: apilib.UnresolvedWalletRow | null = null;
		const deadline = Date.now() + 90_000;
		while (Date.now() < deadline) {
			row = await findUnresolvedRow(admin, privyUserId);
			if (row !== null && row.attempts >= 2) break;
			await new Promise((r) => setTimeout(r, 500));
		}

		assert(
			row !== null,
			`privy_user_id ${privyUserId} never appeared in GET /admin/wallets/unresolved`,
		);
		assert(
			row!.attempts >= 2,
			`expected attempts >= 2 (proof the detached retry fired after the response was flushed), ` +
				`observed only ${row!.attempts}`,
		);
		assertEquals(row!.bucket, "no_embedded_wallet");
		assert(row!.last_attempt_at !== null, "last_attempt_at must be non-null after at least one attempt");
	},
);

Deno.test(
	"API - wallet resolution: admin endpoint answers with a total and all seven zero-filled buckets",
	async () => {
		const admin = adminApi();
		const resp = await admin.getUnresolvedWallets({ limit: 1 });
		utils.assertResponse(resp, STATUS_CODE.OK);

		// Dev mode's MockResolver never provisions a wallet, and the prior test
		// (plus every other API test file's registrations) guarantees at least
		// one unresolved user exists by the time this runs.
		assert(resp.data!.total >= 1, "expected at least one unresolved user");

		for (const bucket of ALL_BUCKETS) {
			assert(
				bucket in resp.data!.buckets,
				`missing zero-filled bucket key: ${bucket} (most will be 0, but the key must be present)`,
			);
		}

		assertEquals(resp.data!.stuck_attempts, 30);
		assert(
			resp.data!.stuck >= 0 && resp.data!.stuck <= resp.data!.total,
			`stuck ${resp.data!.stuck} must lie between 0 and total ${resp.data!.total}`,
		);
	},
);

Deno.test("API - wallet resolution: admin endpoint 401s without an admin key", async () => {
		// No auth provider set -> no bearer -> RequireAdmin rejects.
	const anon = new apilib.Api(config.BASE_URL);
	const resp = await anon.getUnresolvedWallets();
	utils.assertResponse(resp, STATUS_CODE.Unauthorized);
});

Deno.test("API - wallet resolution: admin endpoint 401s with a bogus admin key", async () => {
	const bogus = new apilib.Api(config.BASE_URL);
	bogus.setAuthProvider(() => "not-a-real-admin-key");
	const resp = await bogus.getUnresolvedWallets();
	utils.assertResponse(resp, STATUS_CODE.Unauthorized);
});

Deno.test(
	"API - wallet resolution: admin endpoint rejects a limit above the hard max as BadRequest",
	async () => {
		const admin = adminApi();
		const resp = await admin.getUnresolvedWallets({ limit: 201 });
		utils.assertResponse(resp, STATUS_CODE.BadRequest);
	},
);


// ─── an isolated wallet must STAY isolated ────────────────────────────────────
//
// The on-chain referral scenarios in referral_test.ts all depend on
// utils.isolateWalletToUser: the suite reuses a handful of funded anvil
// accounts, so many users end up sharing one wallet_address, and
// UserRepo.GetByWallet resolves the on-chain referrer by taking the
// first of them under (created_at ASC, privy_user_id ASC). Isolation is what
// makes that lookup name the
// scenario's own referrer.
//
// Clearing the other holders by setting wallet_address = NULL does not hold:
// NULL is precisely the state that makes a user eligible to have a wallet
// resolved back ONTO them:
//
//   * every registration enqueues a detached RegistrationRetrySchedule job
//     (~1s → ~4s → ~12s) whose ResolveNow writes through
//     SetWalletAddressIfNull, and which never consults IsDue — so the
//     15-minute backoff does not hold it off; and
//   * the auth middleware fires ResolveDetached on any authenticated request
//     from a user whose wallet_address is NULL and whose backoff is due.
//
// In dev both read the same privy.MockResolver that devAddWallets populates, so
// either one hands the wallet straight back to the user isolation just cleared.
// GetByWallet then returns that earlier user, the scheduler mirrors the referral
// credit to THEM, and the attribution scenario fails polling for a
// pending_amount that never grows.
//
// This test pins the property the scenarios actually need — after isolation, no
// other user can reacquire the wallet — rather than the mechanism. It drives
// the re-resolution deterministically (cooldown cleared, then an authenticated
// request) instead of waiting on the retry schedule, so it fails immediately
// against a NULL-based isolation rather than only when the worker pool happens
// to be backed up.

/** A wallet no other test touches, so the holder query needs no global cleanup. */
const ISOLATION_WALLET = "0x" + "c0155".padStart(40, "0");

/**
 * Every user currently bound to `wallet`, in GetByWallet's own order.
 *
 * The ORDER BY mirrors store/gorm.GetByWallet verbatim — `created_at ASC,
 * privy_user_id ASC`, not created_at alone. created_at can collide, and this
 * suite is exactly where it would: users are registered in rapid bursts. A
 * probe that ordered only by created_at could disagree with the resolver on
 * precisely the ties the id exists to break, and would then be reporting a
 * different winner than production picks.
 */
async function holdersOf(wallet: string): Promise<string[]> {
	const out = await psql(
		`SELECT privy_user_id FROM users WHERE LOWER(wallet_address) = LOWER('${wallet}') ` +
			`ORDER BY created_at ASC, privy_user_id ASC`,
	);
	return out.split("\n").map((s) => s.trim()).filter((s) => s.length > 0);
}

Deno.test("API - #155 an isolated wallet is not handed back by wallet re-resolution", async () => {
	// U registers FIRST: GetByWallet orders by (created_at ASC, privy_user_id
	// ASC), so U is the row that would shadow A if it ever reacquired the wallet.
	const uApi = new apilib.Api(config.BASE_URL);
	const u = await utils.randUser(uApi);
	assert(u !== null && u !== undefined, "U must register");

	const aApi = new apilib.Api(config.BASE_URL);
	const a = await utils.randUser(aApi);
	assert(a !== null && a !== undefined, "A must register");

	// Both bound to one wallet — the state the referral scenarios reach after
	// several users have joined leagues from the same funded anvil account.
	for (const id of [u!.privy_user_id, a!.privy_user_id]) {
		await psql(
			`UPDATE users SET wallet_address = '${ISOLATION_WALLET.toLowerCase()}' WHERE privy_user_id = '${id}'`,
			{ tuplesOnly: false },
		);
	}

	// Privy (MockResolver in dev) will now hand U this wallet whenever asked —
	// which is what makes the re-bind possible at all.
	await utils.devAddWallets(uApi, [ISOLATION_WALLET]);

	await utils.isolateWalletToUser(ISOLATION_WALLET, a!.privy_user_id);
	assertEquals(
		await holdersOf(ISOLATION_WALLET),
		[a!.privy_user_id],
		"isolation must leave A as the only holder",
	);

	// Make U maximally eligible for re-resolution. Without this the 15-minute
	// backoff from U's registration attempt would suppress the hook and this
	// test would pass for the wrong reason — it would be pinning the backoff,
	// not the isolation.
	await psql(
		`UPDATE users SET wallet_resolution_attempts = 0, wallet_resolution_last_attempt_at = NULL ` +
			`WHERE privy_user_id = '${u!.privy_user_id}'`,
		{ tuplesOnly: false },
	);

	// Any authenticated request by U now fires the lazy hook — but ONLY if
	// isolation left U's wallet_address NULL. That conditional is the hole.
	// devAddWallets is reused simply because it is an authenticated request
	// whose success does not depend on anything else in this file.
	await utils.devAddWallets(uApi, [ISOLATION_WALLET]);

		// The hook is detached, so poll rather than assert once.
	for (let i = 0; i < 20; i++) {
		await new Promise((r) => setTimeout(r, 100));
		assertEquals(
			await holdersOf(ISOLATION_WALLET),
			[a!.privy_user_id],
			`a detached re-resolution handed ${ISOLATION_WALLET} back to an earlier user ` +
				`— GetByWallet would resolve the referrer to them, and the referral credit would land there`,
		);
	}
});

// The twin of the test above, for the other half of the hole.
//
// There, U HELD the wallet and isolation displaced it. Here U has never held
// anything: its wallet_address is NULL because resolution has not happened YET,
// not because isolation cleared it. Nothing to displace means a holders-only
// WHERE clause never matches U at all — so U keeps its NULL, its queued job
// fires, and SetWalletAddressIfNull writes the wallet straight onto it. The
// guard passes because the row really is NULL; production is behaving
// correctly.
//
// This is the state the suite is full of: ~170 back-to-back registrations, each
// enqueuing a detached job, so at any instant several users are sitting on a
// NULL wallet with a resolution pending.
const PENDING_ISOLATION_WALLET = "0x" + "c0156".padStart(40, "0");

Deno.test("API - #155 isolation also blocks a user whose wallet has never resolved", async () => {
	// U registers FIRST so it would win GetByWallet's (created_at ASC,
	// privy_user_id ASC) ordering if it ever acquired the wallet.
	const uApi = new apilib.Api(config.BASE_URL);
	const u = await utils.randUser(uApi);
	assert(u !== null && u !== undefined, "U must register");

	// U holds NOTHING — the "not resolved yet" state, not the "cleared" one.
	// Forced explicitly so the test pins the state it is about rather than
	// whatever registration happened to leave behind.
	await psql(
		`UPDATE users SET wallet_address = NULL WHERE privy_user_id = '${u!.privy_user_id}'`,
		{ tuplesOnly: false },
	);

	const aApi = new apilib.Api(config.BASE_URL);
	const a = await utils.randUser(aApi);
	assert(a !== null && a !== undefined, "A must register");
	await psql(
		`UPDATE users SET wallet_address = '${PENDING_ISOLATION_WALLET.toLowerCase()}' ` +
			`WHERE privy_user_id = '${a!.privy_user_id}'`,
		{ tuplesOnly: false },
	);

	// Privy (MockResolver in dev) will hand U this wallet when asked.
	await utils.devAddWallets(uApi, [PENDING_ISOLATION_WALLET]);

	await utils.isolateWalletToUser(PENDING_ISOLATION_WALLET, a!.privy_user_id);
	assertEquals(
		await holdersOf(PENDING_ISOLATION_WALLET),
		[a!.privy_user_id],
		"isolation must leave A as the only holder",
	);

	// Make U maximally eligible, exactly as the test above does: without this
	// the backoff would suppress the hook and this would pass for the wrong
	// reason.
	await psql(
		`UPDATE users SET wallet_resolution_attempts = 0, wallet_resolution_last_attempt_at = NULL ` +
			`WHERE privy_user_id = '${u!.privy_user_id}'`,
		{ tuplesOnly: false },
	);

	// An authenticated request by U fires the lazy resolution hook.
	await utils.devAddWallets(uApi, [PENDING_ISOLATION_WALLET]);

		// Detached, so poll.
	for (let i = 0; i < 20; i++) {
		await new Promise((r) => setTimeout(r, 100));
		assertEquals(
			await holdersOf(PENDING_ISOLATION_WALLET),
			[a!.privy_user_id],
			`a NEVER-RESOLVED user acquired ${PENDING_ISOLATION_WALLET} after isolation ` +
				`— GetByWallet would resolve the referrer to them, and the referral credit would land there`,
		);
	}
});
