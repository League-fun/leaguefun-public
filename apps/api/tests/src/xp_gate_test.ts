import { assertEquals } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";

import { createOneOff, eligibility } from "./admin.ts";
import * as apilib from "./client.ts";
import * as config from "./config.ts";
import { devSetXP } from "./dev.ts";
import * as utils from "./utils.ts";

const MIN_XP = 100;

Deno.test("API - XP gate refuses below the threshold and admits at it", async () => {
  const run = crypto.randomUUID().slice(0, 8);
  const league = await createOneOff(`XP ${run}`, {
    enrollment_seconds: 300,
    league_seconds: 600,
    min_xp: MIN_XP,
  });
  assertEquals(league.min_xp, MIN_XP, "the admin view carries min_xp");

  const player = new apilib.Api(config.BASE_URL);
  await utils.randUser(player);

  const detail = await player.request<"NotFound", "OK", { min_xp: number }>(
    `/leagues/${league.id}`,
    { method: "GET" },
  );
  utils.assertResponse(detail, STATUS_CODE.OK);
  assertEquals(detail.data!.min_xp, MIN_XP, "the public league carries min_xp");

  await devSetXP(player, MIN_XP - 0.5);
  assertEquals(await eligibility(player, league.id, true), {
    eligible: false,
    refusal: "xp_too_low",
    xp: MIN_XP - 0.5,
  });
  const refused = await utils.joinLeague(player, league.id);
  utils.assertResponse(refused, STATUS_CODE.Forbidden);
  assertEquals(
    refused.error,
    `You need ${MIN_XP} XP to enter this league. You have 99.50.`,
  );

  await devSetXP(player, MIN_XP);
  assertEquals(await eligibility(player, league.id, true), {
    eligible: true,
    refusal: null,
    xp: MIN_XP,
  });
  const joined = await utils.joinLeague(player, league.id);
  utils.assertResponse(joined, STATUS_CODE.OK);
});

Deno.test("API - one-off wave exclusion controls wave_id", async () => {
  const run = crypto.randomUUID().slice(0, 8);
  const excluded = await createOneOff(`No wave ${run}`, {
    exclude_from_waves: true,
  });
  const normal = await createOneOff(`Wave ${run}`);

  assertEquals(excluded.wave_id, null);
  assertEquals(typeof normal.wave_id, "string");
});
