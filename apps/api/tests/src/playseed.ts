/**
 * playseed.ts — the boot step that makes the local stack PLAYABLE, not merely up.
 *
  * THE REQUIREMENT: "when you run dev/up.sh there is always one league ACTIVE (owner, 2026-09-01).
  * with 3 participants and one UPCOMING with 2 participants, so I can be the
  * third."
  *
  * Without it a fresh boot leaves two scheduled leagues with ZERO participants
  * in them, and every screen that needs other players — standings, matches,
  * next-match, the participant count on a league card — renders its empty
  * state. A local stack that boots into an empty lobby is one where the
  * interesting screens are never looked at.
 *
 * WHY IT LIVES IN THE DENO SUITE RATHER THAN IN SHELL OR GO
 *
 * A participant is not a row. It is a drafted team plus an on-chain
 * `applyLeague` that the scheduler observes and promotes — INSERTing into
 * league_participants would produce five players with no chain entry, no
 * voucher, no prize claim, and the money screens would lie. The one
 * implementation of "join a league for real" already exists: `utils.joinLeague`,
 * which the API e2e suite drives on every signoff. This reuses it verbatim
 * (invariant 6), so the seed cannot drift from the path the gate exercises.
 *
 * It is a sibling of `matchmaking.ts` and `dev.ts` — standalone drivers in the
 * suite's directory, run through deno.json tasks rather than by `deno test`.
 *
 * WHY THE MERGE GATE DOES NOT RUN IT
 *
 * `dev/e2e.sh` and `dev/e2e-web.sh` both boot with LF_DEV_SEED_PLAY=0, and that
 * is deliberate rather than a cost saving:
 *
 *   - The browser suite's fixture IS the untouched seeded pair. `openDraft`
 *     clicks the first "Pick your team" on the grid and asserts against the
  *     PAID league's draft screen (the two-click join); this seed
 *     takes that league out of enrollment on purpose, which would change what
 *     the gate is measuring.
 *   - The API suite starts by unlinking every leagues row from the chain
 *     (`reset_chain_state.ts`), so anything seeded before it would be
 *     half-real by the time the tests ran.
 *
 * The seed is dev ergonomics. The gate is the gate. Keeping them apart means a
 * change to one can never quietly move the other.
 *
 * IDEMPOTENCE is by STATE, not by a marker row, and it is checked TWICE because
 * there are two states worth recognising:
 *
 *   1. FINISHED — the requirement above already holds (an active league with
 *      >= 3 participants and an enrolling one with >= 2). Nothing to do.
 *      `dev/up.sh --keep-db` reboots into the same two leagues rather than a
 *      growing pile of them.
 *   2. SEATED BUT NOT SHIFTED — the joins landed and the run died before
  *      `makeActive`/`holdEnrollmentOpen`. State 1 does not see this (no league
  *      is active yet), so a naive rerun would re-seat the whole roster: five
  *      FRESH Privy DIDs carrying the SAME usernames, which is either five extra
  *      participants or a mid-boot failure on the duplicate join. `planSeats`
  *      closes it by asking each target league how many seats it has already
 *      taken and seating only the difference — which for a fully seeded league
 *      is none, so the run proceeds straight to the time shift and finishes
 *      what the dead one started.
 *
 * A PARTIALLY seated league (0 < taken < target) is refused rather than topped
 * up. Reruns are safe here precisely because the roster is all-or-nothing per
 * league; "add the missing two" would have to decide WHICH two, and getting
 * that wrong writes a participant nobody can account for into a money path.
 * Purging is one command and always correct, so the script says so and stops.
 */

import { assert } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";

import type { League } from "../../../../packages/core/src/api/types.ts";
import { leaguePhase } from "../../../../packages/core/src/leagues.ts";

import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";
import * as utils from "./utils.ts";
import { devSetXP } from "./dev.ts";
import { psql } from "./db.ts";

const HOUR_MS = 60 * 60 * 1000;
/** The XP a free public league needs; the API's handlers.FreeLeagueMinXP. */
const FREE_LEAGUE_MIN_XP = 100;
const MINUTE_MS = 60 * 1000;

