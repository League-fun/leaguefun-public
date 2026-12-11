import { assert, assertEquals } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";

import { ADMIN_WALLET, createOneOff, eligibility, sleep } from "./admin.ts";
import * as apilib from "./client.ts";
import * as chain from "./chain.ts";
import * as config from "./config.ts";
import {
  devSetDiscord,
  type FakeDiscordGuild,
  fakeDiscordMessages,
  fakeDiscordPutGuild,
  fakeDiscordSetMemberFailure,
} from "./dev.ts";
import { psql } from "./db.ts";
import * as utils from "./utils.ts";

const GUILD_ID = "12345678901234567";
const ROLE_ID = "22345678901234567";
const CHANNEL_ID = "32345678901234567";
const BOT_ID = "92345678901234567";
const PLAYER_WALLET = "0xfabb0ac9d68b0b445fb7357272ff202c5651694a";
const PLAYER_KEY = utils.getPrivateKey(PLAYER_WALLET);
const OPPONENT_WALLET = "0x1cbd3b2770909d4e10f157cabc84c7264073c9ec";
const OPPONENT_KEY = utils.getPrivateKey(OPPONENT_WALLET);

interface DiscordMessage {
  embeds?: Array<{ title?: string; description?: string }>;
}

function snowflakeAt(at: Date): string {
  const discordEpoch = 1_420_070_400_000n;
  return ((BigInt(at.getTime()) - discordEpoch) << 22n).toString();
}

function guild(members: FakeDiscordGuild["members"]): FakeDiscordGuild {
  return {
    name: "League Club",
    roles: [
      { id: GUILD_ID, name: "@everyone", managed: false, permissions: "19457" },
      { id: ROLE_ID, name: "Member", managed: false, permissions: "0" },
    ],
    channels: [{
      id: CHANNEL_ID,
      name: "league",
      type: 0,
      permission_overwrites: [],
    }],
    bot_member: { user_id: BOT_ID, roles: [] },
    members,
  };
}

function createGatedOneOff(name: string) {
  return createOneOff(name, {
    discord_gate: {
      guild_id: GUILD_ID,
      role_ids: [ROLE_ID],
      channel_id: CHANNEL_ID,
    },
    unlisted: true,
  });
}

async function waitForMessages(
  predicate: (messages: DiscordMessage[]) => boolean,
  timeoutMs = 20_000,
): Promise<DiscordMessage[]> {
  const deadline = Date.now() + timeoutMs;
  let messages: DiscordMessage[] = [];
  while (Date.now() < deadline) {
    messages = await fakeDiscordMessages(CHANNEL_ID) as DiscordMessage[];
    if (predicate(messages)) return messages;
    await sleep(150);
  }
  return messages;
}

function titleOf(message: DiscordMessage): string {
  return message.embeds?.[0]?.title ?? "";
}

async function discordPostCounts(
  leagueID: string,
): Promise<Record<string, number>> {
  const rows = await psql(
    `SELECT kind || ':' || round || ':' || count(*) FROM discord_posts WHERE league_id = '${leagueID}' GROUP BY kind, round ORDER BY kind, round`,
    { aligned: false },
  );
  return Object.fromEntries(
    rows.split("\n").filter(Boolean).map((row) => {
      const [kind, round, count] = row.split(":");
      return [`${kind}:${round}`, Number(count)];
    }),
  );
}

