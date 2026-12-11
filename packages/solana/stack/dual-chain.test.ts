import { readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { PublicKey } from "@solana/web3.js";
import { keccak256 } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import * as base from "./base.ts";
import {
  api,
  container,
  docker,
  env,
  healthy,
  ok,
  type Player,
  paths,
  registerPlayer,
  scheduler,
  sleep,
  sql,
  until,
} from "./harness.ts";
import * as solana from "./solana.ts";

// Both money paths of the local stack, end to end, through the API, the
// scheduler, and the chains dev/compose.yaml boots. Each chain gets a claimable
// league (paid, treasury seed, a voluntary sponsorship, a referred join), a
// refundable league (paid, sponsored, cancelled by the operator through the
// admin API), and a free seeded league. The server publishes one list per
// league, and every leaf is claimed with the proof GET /users/self/claims
// returns. The leagues stay behind as the local seed matrix.
// dev/e2e-chains.sh runs this file against a booted stack.

const ENTRY_CENTS = 500;
const SEED_CENTS = 5_000;
const FREE_SEED_CENTS = 2_000;
const SPONSOR_CENTS = 1_000;
// A free public league needs this much XP (docs/DECISIONS.md, 2026-11-20,
// row 1): the API's handlers.FreeLeagueMinXP.
const FREE_LEAGUE_MIN_XP = 100;
const ENROLLMENT_SECONDS = 300;
const ROUND_SECONDS = 3_000;
const atomic = (cents: number) => BigInt(cents) * 10_000n;
const NET_ENTRY = (atomic(ENTRY_CENTS) * 95n) / 100n;
const RUN = Date.now().toString(36);

type Wallet = PrivateKeyAccount | ReturnType<typeof solana.newWallet>;
type Kind = "claimable" | "refundable" | "free";

/** One leaf of GET /users/self/claims. */
type ClaimItem = {
  league_id: string;
  kind: "prize" | "refund";
  index: number;
  amount: string;
  proof: string[];
  contract_league_id?: string;
  instruction?: solana.ApiInstruction;
};

/** What differs between the two chains; the scenario is written once. */
interface Chain {
  name: "base" | "solana";
  chainKey: string;
  deployment: string;
  newWallet(): Wallet;
  address(wallet: Wallet): string;
  fund(wallet: Wallet, atomicAmount: bigint): Promise<void>;
  declare(player: Player, wallet: Wallet): Promise<void>;
  balance(address: string): Promise<bigint>;
  buyPro(player: Player, wallet: Wallet): Promise<void>;
  join(player: Player, wallet: Wallet, leagueId: string): Promise<void>;
  /** Sponsors through the admin endpoint and returns the sponsor's wallet. */
  sponsor(leagueId: string, cents: number): Promise<Wallet>;
  /** Cancels the league the way an operator does on that chain. */
  cancel(leagueId: string): Promise<void>;
  /** Pays the leaves in one send: claimSettlements, or one Solana transaction. */
  claim(wallet: Wallet, items: ClaimItem[]): Promise<void>;
  referralClaimable(address: string): Promise<bigint>;
  claimReferral(player: Player, wallet: Wallet): Promise<void>;
  reachable(): Promise<boolean>;
}

async function joinBody(leagueId: string, walletAddress: string) {
  const league = ok(
    await api<{ supported_coins: { id: string }[] }>(`/leagues/${leagueId}`),
    "read league",
  );
  const coins = league.supported_coins.map((coin) => coin.id);
  return {
    captain: coins[0],
    players: coins.slice(1, 5),
    wallet_address: walletAddress,
  };
}

type JoinReply<T> = {
  voucher: T;
  encoding: string;
  transaction?: { instructions: solana.ApiInstruction[] };
};

/** The join voucher, once the chain's copy of the league is live to the API. */
async function joinVoucher<T>(
  player: Player,
  leagueId: string,
  walletAddress: string,
): Promise<JoinReply<T>> {
  const body = await joinBody(leagueId, walletAddress);
  return until(
    `a join voucher for ${leagueId}`,
    async () => {
      const reply = await api<JoinReply<T>>(`/leagues/${leagueId}/join`, {
        token: player.token(),
        body,
      });
      if (reply.status === 409 && /not live/.test(JSON.stringify(reply.body))) {
        return undefined;
      }
      return ok(reply, "join voucher");
    },
    180_000,
    3_000,
  );
}

async function waitApplicationFinal(
  player: Player,
  leagueId: string,
): Promise<void> {
  await until(
    `${player.name}'s application in ${leagueId} to be final`,
    async () => {
      const reply = await api<{ state: string }>(
        `/leagues/${leagueId}/application`,
        { token: player.token() },
      );
      return reply.status === 200 && reply.body.state === "final"
        ? true
        : undefined;
    },
    240_000,
    2_000,
  );
}

async function waitPro(player: Player): Promise<void> {
  await until(
    `${player.name} to hold PRO`,
    async () =>
      (await sql(
        `SELECT coalesce(claimed_badge::text, '') FROM users WHERE privy_user_id = '${player.did}'`,
      )) === "pro"
        ? true
        : undefined,
    240_000,
    2_000,
  );
}

/**
 * Waits for a product effect to reach its count, then checks that it holds
 * after two more event-reader passes: a replayed event would raise it.
 */
async function exactlyOnce(query: string, expected: string): Promise<void> {
  await until(
    `${query} to reach ${expected}`,
    async () => ((await sql(query)) === expected ? true : undefined),
    240_000,
    2_000,
  );
  await sleep(25_000);
  expect(await sql(query)).toBe(expected);
}

const baseChain = (deployment: string): Chain => ({
  name: "base",
  chainKey: "eip155:31337",
  deployment,
  newWallet: () => base.newWallet(),
  address: (wallet) => (wallet as PrivateKeyAccount).address.toLowerCase(),
  fund: (wallet, amount) => base.fund(wallet as PrivateKeyAccount, amount),
  async declare(player, wallet) {
    ok(
      await api("/dev/user/wallets", {
        token: player.token(),
        body: { wallet_addresses: [(wallet as PrivateKeyAccount).address] },
      }),
      "declare Base wallet",
    );
  },
  balance: (address) => base.balance(address as `0x${string}`),
  async buyPro(player, wallet) {
    const account = wallet as PrivateKeyAccount;
    const init = ok(
      await api<{ amount: string }>("/pro/purchase/init", {
        token: player.token(),
        body: { wallet_address: account.address },
      }),
      "Base PRO init",
    );
    await base.buyPro(account, BigInt(init.amount));
  },
  async join(player, wallet, leagueId) {
    const account = wallet as PrivateKeyAccount;
    const reply = await joinVoucher<base.VoucherV2>(
      player,
      leagueId,
      account.address,
    );
    expect(reply.encoding).toBe("evm");
    await base.applyLeagueV2(account, reply.voucher);
  },
  async sponsor(leagueId, cents) {
    ok(
      await api(`/admin/leagues/${leagueId}/sponsor`, {
        admin: true,
        body: { amount_cents: cents },
      }),
      "Base sponsorship",
    );
    // The backend signer pays a Base sponsorship; its refund is paid back to it.
    return base.admin;
  },
  async cancel(leagueId) {
    // The backend key does not cancel on Base, so the API refuses (issue #263).
    expect(
      (
        await api(`/admin/leagues/${leagueId}/cancel`, {
          admin: true,
          method: "POST",
        })
      ).status,
    ).toBe(501);
    const id = await sql(
      `SELECT contract_league_id FROM leagues WHERE id = '${leagueId}'`,
    );
    await base.cancelLeague(BigInt(id));
  },
  claim: (wallet, items) =>
    base.claimSettlements(wallet as PrivateKeyAccount, items),
  referralClaimable: (address) =>
    base.referralClaimable(address as `0x${string}`),
  claimReferral: (_player, wallet) =>
    base.claimReferral(wallet as PrivateKeyAccount),
  async reachable() {
    try {
      // A raw request: viem answers getBlockNumber from its cache.
      await base.reader.request({ method: "eth_blockNumber" });
      return true;
    } catch {
      return false;
    }
  },
});

type SolanaWallet = ReturnType<typeof solana.newWallet>;

const solanaChain = (deployment: string): Chain => ({
  name: "solana",
  chainKey: solana.chainKey,
  deployment,
  newWallet: () => solana.newWallet(),
  address: (wallet) => (wallet as SolanaWallet).publicKey.toBase58(),
  fund: (wallet, amount) => solana.fund(wallet as SolanaWallet, amount),
  async declare(player, wallet) {
    ok(
      await api("/dev/user/solana-wallets", {
        token: player.token(),
        body: {
          wallet_addresses: [(wallet as SolanaWallet).publicKey.toBase58()],
        },
      }),
      "declare Solana wallet",
    );
  },
  balance: (address) => solana.balance(new PublicKey(address)),
  async buyPro(player, wallet) {
    const keypair = wallet as SolanaWallet;
    const init = ok(
      await api<{ instruction: solana.ApiInstruction }>("/pro/purchase/init", {
        token: player.token(),
        body: {
          wallet_address: keypair.publicKey.toBase58(),
          deployment_id: deployment,
        },
      }),
      "Solana PRO init",
    );
    await solana.send([solana.fromApi(init.instruction)], [keypair]);
  },
  async join(player, wallet, leagueId) {
    const keypair = wallet as SolanaWallet;
    const reply = await joinVoucher<unknown>(
      player,
      leagueId,
      keypair.publicKey.toBase58(),
    );
    expect(reply.encoding).toBe("solana");
    if (reply.transaction === undefined)
      throw new Error("the Solana join carries no transaction");
    await solana.send(reply.transaction.instructions.map(solana.fromApi), [
      keypair,
    ]);
  },
  async sponsor(leagueId, cents) {
    const sponsor = solana.newWallet();
    await solana.fund(sponsor, atomic(cents));
    const reply = ok(
      await api<{ transaction: { instructions: solana.ApiInstruction[] } }>(
        `/admin/leagues/${leagueId}/sponsor`,
        {
          admin: true,
          body: {
            amount_cents: cents,
            wallet_address: sponsor.publicKey.toBase58(),
          },
        },
      ),
      "Solana sponsorship transaction",
    );
    await solana.send(reply.transaction.instructions.map(solana.fromApi), [
      sponsor,
    ]);
    return sponsor;
  },
  async cancel(leagueId) {
    // The API records the request, and the scheduler's settlement key sends it.
    ok(
      await api(`/admin/leagues/${leagueId}/cancel`, {
        admin: true,
        method: "POST",
      }),
      "cancel on solana",
      202,
    );
  },
  async claim(wallet, items) {
    await solana.send(
      items.map((item) => {
        if (item.instruction === undefined)
          throw new Error(`leaf ${item.index} carries no instruction`);
        return solana.fromApi(item.instruction);
      }),
      [wallet as SolanaWallet],
    );
  },
  referralClaimable: (address) =>
    solana.referralClaimable(new PublicKey(address)),
  async claimReferral(player, wallet) {
    const address = (wallet as SolanaWallet).publicKey.toBase58();
    const status = ok(
      await api<{
        chains?: {
          deployment_id: string;
          wallet: string;
          instruction?: solana.ApiInstruction;
        }[];
      }>("/referrals/me", { token: player.token() }),
      "referral status",
    );
    const instruction = status.chains?.find(
      (row) => row.deployment_id === deployment && row.wallet === address,
    )?.instruction;
    if (instruction === undefined)
      throw new Error("the API offers no claim_referral");
    await solana.send([solana.fromApi(instruction)], [wallet as SolanaWallet]);
  },
  reachable: () => solana.reachable(),
});

type Member = { player: Player; wallet: Wallet };

/** One chain's players, wallets, and leagues as the scenario builds them. */
type Cast = {
  chain: Chain;
  referrer: Member;
  first: Member;
  referred: Member;
  /** Holds the sponsor wallet, so its refunds are listed in its claims. */
  sponsor: Player;
  leagues: Record<Kind, string>;
  sponsors: Partial<Record<Kind, Wallet>>;
};

/** The unclaimed leaves of one league that pay this member's wallet. */
async function owed(
  chain: Chain,
  player: Player,
  address: string,
  leagueId: string,
): Promise<ClaimItem[]> {
  const cards = ok(
    await api<{
      cards: { chain: string; wallet: string; items: ClaimItem[] }[];
    }>("/users/self/claims", { token: player.token() }),
    `claims of ${player.name}`,
  ).cards;
  return cards
    .filter((card) => card.chain === chain.chainKey && card.wallet === address)
    .flatMap((card) => card.items)
    .filter((item) => item.league_id === leagueId);
}

/** Waits until the league's list is published with a leaf for this wallet. */
function published(
  chain: Chain,
  player: Player,
  address: string,
  leagueId: string,
  timeoutMs = 600_000,
): Promise<ClaimItem[]> {
  return until(
    `a published leaf of ${leagueId} for ${address}`,
    async () => {
      const items = await owed(chain, player, address, leagueId);
      return items.length > 0 ? items : undefined;
    },
    timeoutMs,
    5_000,
  );
}

async function createLeague(chain: Chain, kind: Kind): Promise<string> {
  const name = `${chain.name}-${kind}-${RUN}`;
  ok(
    await scheduler("/schedule/jobs", {
      display_name: name,
      interval_seconds: 86_400,
      anchor_seconds_ago: 86_400 + 5,
      enrollment_seconds: ENROLLMENT_SECONDS,
      league_seconds: 86_400,
      round_seconds: ROUND_SECONDS,
      entry_fee_cents: kind === "free" ? 0 : ENTRY_CENTS,
      sponsor_amount_cents:
        kind === "claimable"
          ? SEED_CENTS
          : kind === "free"
            ? FREE_SEED_CENTS
            : 0,
      wave_key: name,
      deployment_id: chain.deployment,
    }),
    `create the ${name} schedule`,
  );
  return name;
}

async function leagueNamed(name: string): Promise<string> {
  return until(
    `league ${name} to be confirmed`,
    async () => {
      const id = await sql(
        `SELECT id FROM leagues WHERE name LIKE '${name} - #%'`,
      );
      return id === "" ? undefined : id;
    },
    240_000,
    2_000,
  );
}

async function member(
  chain: Chain,
  name: string,
  referrerCode?: string,
): Promise<Member> {
  const registered = await registerPlayer(
    `${chain.name}-${name}`,
    referrerCode,
  );
  const wallet = chain.newWallet();
  await chain.fund(wallet, atomic(100_000));
  await chain.declare(registered, wallet);
  return { player: registered, wallet };
}

/** A paid-in amount lands once; a second claim of the same leaves fails. */
async function claimOnce(
  chain: Chain,
  wallet: Wallet,
  items: ClaimItem[],
): Promise<void> {
  const address = chain.address(wallet);
  const amount = items.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  const before = await chain.balance(address);
  await chain.claim(wallet, items);
  expect(await chain.balance(address)).toBe(before + amount);
  await expect(chain.claim(wallet, items)).rejects.toThrow();
}

/** Sets the player's lifetime XP through the dev seam. */
async function setXP(player: Player, xp: number): Promise<void> {
  ok(
    await api("/dev/user/xp", { token: player.token(), body: { xp } }),
    `set the XP of ${player.name}`,
  );
}

let casts: Cast[] = [];

async function cast(chain: Chain): Promise<Cast> {
  const referrer = await member(chain, "referrer");
  await chain.buyPro(referrer.player, referrer.wallet);
  await waitPro(referrer.player);
  const code = ok(
    await api<{ referral_code: string }>("/referrals/me", {
      token: referrer.player.token(),
    }),
    "referral code",
  ).referral_code;
  // The first member also joins the free league.
  const first = await member(chain, "first");
  await setXP(first.player, FREE_LEAGUE_MIN_XP);
  return {
    chain,
    referrer,
    first,
    referred: await member(chain, "referred", code),
    sponsor: await registerPlayer(`${chain.name}-sponsor`),
    leagues: {} as Record<Kind, string>,
    sponsors: {},
  };
}

/**
 * Ends a league now, by SQL, as the API suite does. The window moves back one
 * hour, so round 1 (ROUND_SECONDS after the start) is due and the leaderboard
 * resolves it; the chain's settlement eligibility is untouched.
 */
async function settle(leagueId: string): Promise<void> {
  await sql(
    `UPDATE leagues SET enrollment_start = now() - interval '2 hours', enrollment_end = now() - interval '1 hour', start_time = now() - interval '1 hour', end_time = now() - interval '1 second' WHERE id = '${leagueId}'`,
  );
  ok(await scheduler(`/leaderboard/${leagueId}`), `leaderboard of ${leagueId}`);
}

/** Refunds of the cancelled league: the entry net of the fee, the sponsorship whole. */
async function refunds(c: Cast): Promise<void> {
  const leagueId = c.leagues.refundable;
  const entry = await owed(
    c.chain,
    c.first.player,
    c.chain.address(c.first.wallet),
    leagueId,
  );
  expect(entry.map((item) => [item.kind, BigInt(item.amount)])).toEqual([
    ["refund", NET_ENTRY],
  ]);
  await claimOnce(c.chain, c.first.wallet, entry);
  const sponsor = c.sponsors.refundable;
  if (sponsor === undefined)
    throw new Error("the refundable league has no sponsor");
  const sponsorship = await published(
    c.chain,
    c.sponsor,
    c.chain.address(sponsor),
    leagueId,
  );
  expect(sponsorship.map((item) => BigInt(item.amount))).toEqual([
    atomic(SPONSOR_CENTS),
  ]);
  await claimOnce(c.chain, sponsor, sponsorship);
}

/** Settles the claimable and free leagues and claims every prize once. */
async function prizes(c: Cast): Promise<void> {
  for (const kind of ["claimable", "free"] as const) {
    const leagueId = c.leagues[kind];
    await settle(leagueId);
    const members = kind === "claimable" ? [c.first, c.referred] : [c.first];
    await until(
      `the prizes of ${leagueId} to publish`,
      async () =>
        (await sql(
          `SELECT count(*) FROM settlement_lists WHERE league_id = '${leagueId}' AND published_at IS NOT NULL`,
        )) === "1"
          ? true
          : undefined,
      600_000,
      5_000,
    );
    let paid = 0n;
    for (const m of members) {
      const items = await owed(
        c.chain,
        m.player,
        c.chain.address(m.wallet),
        leagueId,
      );
      if (items.length === 0) continue;
      expect(items.every((item) => item.kind === "prize")).toBe(true);
      paid += items.reduce((sum, item) => sum + BigInt(item.amount), 0n);
      await claimOnce(c.chain, m.wallet, items);
    }
    expect(paid).toBeGreaterThan(0n);
  }
}

async function referral(c: Cast): Promise<void> {
  const address = c.chain.address(c.referrer.wallet);
  const due = await c.chain.referralClaimable(address);
  expect(due).toBeGreaterThan(0n);
  const before = await c.chain.balance(address);
  await c.chain.claimReferral(c.referrer.player, c.referrer.wallet);
  expect(await c.chain.balance(address)).toBe(before + due);
  expect(await c.chain.referralClaimable(address)).toBe(0n);
}

/** Every file under the prize file directory, by the keccak of its bytes. */
function prizeFiles(): Map<string, string> {
  const byHash = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = resolve(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".json"))
        byHash.set(keccak256(readFileSync(path)), path);
    }
  };
  walk(paths.prizeFiles);
  return byHash;
}

