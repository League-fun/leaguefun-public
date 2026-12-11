/**
 * The two things the scheduler refactor must not lose, proven on a live stack.
 *
 * The unit and integration suites already pin both against a production-shaped
 * census (`apps/api/pkg/schedule`). What they cannot reach is the whole path at
 * once: the engine claiming a fire, the voucher, the chain, the league row, and
 * the queries the profile reads back. That is what this file is for.
 *
 *   1. THE LEAGUE SEQUENTIAL ID. `scheduled_jobs.next_index` renders the "#N"
 *      suffix. Issue #217 re-minted a whole mainnet wave because identity came
 *      from a rendered name, and because the seed read one name prefix while
 *      the rows carried two.
 *   2. THE PLAYER WAVE STREAK. `badges.ComputeStreak` groups by
 *      `leagues.wave_id`. Every league of one wave has to share one id, or a
 *      player who joined the wave stops counting as having joined it.
 *
 * WHY THE DEV SEAM. These tests need a fire to happen NOW, on a schedule they
 * control. So the suite drives the engine through `POST /schedule/tick`, which
 * reuses `runScheduleEngine` and `scheduleTiers` rather than reimplementing
 * either. `POST /schedule/jobs` stores each job paused, so the live league
 * tick, which runs every minute over enabled jobs, never claims these fires.
 */

import { assert, assertEquals } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";
import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

/** Escape a SQL string literal. The legacy season token is an apostrophe. */
const sqlText = (v: string) => v.replaceAll("'", "''");

/** A run-scoped suffix: this database is shared with every other suite. */
const runId = () => crypto.randomUUID().slice(0, 8);

interface JobSpec {
	display_name: string;
	interval_seconds: number;
	anchor_seconds_ago: number;
	enrollment_seconds?: number;
	league_seconds?: number;
	round_seconds?: number;
	entry_fee_cents?: number;
	wave_key?: string;
	exclude_from_waves?: boolean;
}

interface CreatedJob {
	id: string;
	display_name: string;
	next_index: number;
	next_fire_at: string;
}

interface PlannedMint {
	name: string;
	fire_at: string;
	wave_id: string | null;
	index: number;
}

async function createJob(spec: JobSpec): Promise<CreatedJob> {
	const res = await fetch(`${config.MOCK_BASE_URL}/schedule/jobs`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			enrollment_seconds: 1800,
			league_seconds: 3600,
			round_seconds: 900,
			entry_fee_cents: 500,
			...spec,
		}),
	});
	// One read: a template literal evaluates its parts eagerly, so putting
	// `await res.text()` in the assertion message consumes the body whether the
	// assertion fires or not.
	const text = await res.text();
	assertEquals(res.status, 200, `create job: ${text}`);
	return JSON.parse(text) as CreatedJob;
}

/**
 * The address the scheduler mints as.
 *
 * Anvil #0 holds SIGNER_ROLE (`dev/entrypoints/configgen.sh` writes
 * `gateway_signer_private_key: $ANVIL0_KEY`), and it is also this suite's
 * default create wallet, so any file that has not called `useCreateWallet`
 * issues vouchers against the same `_nonces[caller]` counter.
 */
const SCHEDULER_SIGNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

/**
 * Run one engine tick, holding the signer's voucher lock.
 *
 * The lock is not decoration. The Gateway checks `voucher.nonce ==
 * _nonces[msg.sender]` exactly, `scheduleTiers` reads that nonce once per batch,
 * and `deno test --parallel` runs this file beside others that create leagues
 * as the same address. Without the lock a batch loses the nonce mid-flight and
 * three of four leagues revert — measured. `utils.createLeague` and
 * `utils.joinLeague` already take it per wallet; the scheduler's own mint is the
 * one path that did not, because it goes through the tick rather than the API.
 */
async function tick(jobId?: string): Promise<PlannedMint[]> {
	return await utils.withWalletVoucherLock(SCHEDULER_SIGNER, async () => {
		const path = jobId ? `/schedule/tick/${jobId}` : "/schedule/tick";
		const res = await fetch(`${config.MOCK_BASE_URL}${path}`, { method: "POST" });
		const text = await res.text();
		assertEquals(res.status, 200, `tick: ${text}`);
		return (JSON.parse(text).planned ?? []) as PlannedMint[];
	});
}

/** How many leagues carry this name prefix. */
async function leagueCount(prefix: string): Promise<number> {
	return Number(
		await scalar(`SELECT count(*) FROM leagues WHERE name LIKE '${sqlText(prefix)}%'`),
	);
}

/**
 * Seed one league the way the pre-refactor planner wrote them: a rendered name, a
 * wave id, and no structural identity. `contract_league_id` stays NULL so this
 * cannot collide with the chain ids the rest of the suite uses.
 */