/**
 * How long the two seeded leagues stay in the state this script puts them in.
 *
  * The requirement says "always", and the seeded enrollment window is 30
 * minutes wide (`dev/entrypoints/configgen.sh`). A stack left up over lunch
 * would otherwise have nothing joinable in it — which is exactly the failure
 * `apps/web/tests/e2e/stack.ts` already apologises for in its timeout message.
 * A day is long enough that "boot it in the morning, play with it all day"
 * holds, and short enough that the leagues are still obviously fixtures.
 */
const PLAYABLE_WINDOW_MS = 24 * HOUR_MS;

/**
 * The five synthetic players, in join order: three into the active league, two
 * into the enrolling one.
 *
 * They have NAMES and DISTINCT MASCOTS because the point is to see the app as a
 * player meets it, and `test-user-3f2a…` with a fallback initial circle is not
 * that. `pfp_index` is 1-indexed over the ten mascots in
 * `apps/web/src/lib/playerMascot.ts`; anything outside 1..10 falls back to the
 * generated circle, so these stay inside it.
 */
const ROSTER = [
	{ username: "satoshi_stacks", pfpIndex: 2, wallet: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }, // anvil #1
	{ username: "wizzer", pfpIndex: 3, wallet: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" }, // anvil #2
	{ username: "eva_onchain", pfpIndex: 4, wallet: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }, // anvil #3
	{ username: "cap_hodl", pfpIndex: 5, wallet: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" }, // anvil #4
	{ username: "lello_moons", pfpIndex: 6, wallet: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc" }, // anvil #5
] as const;

/**
 * Baseline prices written at the active league's (shifted) start, one per test
 * coin — a spread of a few percent either side of 1000.
 *
 * BOTH halves of that are load-bearing, and both are dictated by the price
 * fixture rather than chosen for flavour. Scoring is percentage change from the
 * baseline at start_time to the current snapshot, and the stack's canned
 * CoinGecko (`apps/api/scheduler/dev-coingecko.go`) serves **exactly 1000 for
 * every coin, always**. So:
 *
 *   - The spread has to live HERE. A flat baseline against a flat fixture
 *     scores every team identically and the standings render as a five-way tie
 *     — populated, and visually indistinguishable from broken.
  *   - The spread has to be SMALL, and centred on 1000. Real-looking prices
  *     (bitcoin at 60000, cardano at 0.45) against a fixture pinned at 1000
  *     score as −98% and +222,122%: a
 *     leaderboard reading `lp 250718.38` looks like a bug, because there is no
 *     way to tell it from one.
 *
 * ±6% gives three teams that separate cleanly and still read as a crypto week.
 */
const BASELINE_PRICES: Record<string, number> = {
	bitcoin: 943,
	ethereum: 1058,
	solana: 981,
	cardano: 1026,
	ripple: 995,
	polkadot: 1041,
	dogecoin: 967,
	litecoin: 1012,
	tron: 989,
	stellar: 1034,
};

const say = (msg: string) => console.log(`\x1b[1;32m[playseed]\x1b[0m ${msg}`);
const warn = (msg: string) => console.warn(`\x1b[1;33m[playseed] WARN:\x1b[0m ${msg}`);

async function listLeagues(): Promise<League[]> {
	const resp = await fetch(`${config.BASE_URL}/leagues`);
	assert(resp.ok, `GET /leagues failed: ${resp.status}`);
	return await resp.json() as League[];
}

/**
  * Is the requirement already satisfied? This is the whole idempotence
 * story — see the file header.
 *
 * "Active" and "enrolling" are `packages/core`'s own `leaguePhase`, imported
 * rather than restated (invariant 6). The web app draws its Join button from
 * that function, so this seed and the screen it exists to populate cannot
 * disagree about which league is joinable — which is the entire claim being
 * made here.
 */
function alreadyPlayable(leagues: League[], nowMs: number): boolean {
	const active = leagues.some((l) => leaguePhase(l, nowMs) === "active" && l.participant_count >= 3);
	const enrolling = leagues.some((l) => leaguePhase(l, nowMs) === "enrolling" && l.participant_count >= 2);
	return active && enrolling;
}

/**
 * A league id is about to be spliced into SQL. It comes from our own API, so
 * this is belt-and-braces rather than a live threat — but `db.ts`'s transport
 * has no parameter binding, and an unvalidated id reaching `psql -c` is the
 * shape of the bug nobody wants to find later.
 */
function assertUuid(id: string): string {
	assert(
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
		`refusing to build SQL with a non-UUID league id: ${id}`,
	);
	return id;
}

/** ISO-8601 in UTC, which postgres accepts as a timestamptz literal. */
const ts = (d: Date) => d.toISOString();

/**
 * Draft a distinct-but-overlapping team for each player: a rotating captain and
 * the four coins after it. Overlap is the point — two players holding some of
 * the same coins is what makes a head-to-head match read as a contest rather
 * than as two unrelated portfolios.
 */
function teamFor(seat: number): { captain: string; players: string[] } {
	const coins = env.TEST_COINS;
	const rotated = [...coins.slice(seat), ...coins.slice(0, seat)];
	return { captain: rotated[0], players: rotated.slice(1, 5) };
}

/**
 * Thrown when a league is partway through being seeded. Its own type so the
 * runner can print it as an instruction rather than as a crash.
 */
export class PartiallySeededError extends Error {
	constructor(leagueName: string, taken: number, target: number) {
		super(
			`"${leagueName}" is partway seeded: ${taken} of ${target} seats are taken. ` +
				`A previous run died mid-join, and topping it up would have to guess which players are missing — ` +
				`so this refuses rather than write a participant nobody can account for. ` +
				`Purge and boot cleanly: ./dev/up.sh (no --keep-db).`,
		);
		this.name = "PartiallySeededError";
	}
}

/**
 * Which of `seats` still need joining, given how many are already taken.
 *
 * Pure, and separated out because it is the whole of the idempotence rule and
 * the part worth testing without a stack:
 *
 *   - `taken === 0`      → seat everyone (the ordinary fresh boot)
 *   - `taken >= target`  → seat nobody; the caller still runs the time shift,
 *                          which is how a run that died between the joins and
 *                          the shift gets finished rather than repeated
 *   - otherwise          → refuse (see PartiallySeededError)
 */
export function planSeats(
	taken: number,
	seats: readonly number[],
	leagueName: string,
): readonly number[] {
	if (taken >= seats.length) return [];
	if (taken > 0) throw new PartiallySeededError(leagueName, taken, seats.length);
	return seats;
}

/**
 * How many seats in `league` are taken or in the process of being taken.
 *
 * Deliberately NOT `league.participant_count`, which counts only PROMOTED
 * participants — the rows `handlePlayerApplied` writes once the on-chain
 * applyLeague has been observed. A run killed between `POST /join` and that
 * promotion leaves a `pending_league_participants` row holding a seat and an
 * unconsumed voucher bound to that wallet's nonce, and the API's replay branch
 * would hand a rerun the very same voucher to submit again. Counting only the
 * promoted rows would call that seat empty, which is the exact half-finished
 * state this guard exists to notice.
 */
async function seatsTaken(league: League): Promise<number> {
	const id = assertUuid(league.id);
	const out = await psql(
		`SELECT (SELECT count(*) FROM league_participants WHERE league_id = '${id}') ` +
			`+ (SELECT count(*) FROM pending_league_participants WHERE league_id = '${id}')`,
	);
	const n = Number.parseInt(out.trim(), 10);
	assert(Number.isInteger(n), `could not read the seat count for ${league.name}: ${out}`);
	return n;
}

/** Register one synthetic player and join them to `leagueId` for real. */
async function seatPlayer(seat: number, leagueId: string, leagueName: string): Promise<void> {
	const { username, pfpIndex, wallet } = ROSTER[seat];
	const api = new apilib.Api(config.BASE_URL);

	// randUser mints a fresh Privy DID + dev JWT and registers it — the same
	// registration the e2e suite uses, with the name and mascot passed in.
	await utils.randUser(api, pfpIndex, username);
	// The free league needs 100 XP (docs/DECISIONS.md, 2026-11-20, row 1).
	// The paid league ignores it.
	await devSetXP(api, FREE_LEAGUE_MIN_XP);

	const { captain, players } = teamFor(seat);
	const resp = await utils.joinLeague(api, leagueId, undefined, { captain, players, wallet_address: wallet });
	assert(
		resp.status === STATUS_CODE.OK,
		`"${username}" could not join ${leagueName}: ${resp.status} ${resp.error}`,
	);
	say(`  ${username} joined ${leagueName} (captain ${captain}, ${wallet.slice(0, 8)}…)`);
}

/** Fill whatever seats `league` is still missing, or say why none are needed. */
async function seatAll(league: League, seats: readonly number[], label: string): Promise<void> {
	const todo = planSeats(await seatsTaken(league), seats, league.name);
	if (todo.length === 0) {
		say(`${label} already has its ${seats.length} players — skipping the joins`);
		return;
	}
	say(`seating ${todo.length} players in ${label}`);
	for (const seat of todo) await seatPlayer(seat, league.id, league.name);
}

/**
 * Move `league` into its ACTIVE phase and keep it there for a day.
 *
 * A league cannot be joined once enrollment has closed, so the only way to a
 * populated active league is: join while it is open, THEN move the clock. The
 * shift is backwards by one matchmaking interval plus slack, so round 1 is due
 * and the matchmaker has something to do the moment it looks.
 *
 * Only the database moves. The Gateway stores no league timing at all (its only
 * clock is the per-voucher `deadline`), so there is nothing on-chain for these
 * timestamps to disagree with.
 */
async function makeActive(league: League, now: Date): Promise<Date> {
	const id = assertUuid(league.id);
	const enrollmentWindowMs = Date.parse(league.enrollment_end) - Date.parse(league.enrollment_start);
	const intervalMs = env.MATCHMAKING_INTERVAL_HOURS * HOUR_MS;

	const startedAt = new Date(now.getTime() - intervalMs - 5 * MINUTE_MS);
	const enrollmentOpened = new Date(startedAt.getTime() - enrollmentWindowMs);
	const endsAt = new Date(now.getTime() + PLAYABLE_WINDOW_MS);

	// enrollment_end == start_time is a schema invariant the create handler
	// enforces (apps/api/api/handlers/leagues.go) — keep it here too.
	await psql(
		`UPDATE leagues SET enrollment_start = '${ts(enrollmentOpened)}', ` +
			`enrollment_end = '${ts(startedAt)}', start_time = '${ts(startedAt)}', ` +
			`end_time = '${ts(endsAt)}' WHERE id = '${id}'`,
		{ tuplesOnly: false },
	);
	return startedAt;
}

/**
 * Hold `league` open for enrollment for a day, so there is always a seat free.
 *
 * enrollment_start is left alone: it is already in the past, which is what puts
 * the league in the `enrolling` phase — the one the UI draws a Join button on.
 */
async function holdEnrollmentOpen(league: League, now: Date): Promise<void> {
	const id = assertUuid(league.id);
	const closesAt = new Date(now.getTime() + PLAYABLE_WINDOW_MS);
	const endsAt = new Date(closesAt.getTime() + PLAYABLE_WINDOW_MS);

	await psql(
		`UPDATE leagues SET enrollment_end = '${ts(closesAt)}', start_time = '${ts(closesAt)}', ` +
			`end_time = '${ts(endsAt)}' WHERE id = '${id}'`,
		{ tuplesOnly: false },
	);
}

/**
 * Give the active league a scored round, so standings and matches render
 * instead of showing "no matches yet".
 *
 * BEST EFFORT, on purpose. The participants are the requirement; a played round
 * is the garnish. Scoring reaches the price fixture and the scheduler's own
 * ticks, and failing the whole boot because one of those was slow would trade a
 * usable stack for a strict one.
 */
async function playFirstRound(league: League, startedAt: Date): Promise<void> {
	const id = assertUuid(league.id);

	// Baselines AT start_time — scoring reads the snapshot at the league's start,
	// and the shift above put that instant in the past, where no tick ever ran.
	const values = env.TEST_COINS
		.map((coin) => `('${ts(startedAt)}', '${coin}', ${BASELINE_PRICES[coin] ?? 1000})`)
		.join(", ");
	await psql(
		`INSERT INTO coin_snapshots (time, coin_id, coin_value) VALUES ${values} ON CONFLICT DO NOTHING`,
		{ tuplesOnly: false },
	);

	// Snapshot "now" from the price fixture, then pair + resolve round 1.
	for (const path of [`/snapshots/run/${id}`, `/matchmake/${id}`]) {
		const resp = await fetch(`${config.MOCK_BASE_URL}${path}`, { method: "POST" });
		const body = await resp.text();
		if (!resp.ok) {
			warn(`POST ${path} returned ${resp.status} (${body.trim()}) — standings may be empty until the next tick`);
			return;
		}
	}

	const matches = await psql(`SELECT count(*) FROM matches WHERE league_id = '${id}'`);
	say(`  round 1 played — ${matches} match(es) on the board`);
}

async function main(): Promise<void> {
	const now = new Date();
	const leagues = await listLeagues();

	if (alreadyPlayable(leagues, now.getTime())) {
		say("already playable (an active league with 3 players, an open one with 2) — nothing to do");
		return;
	}

	// The two leagues the scheduler mints on a cold boot, both still enrolling.
	// The PAID one becomes the active fixture and the FREE one stays open,
	// because the free one is the seat the owner takes: joining the paid league
	// from a browser means having USDC in the Privy embedded wallet first, which
	// is an errand rather than a game.
	const enrolling = leagues.filter((l) => l.league_type === "scheduled" && leaguePhase(l, now.getTime()) === "enrolling");
	const paid = enrolling.find((l) => l.entry_fee > 0);
	const free = enrolling.find((l) => l.entry_fee === 0);

	// NOTHING TO SEED IS NOT A FAILURE. Every other step in adminseed.sh is fatal
	// and this one is too — but only for a step that went wrong, and "there is no
	// enrollable pair here" is a state rather than an error.
	//
	// It is unreachable on a fresh boot: adminseed waits for both leagues before
	// calling this, and dev/entrypoints/scheduleseed.sh anchors their schedules
	// one interval in the past, so the first tick opens enrollment at once. The way in is `--keep-db` more than a day later,
	// where the leagues this script last held open have since started and the
	// scheduler has no reason to mint a wave — a database that outlived its
	// chain, which is exactly what that flag warns it gives you. Failing the boot
	// over it would make an already-degraded mode unusable rather than merely
	// degraded, so say what is missing and leave the stack up.
	if (paid === undefined || free === undefined) {
		warn(
			`no enrollable pair of scheduled leagues to seat players in — found: ${
				enrolling.map((l) => `${l.name} (fee ${l.entry_fee})`).join(", ") || "none"
			}. The stack is up but there is nothing to join; boot without --keep-db for the playable state.`,
		);
		return;
	}

	// Seats 0-2 play the active league; 3-4 wait in the open one. Which seats
	// still need filling is asked per league rather than assumed, so a run that
	// died between the joins and the time shift below is FINISHED by the next
	// one instead of being repeated on top of itself.
	await seatAll(paid, [0, 1, 2], `"${paid.name}" (about to be the ACTIVE league)`);
	await seatAll(free, [3, 4], `"${free.name}" (stays OPEN — the third seat is yours)`);

	const startedAt = await makeActive(paid, now);
	await holdEnrollmentOpen(free, now);
	await playFirstRound(paid, startedAt);

	// Derived, not typed: a hand-written "24h" here is the kind of thing that
	// survives a change to PLAYABLE_WINDOW_MS and then quietly lies.
	const hours = PLAYABLE_WINDOW_MS / HOUR_MS;
	console.log(`
  ACTIVE    ${paid.name} — 3 players, ${paid.entry_fee / 100} USDC entry, ends in ${hours}h
  OPEN      ${free.name} — 2 players, free entry, join as the third (open for ${hours}h)
`);
}

// `import.meta.main` so `playseed_test.ts` can import planSeats without this
// file seeding a stack as a side effect of being read. `deno run
// src/playseed.ts` is unaffected — that IS the main module.
if (import.meta.main) {
	try {
		await main();
	} catch (err) {
		// A refusal is an instruction, not a crash: print the sentence and stop.
		// Anything else keeps its stack trace, which is what a real fault needs.
		if (!(err instanceof PartiallySeededError)) throw err;
		console.error(`\x1b[1;31m[playseed] REFUSING:\x1b[0m ${err.message}`);
		Deno.exit(1);
	}
}
