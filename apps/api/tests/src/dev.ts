import { assert, assertEquals, assertExists } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";

import * as env from "./env.ts";

export interface FakeDiscordGuild {
  name: string;
  roles: Array<
    { id: string; name: string; managed: boolean; permissions: string }
  >;
  channels: Array<{
    id: string;
    name: string;
    type: number;
    permission_overwrites: Array<
      { id: string; type: number; allow: string; deny: string }
    >;
  }>;
  bot_member: { user_id: string; roles: string[] };
  members: Array<{ user_id: string; roles: string[] }>;
}

export async function devSetDiscord(
  api: apilib.Api,
  discordUserID: string,
): Promise<void> {
  const response = await api.request("/dev/user/discord", {
    method: "POST",
    body: JSON.stringify({ discord_user_id: discordUserID }),
  });
  utils.assertResponse(response, 200);
}

export async function fakeDiscordPutGuild(
  guildID: string,
  guild: FakeDiscordGuild,
): Promise<void> {
  const response = await fetch(
    `${env.FAKE_DISCORD_URL}/_control/guilds/${guildID}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(guild),
    },
  );
  if (!response.ok) {
    throw new Error(
      `fake Discord guild: ${response.status} ${await response.text()}`,
    );
  }
}

export async function fakeDiscordMessages(
  channelID: string,
): Promise<unknown[]> {
  const response = await fetch(
    `${env.FAKE_DISCORD_URL}/_control/messages?channel_id=${
      encodeURIComponent(channelID)
    }`,
  );
  if (!response.ok) {
    throw new Error(
      `fake Discord messages: ${response.status} ${await response.text()}`,
    );
  }
  return await response.json() as unknown[];
}

export async function fakeDiscordSetMemberFailure(
  guildID: string,
  fail: boolean,
): Promise<void> {
  const response = await fetch(
    `${env.FAKE_DISCORD_URL}/_control/guilds/${guildID}/member-error`,
    {
      method: fail ? "POST" : "DELETE",
    },
  );
  if (!response.ok) {
    throw new Error(
      `fake Discord member failure: ${response.status} ${await response
        .text()}`,
    );
  }
}

// anvil accounts #1, #2, #3 — three distinct player wallets
const PLAYER_WALLETS = [
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", // #1
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC", // #2
  "0x90F79bf6EB2c4f870365E785982E1f101E93b906", // #3
];

// Pass `MULTI` (e.g. `deno task dev:multi`) to drive the multi-league claim:
// two leagues are created with the same three wallets so wallet #1 ends up
// with rewards in both. A single on-chain claim() settles both rows in one
// atomic UPDATE inside handleClaimed.
const MULTI = Deno.args.includes("MULTI");

// Pass `NO_PHASE_4` to skip the Phase 4 (rewards endpoint) smoke tests at the
// end of the run. Phase 4 tests create one extra league with participants but
// no distribute() to exercise the 202 path.
const NO_PHASE_4 = Deno.args.includes("NO_PHASE_4");

interface Participant {
  api: apilib.Api;
  userId: string;
  wallet: string;
}

interface LeagueSetup {
  label: string;
  leagueId: string;
  participants: Participant[];
}

async function setupLeague(
  label: string,
  opts: { distribute: boolean },
): Promise<LeagueSetup> {
  const creatorApi = new apilib.Api(config.BASE_URL);
  await utils.randUser(creatorApi);
  const leagueResp = await utils.createLeague(creatorApi, {
    mode: "manual",
    coins: [
      "bitcoin",
      "ethereum",
      "solana",
      "cardano",
      "ripple",
      "polkadot",
      "dogecoin",
      "litecoin",
      "tron",
      "stellar",
    ],
    // This walkthrough ends in the legacy distribute() and claim().
    dev_legacy_settlement: true,
  });
  utils.assertResponse(leagueResp, 201);
  const leagueId = leagueResp.data!.league_id!;
  console.log(`[${label}] League created: ${leagueId}`);

  const participants: Participant[] = [];
  for (const wallet of PLAYER_WALLETS) {
    const api = new apilib.Api(config.BASE_URL);
    const user = await utils.randUser(api);
    const joinResp = await utils.joinLeague(
      api,
      leagueId,
      user?.privy_user_id,
      {
        wallet_address: wallet,
      },
    );
    utils.assertResponse(joinResp, 200);
    console.log(`[${label}] Joined: ${user?.privy_user_id} (${wallet})`);
    participants.push({ api, userId: user!.privy_user_id, wallet });
  }

  if (opts.distribute) {
    const resp = await fetch(
      `${config.MOCK_BASE_URL}/leaderboard/${leagueId}`,
      { method: "POST" },
    );
    if (!resp.ok) {
      throw new Error(
        `[${label}] Leaderboard build failed: ${resp.status} ${await resp
          .text()}`,
      );
    }
    console.log(`[${label}] Leaderboard built + distribute() submitted`);
  } else {
    console.log(
      `[${label}] Skipping distribute() — league stays in pre-distribution state`,
    );
  }

  return { label, leagueId, participants };
}

// ─── Phase 4 (rewards endpoint) smoke tests ───────────────────────────────────

interface TestRow {
  id: string;
  name: string;
  pass: boolean;
  detail: string;
}

async function runPhase4Tests(
  distributed: LeagueSetup,
  pending: LeagueSetup,
): Promise<TestRow[]> {
  const results: TestRow[] = [];

  const record = (id: string, name: string, pass: boolean, detail: string) => {
    results.push({ id, name, pass, detail });
    console.log(`  ${pass ? "✓" : "✗"} ${id} ${name} — ${detail}`);
  };

  console.log(`\n──── Phase 4: rewards endpoint smoke tests ────`);

  // T1 — 401 path: raw fetch without Authorization header.
  try {
    const resp = await fetch(
      `${config.BASE_URL}/leagues/${crypto.randomUUID()}/rewards`,
    );
    const body = await resp.text();
    const json = body ? JSON.parse(body) : null;
    assertEquals(resp.status, 401, `expected 401, got ${resp.status}`);
    assertEquals(
      json?.error,
      "Invalid token",
      `expected {error:"Invalid token"}, got ${body}`,
    );
    record(
      "T1",
      "401 (no auth)",
      true,
      `status=401 body=${JSON.stringify(json)}`,
    );
  } catch (err) {
    record("T1", "401 (no auth)", false, (err as Error).message);
  }

  // T2 — 404 path: authenticated user, random UUID for a league that does not exist.
  try {
    const probeApi = distributed.participants[0].api;
    const r = await probeApi.getLeagueReward(crypto.randomUUID());
    assertEquals(r.status, 404, `expected 404, got ${r.status}`);
    assertEquals(
      r.error,
      "League not found",
      `expected error="League not found", got ${r.error}`,
    );
    assertEquals(
      r.data,
      null,
      `expected data=null, got ${JSON.stringify(r.data)}`,
    );
    record(
      "T2",
      "404 (random UUID)",
      true,
      `status=404 error=${JSON.stringify(r.error)}`,
    );
  } catch (err) {
    record("T2", "404 (random UUID)", false, (err as Error).message);
  }

  // T3 — 404 path: fresh registered user with no league participations, probing an
  // entry-coded league they didn't create or join. rewards.go: the visibility
  // predicate filters entry-coded leagues out for non-participants before the
  // participation check ever runs, so an outsider gets the same 404 "League not
  // found" a nonexistent league would produce — never 403, which would leak that this
  // league_id exists. Mirrors TestGetTeam_AnonymousOnPrivateLeague_404Cascade in
  // getteam_authz_test.go.
  try {
    const outsiderApi = new apilib.Api(config.BASE_URL);
    await utils.randUser(outsiderApi);
    const r = await outsiderApi.getLeagueReward(distributed.leagueId);
    assertEquals(r.status, 404, `expected 404, got ${r.status}`);
    assertEquals(
      r.error,
      "League not found",
      `expected error="League not found", got ${r.error}`,
    );
    assertEquals(
      r.data,
      null,
      `expected data=null, got ${JSON.stringify(r.data)}`,
    );
    record(
      "T3",
      "404 (outsider, D-13 visibility cascade)",
      true,
      `status=404 error=${JSON.stringify(r.error)}`,
    );
  } catch (err) {
    record(
      "T3",
      "404 (outsider, D-13 visibility cascade)",
      false,
      (err as Error).message,
    );
  }

  // T4 — 202 path: participant of a league whose distribute() has not been called.
  try {
    const participantApi = pending.participants[0].api;
    const r = await participantApi.getLeagueReward(pending.leagueId);
    assertEquals(r.status, 202, `expected 202, got ${r.status}`);
    assertEquals(r.error, null, `expected error=null, got ${r.error}`);
    assertEquals(
      r.data,
      null,
      `expected data=null (D-08 empty body → null sentinel), got ${
        JSON.stringify(r.data)
      }`,
    );
    record("T4", "202 (pre-distribute)", true, `status=202 data=null`);
  } catch (err) {
    record("T4", "202 (pre-distribute)", false, (err as Error).message);
  }

  // T5 — 200 path: winner of a distributed league.
  try {
    const winner = distributed.participants[0];
    const r = await winner.api.getLeagueReward(distributed.leagueId);
    assertEquals(r.status, 200, `expected 200, got ${r.status}: ${r.error}`);
    assertEquals(r.error, null, `expected error=null, got ${r.error}`);
    assertExists(
      r.data,
      `expected data populated, got ${JSON.stringify(r.data)}`,
    );

    const reward = r.data!;
    assertEquals(
      reward.user_id,
      winner.userId,
      `user_id mismatch: ${reward.user_id} vs ${winner.userId}`,
    );
    assertEquals(
      reward.wallet_address.toLowerCase(),
      winner.wallet.toLowerCase(),
      `wallet_address mismatch`,
    );
    assert(
      reward.amount_bps > 0 && reward.amount_bps <= 10000,
      `amount_bps out of range: ${reward.amount_bps}`,
    );
    assert(
      typeof reward.amount_usdt === "string" &&
        /^\d+$/.test(reward.amount_usdt),
      `amount_usdt not atomic-string: ${reward.amount_usdt}`,
    );
    assert(
      typeof reward.amount_usdt_decimal === "string",
      `amount_usdt_decimal not string: ${reward.amount_usdt_decimal}`,
    );
    assert(
      /^\d+\.\d+$/.test(reward.amount_usdt_decimal) ||
        /^\d+$/.test(reward.amount_usdt_decimal),
      `amount_usdt_decimal not formatted: ${reward.amount_usdt_decimal}`,
    );
    assertEquals(
      reward.claimed,
      false,
      `expected claimed=false, got ${reward.claimed}`,
    );
    assertEquals(
      reward.claimed_at,
      null,
      `expected claimed_at=null, got ${reward.claimed_at}`,
    );
    assertEquals(
      reward.claimed_tx_hash,
      null,
      `expected claimed_tx_hash=null, got ${reward.claimed_tx_hash}`,
    );

    record(
      "T5",
      "200 (winner)",
      true,
      `amount_usdt=${reward.amount_usdt} amount_usdt_decimal=${reward.amount_usdt_decimal} amount_bps=${reward.amount_bps}`,
    );
  } catch (err) {
    record("T5", "200 (winner)", false, (err as Error).message);
  }

  // T6 — End-to-end via api-lib: T2-T5 already exercise the typed client. Here we
  // confirm the discriminated-union type narrows correctly via .status and the
  // empty-body patch surfaces as data: null (vs. data: {}, which would have
  // failed Zod's LeagueReward.nullable() schema in T4).
  try {
    const winner = distributed.participants[0];
    const r = await winner.api.getLeagueReward(distributed.leagueId);
    // Type-level smoke: switch on status and confirm narrowing.
    switch (r.status) {
      case 200: {
        assertExists(r.data);
        assertEquals(r.error, null);
        break;
      }
      case 202:
      case 204: {
        assertEquals(r.data, null);
        assertEquals(r.error, null);
        break;
      }
      case 403:
      case 404:
      case 401:
      case 400:
      case 500: {
        assertEquals(r.data, null);
        assert(typeof r.error === "string");
        break;
      }
      default: {
        throw new Error(`Unexpected response: ${JSON.stringify(r)}`);
      }
    }
    record(
      "T6",
      "api-lib end-to-end",
      true,
      `discriminated union narrows on .status (covered by T1-T5)`,
    );
  } catch (err) {
    record("T6", "api-lib end-to-end", false, (err as Error).message);
  }

  return results;
}

function printPhase4Summary(results: TestRow[]) {
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  const allPassed = passed === total;

  console.log(
    `\n══════════════════════════════════════════════════════════════`,
  );
  console.log(`  Phase 4 smoke tests: ${passed}/${total} passed`);
  console.log(`──────────────────────────────────────────────────────────────`);
  for (const r of results) {
    console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.id}  ${r.name}`);
  }
  console.log(`══════════════════════════════════════════════════════════════`);

  if (!allPassed) {
    console.log(`\nFailing tests:`);
    for (const r of results.filter((x) => !x.pass)) {
      console.log(`  ${r.id} ${r.name}: ${r.detail}`);
    }
    Deno.exit(1);
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const distributed: LeagueSetup[] = [];

  distributed.push(await setupLeague("A", { distribute: true }));
  if (MULTI) {
    distributed.push(await setupLeague("B", { distribute: true }));
  }

  // handlePrizeDistributed runs async via the WebSocket subscription. Give the
  // scheduler a moment to consume each PrizeDistributed event and populate
  // league_rewards before printing verification SQL.
  console.log(`\nWaiting 3s for PrizeDistributed handlers...`);
  await new Promise((r) => setTimeout(r, 3000));

  for (const { label, leagueId } of distributed) {
    console.log(`\n──── Phase 1: leaderboard for league ${label} ────`);
    console.log(`  SELECT user_id, rank, total_points`);
    console.log(`  FROM league_leaderboards`);
    console.log(`  WHERE league_id = '${leagueId}'`);
    console.log(`  ORDER BY rank, user_id;`);
    console.log(`  Expected: 3 rows, all rank=1, all total_points=0`);
  }

  const idsList = distributed.map((l) => `'${l.leagueId}'`).join(", ");
  const totalRows = 3 * distributed.length;
  console.log(
    `\n──── Phase 2: rewards across ${distributed.length} league${
      distributed.length > 1 ? "s" : ""
    } ────`,
  );
  console.log(
    `  SELECT league_id, wallet_address, amount_bps, amount_usdt, claimed`,
  );
  console.log(`  FROM league_rewards`);
  console.log(`  WHERE league_id IN (${idsList})`);
  console.log(`  ORDER BY league_id, amount_bps DESC, wallet_address;`);
  console.log(`  Expected:`);
  console.log(`    - ${totalRows} rows total (3 per league)`);
  console.log(`    - amount_bps per league: [3334, 3333, 3333] (sum = 10000)`);
  console.log(`    - claimed = false for all rows`);

  if (MULTI) {
    const player = PLAYER_WALLETS[0];
    console.log(`\n──── Phase 3 / Test 7: multi-league sweep readiness ────`);
    console.log(
      `Verify wallet #1 has ${distributed.length} unclaimed rows (one per league):`,
    );
    console.log(`  SELECT league_id, amount_usdt, claimed`);
    console.log(`  FROM league_rewards`);
    console.log(`  WHERE LOWER(wallet_address) = LOWER('${player}')`);
    console.log(`  ORDER BY league_id;`);
    console.log(
      `  Expected: ${distributed.length} rows, all claimed=false, distinct league_ids`,
    );
    console.log(``);
    console.log(`Trigger the on-chain claim:`);
    console.log(
      `  docker compose -f compose.yaml -f compose.local.yaml exec hardhat \\`,
    );
    console.log(`    npx hardhat claim --wallet 1 --network localhost`);
    console.log(``);
    console.log(
      `Expected scheduler log (Amount = sum of both leagues' amount_usdt):`,
    );
    console.log(`  Event: Claimed - Player: ${player}, Amount: <sum>`);
    console.log(
      `  Claim settled for wallet ${player}: ${distributed.length} rewards marked, total <sum>, tx 0x...`,
    );
    console.log(``);
    console.log(`After claim, re-run the wallet #1 SELECT:`);
    console.log(
      `  Expected: ${distributed.length} rows, all claimed=true, identical claimed_tx_hash,`,
    );
    console.log(`           claimed_at within milliseconds across rows.`);
    console.log(``);
    console.log(
      `Diagnostic — if fewer than ${distributed.length} rows flip, the sweep WHERE`,
    );
    console.log(
      `clause has drifted (e.g. a stray league_id filter slipped into`,
    );
    console.log(`MarkClaimedByWallet):`);
    console.log(`  grep -n 'wallet_address' backend/pkg/store/gorm/reward.go`);
  }

  if (NO_PHASE_4) {
    console.log(`\nSkipping Phase 4 smoke tests (NO_PHASE_4 flag)`);
    return;
  }

  // One league with participants but no distribute() — exercises the 202 path.
  const pending = await setupLeague("C", { distribute: false });

  const results = await runPhase4Tests(distributed[0], pending);
  printPhase4Summary(results);
}

if (import.meta.main) {
  main();
}

export async function devSetXP(api: apilib.Api, xp: number): Promise<void> {
  const response = await api.request("/dev/user/xp", {
    method: "POST",
    body: JSON.stringify({ xp }),
  });
  utils.assertResponse(response, 200);
}