describe("local stack, both chains", { concurrent: false }, () => {
  beforeAll(async () => {
    expect(await healthy(env.api)).toBe(true);
    expect(await healthy(env.scheduler)).toBe(true);
    const listed = ok(
      await api<{ deployments: { id: string; chain: string }[] }>(
        "/admin/deployments",
        { admin: true },
      ),
      "deployments",
    ).deployments;
    const find = (key: string) => {
      const found = listed.find((row) => row.chain === key);
      if (found === undefined)
        throw new Error(`no deployment on ${key}: ${JSON.stringify(listed)}`);
      return found.id;
    };
    casts = [
      { chain: baseChain(find("eip155:31337")) } as Cast,
      { chain: solanaChain(find(solana.chainKey)) } as Cast,
    ];
  }, 60_000);

  test("PRO purchase on each chain, then players and a referral", async () => {
    casts = await Promise.all(casts.map((c) => cast(c.chain)));
  }, 600_000);

  test("paid, free, and seeded leagues are created on each chain", async () => {
    const kinds: Kind[] = ["claimable", "refundable", "free"];
    const names = await Promise.all(
      casts.flatMap((c) =>
        kinds.map(async (kind) => ({
          c,
          kind,
          name: await createLeague(c.chain, kind),
        })),
      ),
    );
    ok(await scheduler("/schedule/tick"), "schedule tick");
    for (const { c, kind, name } of names)
      c.leagues[kind] = await leagueNamed(name);
    for (const c of casts) {
      const league = ok(
        await api<{ chain: string }>(`/leagues/${c.leagues.claimable}`),
        "claimable league",
      );
      expect(league.chain).toBe(c.chain.chainKey);
    }
  }, 900_000);

  test("joins, a referred join, and voluntary sponsorships; a killed scheduler converges", async () => {
    await Promise.all(
      casts.map(async (c) => {
        await c.chain.join(c.first.player, c.first.wallet, c.leagues.claimable);
        await c.chain.join(
          c.referred.player,
          c.referred.wallet,
          c.leagues.claimable,
        );
        await c.chain.join(
          c.first.player,
          c.first.wallet,
          c.leagues.refundable,
        );
        await c.chain.join(c.first.player, c.first.wallet, c.leagues.free);
        c.sponsors.claimable = await c.chain.sponsor(
          c.leagues.claimable,
          SPONSOR_CENTS,
        );
        c.sponsors.refundable = await c.chain.sponsor(
          c.leagues.refundable,
          SPONSOR_CENTS,
        );
        await c.chain.declare(c.sponsor, c.sponsors.refundable);
      }),
    );
    // The Solana transactions above are confirmed, not yet finalized: the
    // event reader dies with them in flight and must apply them exactly once.
    await docker("kill", container("scheduler"));
    await docker("start", container("scheduler"));
    await until(
      "the scheduler to answer after a kill",
      async () => ((await healthy(env.scheduler)) ? true : undefined),
      300_000,
      2_000,
    );
    for (const c of casts) {
      await waitApplicationFinal(c.first.player, c.leagues.claimable);
      await waitApplicationFinal(c.referred.player, c.leagues.claimable);
      await waitApplicationFinal(c.first.player, c.leagues.refundable);
      await waitApplicationFinal(c.first.player, c.leagues.free);
      await exactlyOnce(
        `SELECT count(*) FROM league_participants WHERE league_id = '${c.leagues.claimable}'`,
        "2",
      );
      await exactlyOnce(
        `SELECT count(*) FROM referral_credits WHERE referee_user_id = '${c.referred.player.did}'`,
        "1",
      );
      await exactlyOnce(
        `SELECT count(*) FROM pro_purchases WHERE user_id = '${c.referrer.player.did}'`,
        "1",
      );
      expect(
        await c.chain.referralClaimable(c.chain.address(c.referrer.wallet)),
      ).toBeGreaterThan(0n);
    }
  }, 900_000);

  test("the operator cancels the refundable league, and each chain publishes its refunds", async () => {
    for (const c of casts) await c.chain.cancel(c.leagues.refundable);
    for (const c of casts)
      await published(
        c.chain,
        c.first.player,
        c.chain.address(c.first.wallet),
        c.leagues.refundable,
        900_000,
      );
  }, 1_200_000);

  test("with the Solana validator stopped, Base refunds, settles, and pays", async () => {
    const [baseCast, solanaCast] = casts;
    await docker("stop", container("solana"));
    try {
      expect(await solanaCast.chain.reachable()).toBe(false);
      await refunds(baseCast);
      await prizes(baseCast);
      await referral(baseCast);
      expect(await healthy(env.api)).toBe(true);
      expect(await healthy(env.scheduler)).toBe(true);
    } finally {
      await docker("start", container("solana"));
    }
    await until(
      "the validator to answer again",
      async () => ((await solanaCast.chain.reachable()) ? true : undefined),
      180_000,
      2_000,
    );
  }, 1_800_000);

  test("with the EVM chain paused, Solana refunds, settles, and pays", async () => {
    const [baseCast, solanaCast] = casts;
    // Anvil keeps its state in memory, so the outage is a pause, not a stop.
    await docker("pause", container("chain"));
    try {
      expect(await baseCast.chain.reachable()).toBe(false);
      await refunds(solanaCast);
      await prizes(solanaCast);
      await referral(solanaCast);
      expect(await healthy(env.api)).toBe(true);
    } finally {
      await docker("unpause", container("chain"));
    }
    expect(await baseCast.chain.reachable()).toBe(true);
  }, 1_800_000);

  test("every claimed leaf leaves the claim list", async () => {
    for (const c of casts) {
      for (const m of [c.first, c.referred]) {
        await until(
          `${m.player.name}'s claims to empty`,
          async () => {
            for (const leagueId of Object.values(c.leagues)) {
              const items = await owed(
                c.chain,
                m.player,
                c.chain.address(m.wallet),
                leagueId,
              );
              if (items.length > 0) return undefined;
            }
            return true;
          },
          300_000,
          5_000,
        );
      }
    }
  }, 900_000);

  test("each published list has its file, with the root and total the chain holds", async () => {
    for (const c of casts) {
      for (const leagueId of Object.values(c.leagues)) {
        const [listHash, root, total] = (
          await sql(
            `SELECT '0x' || encode(list_hash, 'hex'), '0x' || encode(root, 'hex'), total FROM settlement_lists WHERE league_id = '${leagueId}'`,
          )
        ).split("|");
        // Publishing and the off-site copier are separate scheduler loops. The
        // final list can land just after the copier's one-minute pass, so wait
        // for the next pass instead of racing it with an immediate directory
        // snapshot.
        const path = await until(
          `a prize file hashing to ${listHash} (${leagueId})`,
          async () => prizeFiles().get(listHash as `0x${string}`),
          120_000,
          2_000,
        );
        const file = JSON.parse(readFileSync(path, "utf8")) as {
          root: string;
          total: string;
          entries: { amount: string }[];
        };
        expect(file.root).toBe(root);
        expect(file.total).toBe(total);
        expect(
          file.entries.reduce((sum, entry) => sum + BigInt(entry.amount), 0n),
        ).toBe(BigInt(total));
      }
    }
  }, 180_000);

  // Prints the leagues left behind as the local seed matrix. A failed run can
  // stop before a chain's leagues exist, so those chains print nothing.
  afterAll(() => {
    for (const c of casts) {
      if (c.leagues?.claimable === undefined) continue;
      process.stdout.write(
        `${c.chain.name} (${c.chain.chainKey}): claimable ${c.leagues.claimable}, refundable ${c.leagues.refundable}, free ${c.leagues.free}\n`,
      );
    }
  });
});
