import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";
import { signTestJwt } from "./auth.ts";

// Parallel isolation. Claim a DISTINCT funded wallet pair (anvil #7 create / #4 join,
// both ETH+USDT-funded) so this file's createLeague/joinLeague txs don't collide on
// the shared defaults (#0/#1) with leagues_test.ts (#5/#6) and private_leagues_test.ts
// (#9/#8) under `deno test --parallel`. Explicit per-call wallet_address overrides
// still win.
utils.useCreateWallet("0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"); // Hardhat #7
utils.useJoinWallet("0x3C44CdDdB6a900fA2b585dd299e03d12FA4293BC"); // Hardhat #2 (USDT-funded; only otherwise touched by a 403 no-tx test, so no real-join contention)

// ---------------------------------------------------------------------------
// Constants — keep entry codes distinct so test isolation can never collide
// on the same code in concurrent CI runs.
// ---------------------------------------------------------------------------

// Entry codes that drive a *single-match* by-code lookup (expect 200/404) MUST be
// unique per run: FindByEntryCodeOpen matches ANY open-enrollment league with the
// code globally, with no per-test scoping. The test server reuses its DB across
// consecutive `deno task api` runs (it isn't reset between runs), so a fixed code
// would still match the prior run's open league and flip the expected 200 into a
// 409 ("ambiguous"). Randomising the letter+digit segments keeps each run isolated
// while staying within the 4-letters-then-2-digits format the regex enforces.
function randCode(_label: string): string {
		// Generates a code matching /^[A-Z]{4}\d{2}$/. Randomising only the 2-digit suffix
		// (90 values) would let a single-match by-code lookup 409 ("ambiguous") once enough
		// open-enrollment leagues accumulate in the (never-reset) test DB. Randomise ALL
		// four letters plus both digits (≈ 26^4 × 90 ≈ 41M combinations) so two
		// concurrently-open leagues sharing a code is effectively impossible. `_label` is
		// kept only as a readable hint at the call site.
	const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
	const letters = Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join("");
	const digits = String(Math.floor(Math.random() * 90) + 10);
	return `${letters}${digits}`;
}

const HAPPY_CODE = randCode("LOOK");
// COLLISION_CODE / CLOSED_CODE are re-run safe on their own (collision stays a
// collision, closed stays closed), but randomise them too so a stray open league
// from another file/run can never perturb the 409/404 expectations.
const COLLISION_CODE = randCode("COLL");
const CLOSED_CODE = randCode("CLZD");
const TEST_COINS = [
	"bitcoin", "ethereum", "solana", "cardano", "ripple",
	"polkadot", "dogecoin", "litecoin", "tron", "stellar",
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// freshAuthedApi creates a new apilib.Api bound to a freshly-registered user.
// Returns the api instance plus the raw JWT (needed for raw-fetch tests that
// can't easily pull the JWT back out of an apilib.Api).
async function freshAuthedApi(): Promise<{ api: apilib.Api; jwt: string }> {
	const userId = `did:privy:test-${crypto.randomUUID()}`;
	const jwt = await signTestJwt(userId);
	const api = new apilib.Api(config.BASE_URL);
	api.setAuthProvider(() => Promise.resolve(jwt));
	const reg = await api.register(`test-user-${crypto.randomUUID()}`, 0);
	utils.assertResponse(reg, STATUS_CODE.Created);
	return { api, jwt };
}

// ---------------------------------------------------------------------------
// Happy path — single open-enrollment match
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: happy path — outsider with correct code receives league metadata (entry_code redacted)", async () => {
	const creator = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator);
	const league = await utils.createLeague(creator, {
		entry_code: HAPPY_CODE,
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);
	const leagueId = league.data!.league_id!;

	const { api } = await freshAuthedApi();
	const resp = await api.getLeagueByCode(HAPPY_CODE);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.id, leagueId);
	assertEquals(resp.data!.league_type, "custom");
		// entry_code MUST be redacted on the way out
	assertEquals(resp.data!.entry_code, null);
	// joined=false: this caller is an outsider, not yet a participant
	assertEquals(resp.data!.joined, false);
});