Deno.test("API - Discord gate refusals, paid join, posts, and cancellation", async () => {
  await fakeDiscordPutGuild(GUILD_ID, guild([]));
  await chain.ensureEthBalance(PLAYER_WALLET);
  await chain.mintPaymentToken(PLAYER_KEY, 1_000_000_000n);
  await chain.ensureEthBalance(OPPONENT_WALLET);
  await chain.mintPaymentToken(OPPONENT_KEY, 1_000_000_000n);
  utils.useJoinWallet(PLAYER_WALLET);

  const run = crypto.randomUUID().slice(0, 8);
  const league = await createGatedOneOff(`Discord ${run}`);
  const player = new apilib.Api(config.BASE_URL);
  await utils.randUser(player);

  assertEquals(await eligibility(player, league.id), {
    eligible: false,
    refusal: "discord_not_linked",
  });

  const newDiscordID = snowflakeAt(new Date(Date.now() - 24 * 60 * 60 * 1000));
  await devSetDiscord(player, newDiscordID);
  await fakeDiscordPutGuild(
    GUILD_ID,
    guild([{ user_id: newDiscordID, roles: [ROLE_ID] }]),
  );
  assertEquals(
    (await eligibility(player, league.id)).refusal,
    "discord_account_too_new",
  );

  const unavailableID = snowflakeAt(new Date("2019-12-01T00:00:00Z"));
  await devSetDiscord(player, unavailableID);
  await fakeDiscordPutGuild(
    GUILD_ID,
    guild([{ user_id: unavailableID, roles: [ROLE_ID] }]),
  );
  await fakeDiscordSetMemberFailure(GUILD_ID, true);
  assertEquals(
    (await eligibility(player, league.id)).refusal,
    "discord_unavailable",
  );
  await fakeDiscordSetMemberFailure(GUILD_ID, false);

  const notMemberID = snowflakeAt(new Date("2020-01-01T00:00:00Z"));
  await devSetDiscord(player, notMemberID);
  await fakeDiscordPutGuild(GUILD_ID, guild([]));
  assertEquals(
    (await eligibility(player, league.id)).refusal,
    "discord_not_member",
  );

  const missingRoleID = snowflakeAt(new Date("2020-01-02T00:00:00Z"));
  await devSetDiscord(player, missingRoleID);
  await fakeDiscordPutGuild(
    GUILD_ID,
    guild([{ user_id: missingRoleID, roles: [] }]),
  );
  assertEquals(
    (await eligibility(player, league.id)).refusal,
    "discord_missing_role",
  );

  const discordID = snowflakeAt(new Date("2020-01-03T00:00:00Z"));
  await devSetDiscord(player, discordID);
  await fakeDiscordPutGuild(
    GUILD_ID,
    guild([{ user_id: discordID, roles: [ROLE_ID] }]),
  );
  assertEquals(await eligibility(player, league.id), {
    eligible: true,
    refusal: null,
  });

  const joined = await utils.joinLeague(player, league.id, undefined, {
    wallet_address: PLAYER_WALLET,
  });
  utils.assertResponse(joined, STATUS_CODE.OK);

  const duplicate = new apilib.Api(config.BASE_URL);
  await utils.randUser(duplicate);
  await devSetDiscord(duplicate, discordID);
  assertEquals(
    (await eligibility(duplicate, league.id)).refusal,
    "discord_already_entered",
  );
  const refusedJoin = await duplicate.joinLeague(league.id, {
    captain: "bitcoin",
    players: ["ethereum", "solana", "cardano", "ripple"],
    reserves: [],
    wallet_address: PLAYER_WALLET,
    entry_code: "",
  });
  utils.assertResponse(refusedJoin, STATUS_CODE.Forbidden);
  assertEquals(
    refusedJoin.error,
    "This Discord account already entered this league.",
  );

  const opponentDiscordID = snowflakeAt(new Date("2020-02-01T00:00:00Z"));
  const opponent = new apilib.Api(config.BASE_URL);
  await utils.randUser(opponent);
  await devSetDiscord(opponent, opponentDiscordID);
  await fakeDiscordPutGuild(
    GUILD_ID,
    guild([
      { user_id: discordID, roles: [ROLE_ID] },
      { user_id: opponentDiscordID, roles: [ROLE_ID] },
    ]),
  );
  const opponentJoin = await utils.joinLeague(opponent, league.id, undefined, {
    wallet_address: OPPONENT_WALLET,
  });
  utils.assertResponse(opponentJoin, STATUS_CODE.OK);

  await psql(`UPDATE leagues SET
		enrollment_start = now() - interval '5 minutes',
		enrollment_end = now() - interval '4 minutes',
		start_time = now() - interval '4 minutes',
		end_time = now() + interval '1 minute'
		WHERE id = '${league.id}'`);
  const mock = new apilib.MockApi(config.MOCK_BASE_URL);
  utils.assertResponse(await mock.pairMatch(league.id), STATUS_CODE.OK);
  utils.assertResponse(await mock.resolveMatch(league.id), STATUS_CODE.OK);
  await psql(
    `UPDATE leagues SET end_time = now() - interval '3 minutes' WHERE id = '${league.id}'`,
  );
  await sleep(16_000);
  utils.assertResponse(await mock.buildLeaderboard(league.id), STATUS_CODE.OK);

  const played = await waitForMessages((messages) =>
    messages.some((message) => titleOf(message).startsWith("Round ")) &&
    messages.some((message) => titleOf(message).endsWith(" results"))
  );
  assertEquals(
    played.filter((message) => titleOf(message) === league.name).length,
    1,
    `one card: ${JSON.stringify(played)}`,
  );
  assert(
    played.filter((message) => titleOf(message).startsWith("Round ")).length >=
      1,
    "a round post",
  );
  assertEquals(
    played.filter((message) => titleOf(message).endsWith(" results")).length,
    1,
    "one result",
  );

  const beforeReplay = await discordPostCounts(league.id);
  const resolvedRounds = Object.entries(beforeReplay).filter(([key]) =>
    key.startsWith("round:")
  );
  assert(resolvedRounds.length > 0, "a claimed post for every resolved round");
  for (const [key, count] of Object.entries(beforeReplay)) {
    assertEquals(count, 1, `one Discord post claim for ${key}`);
  }

  await psql(`
    DELETE FROM match_participants WHERE league_id = '${league.id}' AND round_number > 1;
    DELETE FROM matches WHERE league_id = '${league.id}' AND round_number > 1;
    UPDATE match_participants SET score = NULL, points = NULL
      WHERE league_id = '${league.id}' AND round_number = 1;
    UPDATE matches SET is_automatic_win = NULL
      WHERE league_id = '${league.id}' AND round_number = 1;
  `);
  utils.assertResponse(await mock.resolveMatch(league.id), STATUS_CODE.OK);
  utils.assertResponse(await mock.buildLeaderboard(league.id), STATUS_CODE.OK);
  await sleep(500);
  assertEquals(
    await discordPostCounts(league.id),
    beforeReplay,
    "round and result replays do not add Discord post claims",
  );

  const cancelled = await createGatedOneOff(`Cancelled ${run}`);
  await utils.withWalletVoucherLock(ADMIN_WALLET, () =>
    chain.execCancelLeague(
      cancelled.contract_league_id!,
      config.WALLET_0_KEY,
    ));
  const afterCancel = await waitForMessages((messages) =>
    messages.some((message) =>
      message.embeds?.[0]?.description ===
        "This league was cancelled. Entries are refunded minus the 5% platform fee."
    )
  );
  assertEquals(
    afterCancel.filter((message) =>
      message.embeds?.[0]?.description ===
        "This league was cancelled. Entries are refunded minus the 5% platform fee."
    ).length,
    1,
    "one cancellation post",
  );
});
