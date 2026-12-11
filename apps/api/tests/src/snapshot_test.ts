import { assert } from "@std/assert";
import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

// The dev stack (dev/up.sh) runs the scheduler as a plain process on a
// 10-minute tick, so both tests below drive the scheduler dev API directly:
//
//   1. the deterministic injection path (POST /snapshots/mock →
//      CoinSnapshot.CreateBulk) — always runs; no external dependency.
//   2. the REAL price-fetch path (POST /snapshots/run/:id → snapshotLeague →
//      CoinGecko → CreateBulk) — only when the stack has a CoinGecko key.
//      Keyless, the demo tier 429s within a few calls, so this skips cleanly
//      rather than failing on someone else's rate limit.
//
// Both assert the dev API's status: a failed snapshot that answered 200 with
// an empty body would let the suite proceed against state that was never
// created.

const COINS = [
	"bitcoin", "ethereum", "solana", "cardano", "ripple",
	"polkadot", "dogecoin", "litecoin", "tron", "stellar",
];

async function countSnapshots(coin: string) {
	const output = await psql(`SELECT count(*) FROM coin_snapshots WHERE coin_id = '${coin}'`);
	const count = parseInt(output, 10);
	assert(!isNaN(count), `Failed to parse count from output: ${output}`);
	return count;
}

async function createSnapshotLeague(): Promise<string> {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const createResp = await utils.createLeague(api, {
		mode: "manual",
		coins: COINS,
		enrollment_start: new Date(now.getTime() - 60 * 60 * 1000),
		enrollment_end: new Date(now.getTime() + 60 * 60 * 1000),
		end_time: new Date(now.getTime() + 3 * 60 * 60 * 1000),
	});
	assert(createResp.error === null, `createLeague failed: ${createResp.error}`);
	return createResp.data!.league_id!;
}

Deno.test("Scheduler - Coin Snapshotting (dev injection path)", async () => {
	await createSnapshotLeague();

	const count_before = await countSnapshots("bitcoin");

	const mockApi = new apilib.MockApi(config.MOCK_BASE_URL);
	const resp = await mockApi.mockSnapshots(
		COINS.map((coin) => ({ time: new Date(), coin, value: 1234.5 })),
	);
	// A dev-API failure is a hard failure: proceeding past one would assert
	// against state the scheduler never wrote.
	assert(resp.error === null, `dev-api mock snapshot failed (${resp.status}): ${resp.error}`);

	// The scheduler's own 10-minute tick may race in an extra snapshot, so
	// assert "at least one more" rather than "exactly one more".
	const count_after = await countSnapshots("bitcoin");
	assert(
		count_after >= count_before + 1,
		`Expected at least one more snapshot for bitcoin: ${count_after} vs ${count_before}`,
	);
});

Deno.test({
	name: "Scheduler - Coin Snapshotting (live CoinGecko fetch)",
	// Data-dependent skip leaves the createLeague fetches accounted for, but the
	// early return trips deno's leak detector on the skip path.
	sanitizeResources: false,
	sanitizeOps: false,
	fn: async () => {
		// Two ways this path can be exercised: a real key, or the local fixture
		// the stack normally boots with (dev.coingecko_base_url). Either one
		// makes GetCoinsByIDs able to answer; with NEITHER, the keyless demo
		// tier 429s within ~3 calls, which is a hard failure here by design.
		// dev/up.sh sets the fixture, so this case runs on a default local
		// stack.
		if (!env.COINGECKO_KEY_CONFIGURED && !env.COINGECKO_STUBBED) {
			console.warn(
				"live-snapshot: stack has neither a CoinGecko key (LF_COINGECKO_KEY) nor the local " +
					"fixture (dev.coingecko_base_url) configured at dev/up.sh time; skipping the real " +
					"price-fetch path — the keyless demo tier rate-limits it.",
			);
			return;
		}

		const leagueId = await createSnapshotLeague();
		const count_before = await countSnapshots("bitcoin");

				// snapshotLeague → GetCoinsByIDs → CreateBulk. The dev API's errors
				// middleware surfaces a 429/HTTP failure in there as a real non-2xx here.
		const mockApi = new apilib.MockApi(config.MOCK_BASE_URL);
		const resp = await mockApi.snapshot(leagueId);
		assert(resp.error === null, `dev-api snapshot run failed (${resp.status}): ${resp.error}`);

		const count_after = await countSnapshots("bitcoin");
		assert(
			count_after >= count_before + 1,
			`Expected at least one more snapshot for bitcoin: ${count_after} vs ${count_before}`,
		);
	},
});