// ---------------------------------------------------------------------------
// joined flag reflects participation
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: caller is a participant of the resolved league — joined=true", async () => {
	const creator = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator);
	const ec = randCode("JOIN"); // issue #138: full-entropy code so the by-code lookup is never ambiguous
	const league = await utils.createLeague(creator, {
		entry_code: ec,
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);
	const leagueId = league.data!.league_id!;

	// Joiner participates via the normal join flow, then looks up by code.
	const joinerApi = new apilib.Api(config.BASE_URL);
	const joinerUser = await utils.randUser(joinerApi);
	const joinResp = await utils.joinLeague(joinerApi, leagueId, joinerUser!.privy_user_id, {
		entry_code: ec,
		wallet_address: "0x3C44CdDdB6a900fA2b585dd299e03d12FA4293BC", // Hardhat #2 (issue #138 join wallet for lookup_by_code_test)
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	const lookup = await joinerApi.getLeagueByCode(ec);
	utils.assertResponse(lookup, STATUS_CODE.OK);
	assertEquals(lookup.data!.id, leagueId);
	assertEquals(lookup.data!.joined, true);
	assertEquals(lookup.data!.entry_code, null);
});

// ---------------------------------------------------------------------------
// 404 — unknown code
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: unknown valid-format code returns 404", async () => {
	const { api } = await freshAuthedApi();
	const resp = await api.getLeagueByCode("ZZZZ99"); // valid format, no league
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

// ---------------------------------------------------------------------------
// 400 — malformed code (regex fail) — must hit BEFORE DB
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: malformed codes return 400", async () => {
	const { api } = await freshAuthedApi();
	const cases = [
		{ name: "lowercase", code: "abc123" },
		{ name: "no digits", code: "ABCDEF" },
		{ name: "letters and digits out of 4+2 order", code: "AB12CD" },
	];
	for (const c of cases) {
		const resp = await api.getLeagueByCode(c.code);
		assertEquals(resp.status, STATUS_CODE.BadRequest, `${c.name} '${c.code}': status ${resp.status}: ${resp.error}`);
	}
});

// ---------------------------------------------------------------------------
// 404 — pending-only match (no confirmed row yet)
// ---------------------------------------------------------------------------

Deno.test({
	// Name MUST start with "API - " — see the note in private_leagues_test.ts:
	// the deno tasks filter by substring, so a name matching neither "API" nor
	// "Scheduler" is never collected.
	name: "API - issue-86: code that matches only a pending row returns 404",
	// The scheduler runs on a tick; in the window between createLeague (which
	// writes pending) and confirmation, the row is pending-only. We DON'T use
	// utils.createLeague (which long-polls until confirmed) — instead we hit
	// the API directly so the row stays pending.
	sanitizeResources: false,
	sanitizeOps: false,
	fn: async () => {
		const pendingCode = randCode("PEND"); // issue #138: full-entropy code (see randCode)

		const { api } = await freshAuthedApi();
		const now = new Date();
		const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
		const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

		const pendingWallet = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
				// Declare ownership of the wallet this direct createLeague call uses.
		await utils.devAddWallets(api, [pendingWallet]);
		const create = await api.createLeague({
			name: `t-pending-${crypto.randomUUID().slice(0, 14)}`,
			entry_code: pendingCode,
			enrollment_start: now,
			enrollment_end: tomorrow,
			end_time: nextWeek,
			entry_fee: 10,
			mode: "auto",
			wallet_address: pendingWallet,
		});
		utils.assertResponse(create, STATUS_CODE.Created);
		// We INTENTIONALLY do NOT execCreateLeague / confirmLeague here —
		// the row stays pending. The lookup must 404.

		const lookup = await api.getLeagueByCode(pendingCode);
		utils.assertResponse(lookup, STATUS_CODE.NotFound);
	},
});