async function seedHistoricLeague(name: string, opts: { waveId?: string; hoursAgo?: number } = {}) {
	const hoursAgo = opts.hoursAgo ?? 48;
	const wave = opts.waveId ? `'${opts.waveId}'` : "NULL";
	await psql(`
		INSERT INTO leagues (name, enrollment_start, enrollment_end, start_time, end_time,
		                     entry_fee, supported_coins, league_type, prize_pool, wave_id, deployment_id)
		VALUES ('${sqlText(name)}',
		        NOW() - interval '${hoursAgo} hours',
		        NOW() - interval '${hoursAgo - 1} hours',
		        NOW() - interval '${hoursAgo - 1} hours',
		        NOW() - interval '${hoursAgo - 2} hours',
		        500, '{bitcoin,ethereum,solana}', 'scheduled', '0', ${wave},
		        (SELECT id FROM chain_deployments WHERE registry_key = 'local-evm'))`);
}

async function leagueNamesLike(prefix: string): Promise<string[]> {
	const out = await psql(
		`SELECT name FROM leagues WHERE name LIKE '${sqlText(prefix)}%' ORDER BY name`,
		{ aligned: false },
	);
	return out ? out.split("\n").map((s) => s.trim()).filter(Boolean) : [];
}

async function scalar(query: string): Promise<string> {
	return (await psql(query, { aligned: false })).trim();
}

// ── 1. the league sequential id ──────────────────────────────────────────────

// The engine continues the number history already carries, and stamps the
// league with the fire that produced it.
Deno.test("Scheduler - the engine continues the league sequence, and a replay mints nothing", async () => {
	const base = `E2E Seq ${runId()}`;
	await seedHistoricLeague(`${base} - #41`);

	const job = await createJob({
		display_name: base,
		interval_seconds: 3600,
		anchor_seconds_ago: 3700, // the first fire sits 100s in the past: due, window open
	});
	assertEquals(job.next_index, 42, "SeedNextIndex did not continue the history");

	const planned = await tick();
	const mine = planned.filter((p) => p.name.startsWith(base));
	assertEquals(mine.length, 1, `one mint expected, got ${JSON.stringify(planned)}`);
	assertEquals(mine[0].name, `${base} - #42`);
	assertEquals(mine[0].index, 42);

	const stamped = await scalar(
		`SELECT count(*) FROM leagues WHERE name = '${sqlText(base)} - #42'
		   AND schedule_job_id = '${job.id}' AND scheduled_fire_at IS NOT NULL`,
	);
	assertEquals(stamped, "1", "the minted league carries no structural identity");

	// Rewind the cursor the way a restored backup would, and tick again. The
	// unique index on (job_id, fire_at) is what refuses the replay — not where
	// last_fire_at happens to sit. This is issue #217.
	await psql(
		`UPDATE scheduled_jobs SET last_fire_at = anchor_at - interval '1 hour'
		  WHERE id = '${job.id}'`,
	);
	await tick();

	assertEquals(
		await leagueNamesLike(base),
		[`${base} - #41`, `${base} - #42`],
		"a rewound cursor minted the fire a second time",
	);
	assertEquals(
		await scalar(`SELECT next_index FROM scheduled_jobs WHERE id = '${job.id}'`),
		"43",
		"the refused replay still burned a display number",
	);
});

// The rows minted before the season token was dropped coexist with the ones
// after it, and nothing renamed them. Reading one prefix returns 0 and mints
// "#1" beside an existing "#41": no unique index fires, because the full
// strings differ. That is the whole of issue #217's seeding half.
Deno.test("Scheduler - a legacy '26 name does not restart the sequence", async () => {
	const base = `E2E Legacy ${runId()}`;
	await seedHistoricLeague(`${base} '26 - #41`);

	const job = await createJob({
		display_name: base,
		interval_seconds: 3600,
		anchor_seconds_ago: 3700,
	});
	assertEquals(job.next_index, 42, "the retired season token was not read");

	const planned = (await tick()).filter((p) => p.name.startsWith(base));
	assertEquals(planned.length, 1);
	assertEquals(
		planned[0].name,
		`${base} - #42`,
		"the new league restarted the sequence beside the legacy row",
	);
});

// ── 2. the player wave streak ────────────────────────────────────────────────

