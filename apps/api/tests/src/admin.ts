import { assert } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";

import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";
import * as utils from "./utils.ts";

export const ADMIN_WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

export interface AdminLeague {
  id: string;
  name: string;
  contract_league_id: number | null;
  wave_id: string | null;
  min_xp: number;
}

interface Eligibility {
  eligible: boolean;
  refusal: string | null;
}

interface EligibilityWithXP extends Eligibility {
  xp: number;
}

export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function adminRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${env.ADMIN_KEY}`);
  headers.set("Content-Type", "application/json");
  const response = await fetch(`${config.BASE_URL}${path}`, {
    ...init,
    headers,
  });
  const body = await response.text();
  assert(
    response.ok,
    `${init.method ?? "GET"} ${path}: ${response.status} ${body}`,
  );
  return body === "" ? ({} as T) : JSON.parse(body) as T;
}

async function findLeague(name: string): Promise<AdminLeague> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const page = await adminRequest<{ leagues: AdminLeague[] }>(
      "/admin/leagues?limit=100&offset=0",
    );
    const found = page.leagues.find((league) => league.name === `${name} - #1`);
    if (found && found.contract_league_id !== null) return found;
    await sleep(150);
  }
  throw new Error(`league ${name} did not reach the chain`);
}

type OneOffBody = {
  name: string;
  comment: string;
  enrollment_seconds: number;
  league_seconds: number;
  round_seconds: number;
  entry_fee_cents: number;
  sponsor_amount_cents: number;
  coin_pool_size: number;
  winner_share_bps: number;
  payout_alpha_bps: number;
  fixed_prize_split_bps: number[];
  deployment_id: null;
  discord_gate: null | {
    guild_id: string;
    role_ids: string[];
    channel_id: string;
  };
  unlisted: boolean;
  min_xp: number;
  exclude_from_waves: boolean;
};

export async function createOneOff(
  name: string,
  overrides: Partial<OneOffBody> = {},
): Promise<AdminLeague> {
  const created = await adminRequest<{ schedule_id: string }>(
    "/admin/leagues",
    {
      method: "POST",
      body: JSON.stringify({
        comment: "",
        enrollment_seconds: 15,
        league_seconds: 300,
        round_seconds: 60,
        entry_fee_cents: 500,
        sponsor_amount_cents: 1000,
        coin_pool_size: 10,
        winner_share_bps: 10_000,
        payout_alpha_bps: 6500,
        fixed_prize_split_bps: [],
        deployment_id: null,
        discord_gate: null,
        unlisted: false,
        min_xp: 0,
        exclude_from_waves: false,
        ...overrides,
        name,
      }),
    },
  );
  await utils.withWalletVoucherLock(ADMIN_WALLET, async () => {
    const response = await fetch(
      `${config.MOCK_BASE_URL}/schedule/tick/${created.schedule_id}`,
      { method: "POST" },
    );
    const body = await response.text();
    assert(response.ok, `schedule tick: ${response.status} ${body}`);
  });
  return await findLeague(name);
}

export function eligibility(
  api: apilib.Api,
  leagueID: string,
  includeXP: true,
): Promise<EligibilityWithXP>;
export function eligibility(
  api: apilib.Api,
  leagueID: string,
  includeXP?: false,
): Promise<Eligibility>;
export async function eligibility(
  api: apilib.Api,
  leagueID: string,
  includeXP = false,
): Promise<Eligibility | EligibilityWithXP> {
  const response = await api.request<
    "BadRequest" | "NotFound" | "Unauthorized" | "InternalServerError",
    "OK",
    EligibilityWithXP
  >(`/leagues/${leagueID}/eligibility`, { method: "GET" });
  utils.assertResponse(response, STATUS_CODE.OK);
  const { eligible, refusal, xp } = response.data!;
  return includeXP ? { eligible, refusal, xp } : { eligible, refusal };
}