// ---------------------------------------------------------------------------
// 409 — collision (two open-enrollment confirmed leagues share a code)
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: two confirmed open-enrollment leagues sharing the same entry_code return 409", async () => {
		// The ambiguous state cannot be REACHED through the API:
		// HandleCreateLeague refuses a code any open league already holds
		// (entry_code_taken). This test therefore pins both halves —
		// the create-time guard, and that the lookup's 409 still protects
		// joiners from an ambiguity the guard cannot prevent (older rows, or a
		// pending-vs-pending race the handler documents as residual), which we
		// manufacture the only way left: directly in SQL.
	const creator1 = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator1);
	const a = await utils.createLeague(creator1, {
		entry_code: COLLISION_CODE,
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(a, STATUS_CODE.Created);

	// Half one: the duplicate create is refused outright.
	const creator2 = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator2);
	const refused = await utils.createLeague(creator2, {
		entry_code: COLLISION_CODE,
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(refused, STATUS_CODE.Conflict);
	assert(
		(refused.error ?? "").includes("entry_code_taken"),
		`Expected entry_code_taken; got: ${refused.error}`,
	);

	// Half two: force the pre-guard ambiguity in SQL and prove lookup still 409s.
	const b = await utils.createLeague(creator2, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(b, STATUS_CODE.Created);
	await psql(
		`UPDATE leagues SET entry_code = '${COLLISION_CODE}' WHERE id = '${b.data!.league_id!}';`,
		{ aligned: false },
	);

	const { api } = await freshAuthedApi();
	const lookup = await api.getLeagueByCode(COLLISION_CODE);
	utils.assertResponse(lookup, STATUS_CODE.Conflict);
	assert(
		typeof lookup.error === "string" && lookup.error.toLowerCase().includes("ambiguous"),
		`Expected 'ambiguous' in error; got: ${lookup.error}`,
	);
});

// ---------------------------------------------------------------------------
// 404 — code matches a closed-enrollment confirmed league
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: code matching a closed-enrollment league returns 404", async () => {
	const creator = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator);

	const create = await utils.createLeague(creator, {
		entry_code: CLOSED_CODE,
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(create, STATUS_CODE.Created);

	const { api } = await freshAuthedApi();
	utils.assertResponse(await api.getLeagueByCode(CLOSED_CODE), STATUS_CODE.OK);

	// Close enrollment in the DB. The leagues_check constraint wants
	// enrollment_start < enrollment_end = start_time < end_time.
	await psql(
		`UPDATE leagues SET enrollment_start = now() - interval '2 hours', enrollment_end = now() - interval '1 hour', start_time = now() - interval '1 hour' WHERE id = '${create.data!.league_id!}'`,
		{ aligned: false },
	);

	const lookup = await api.getLeagueByCode(CLOSED_CODE);
	utils.assertResponse(lookup, STATUS_CODE.NotFound);
});

// ---------------------------------------------------------------------------
// 401 — unauthenticated (no JWT at all → uses raw fetch since apilib.Api
// always injects an Authorization header once setAuthProvider is set).
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: unauthenticated request returns 401", async () => {
	const resp = await fetch(`${config.BASE_URL}/leagues/by-code/AAAA00`, {
		method: "GET",
	});
	assertEquals(resp.status, STATUS_CODE.Unauthorized);
	await resp.body?.cancel();
});

// ---------------------------------------------------------------------------
// POST /leagues/{id}/join still works after a lookup — handoff is unbroken
// ---------------------------------------------------------------------------

Deno.test("API - issue-86: caller can complete join via existing POST /leagues/{id}/join after lookup", async () => {
	const creator = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator);
	const ec = randCode("HAND"); // issue #138: full-entropy code so the by-code lookup is never ambiguous
	const league = await utils.createLeague(creator, {
		entry_code: ec,
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);
	const leagueId = league.data!.league_id!;

	const joinerApi = new apilib.Api(config.BASE_URL);
	const joinerUser = await utils.randUser(joinerApi);

	// 1. Look up by code → 200 with the league id
	const lookup = await joinerApi.getLeagueByCode(ec);
	utils.assertResponse(lookup, STATUS_CODE.OK);
	assertEquals(lookup.data!.id, leagueId);

	// 2. Drive the existing join flow with the id from step 1 — must succeed.
	const joinResp = await utils.joinLeague(joinerApi, lookup.data!.id, joinerUser!.privy_user_id, {
		entry_code: ec,
		wallet_address: "0x3C44CdDdB6a900fA2b585dd299e03d12FA4293BC", // Hardhat #2 (issue #138 join wallet for lookup_by_code_test)
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);
});