// Three staggered slots are ONE wave. `ComputeStreak` groups by wave_id, so a
// slot that lands in a wave of its own stops counting as the wave a player
// joined.
Deno.test("Scheduler - the slots of one wave share a single wave id", async () => {
	const run = runId();
	const waveKey = `e2e-wave-${run}`;
	const names = [`E2E Slot A ${run}`, `E2E Slot B ${run}`, `E2E Slot C ${run}`];

	// Staggered anchors, one period, one wave key — production's shape.
	for (const [i, display_name] of names.entries()) {
		await createJob({
			display_name,
			interval_seconds: 3600,
			anchor_seconds_ago: 3700 + i * 60,
			wave_key: waveKey,
		});
	}
	// A job on its own key must NOT join them, or the assertion below would
	// pass for a wave id that groups everything.
	const loner = `E2E Loner ${run}`;
	await createJob({
		display_name: loner,
		interval_seconds: 3600,
		anchor_seconds_ago: 3700,
		wave_key: `e2e-loner-${run}`,
	});

	// One tick. The lock makes that deterministic, so a second attempt would
	// hide a real failure rather than absorb a scheduling accident.
	const all = [...names, loner];
	const planned = await tick();
	for (const name of all) {
		assertEquals(await leagueCount(name), 1, `${name} was not minted exactly once`);
	}

	// The grouping every streak is counted from: one wave across the slots.
	const waveIDs = new Set(
		planned.filter((p) => names.some((n) => p.name.startsWith(n))).map((p) => p.wave_id),
	);
	assertEquals(waveIDs.size, 1, `the slots split into ${waveIDs.size} waves`);

	const lonerPlan = planned.find((p) => p.name.startsWith(loner));
	assert(lonerPlan, "the control job was never planned");
	assert(
		!waveIDs.has(lonerPlan.wave_id),
		"a different wave key produced the same wave id",
	);

	// The streak reads this shape, not the planner's output: one row per wave.
	const rows = await scalar(
		`SELECT count(*) FROM (
		   SELECT wave_id FROM leagues
		    WHERE name LIKE 'E2E Slot%${run}%' GROUP BY wave_id) g`,
	);
	assertEquals(rows, "1", "GROUP BY wave_id sees more than one wave");
});

Deno.test("Scheduler - excluded jobs report a null wave in the dev tick", async () => {
	const run = runId();
	const job = await createJob({
		display_name: `E2E Excluded ${run}`,
		interval_seconds: 3600,
		anchor_seconds_ago: 3700,
		wave_key: `e2e-excluded-${run}`,
		exclude_from_waves: true,
	});

	const planned = await tick(job.id);
	assertEquals(planned.length, 1);
	assertEquals(planned[0].wave_id, null);
});

// The cutover changes who generates a wave id, not what one means. A player
// with a planner-era wave behind them and an engine-era wave in front has a
// streak of 2 — nothing else in the suite spans both id schemes.
Deno.test("Scheduler - a streak survives the cutover between the two planners", async () => {
	const run = runId();
	const waveKey = `e2e-streak-${run}`;

	// The engine-era wave first, so its enrollment is the most recent.
	const display = `E2E Streak ${run}`;
	await createJob({
		display_name: display,
		interval_seconds: 3600,
		anchor_seconds_ago: 3700,
		wave_key: waveKey,
	});
	const planned = (await tick()).filter((p) => p.name.startsWith(display));
	assertEquals(planned.length, 1, "the engine-era wave was not minted");

	// A planner-era wave behind it: a rendered name, an id from nowhere in
	// particular, and no job. This is every league on the box today.
	const plannerWave = crypto.randomUUID();
	const plannerName = `E2E Streak Past ${run} - #1`;
	await seedHistoricLeague(plannerName, { waveId: plannerWave, hoursAgo: 6 });

	// One user, joined to both. The user comes through the real registration
	// path; only the two participations are seeded, because the join flow is
	// leagues_test.ts's subject and an on-chain join would prove nothing extra
	// about wave grouping.
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user, "registration returned no user");
	// Identity is the Privy DID (invariant 1): users has no surrogate id, and
	// league_participants.user_id carries the DID itself.
	const userId = user.privy_user_id;
	await psql(`
		INSERT INTO league_participants (league_id, user_id, captain, players, wallet_address)
		SELECT id, '${sqlText(userId)}', 'bitcoin', '{ethereum,solana}', '0xe2e0000000000000000000000000000000000001'
		  FROM leagues
		 WHERE name IN ('${sqlText(plannerName)}', '${sqlText(planned[0].name)}')`);

	const joined = await scalar(
		`SELECT count(DISTINCT l.wave_id) FROM league_participants p
		   JOIN leagues l ON l.id = p.league_id
		  WHERE p.user_id = '${sqlText(userId)}' AND l.wave_id IS NOT NULL`,
	);
	assertEquals(joined, "2", "the two waves did not read back as two");

	const resp = await api.getStreak();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(resp.data, "no streak body");
	assert(
		resp.data.current_streak >= 2,
		`streak = ${resp.data.current_streak}, want at least 2 — the cutover split the run`,
	);
});
