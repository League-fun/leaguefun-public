import { describe, expect, it } from "vitest";
import type { League, SupportedCoin, User } from "./api/types.ts";
import {
  assignRole,
  autoDraft,
  DRAFT_PLAYER_SLOTS,
  DRAFT_RESERVE_SLOTS,
  DRAFT_STARTER_SLOTS,
  type DraftState,
  directionOf,
  draftCoinIds,
  draftCoins,
  draftRoleOptions,
  draftSlots,
  emptyDraft,
  filterCoins,
  hasDraftProgress,
  isDraftFull,
  isPicked,
  isProUser,
  pickCoin,
  reconcileDraft,
  removeCoin,
  reservePolicy,
  setCaptain,
  setDirection,
  slotOf,
  sortCoins,
  toggleCoin,
  toJoinTeam,
  validateDraft,
} from "./draft.ts";

/**
 * Draft rules, mirroring `HandleJoinLeague` in
 * apps/api/api/handlers/leagues.go. An invalid team is rejected after the
 * player has been asked to sign, or submits a team they did not intend.
 */

const NOW = Date.parse("2026-08-18T12:00:00Z");
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

const POOL = [
  "bitcoin",
  "ethereum",
  "solana",
  "dogecoin",
  "cardano",
  "ripple",
  "chainlink",
  "avalanche-2",
  "polkadot",
];

function coins(ids: readonly string[] = POOL): SupportedCoin[] {
  return ids.map((id) => ({ id, symbol: id.slice(0, 3), image: "" }));
}

function league(overrides: Partial<League> = {}): League {
  return {
    id: "l1",
    name: "Degen Summer '26 - #7",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(1),
    start_time: hours(1),
    end_time: hours(5),
    entry_fee: 500,
    supported_coins: coins(),
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 8,
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    prize_pool: "0",
    discordGate: null,
    unlisted: false,
    ...overrides,
  };
}

const OPEN = reservePolicy(league(), { isPro: true });
const LOCKED = reservePolicy(league(), { isPro: false });

/** Fill captain + 4 players from the pool, in order. */
function starters(state = emptyDraft(), policy = LOCKED): DraftState {
  return POOL.slice(0, DRAFT_STARTER_SLOTS).reduce(
    (draft, id) => pickCoin(draft, id, policy),
    state,
  );
}

/** A full PRO team: 5 starters + 3 reserves. */
function fullBench(): DraftState {
  return POOL.slice(0, DRAFT_STARTER_SLOTS + DRAFT_RESERVE_SLOTS).reduce(
    (draft, id) => pickCoin(draft, id, OPEN),
    emptyDraft(),
  );
}

describe("reservePolicy — the backend's three branches", () => {
  it("requires a full bench on a custom league with super_subs on, for everyone", () => {
    const custom = league({
      entry_code: "ABC123",
      league_type: "custom",
      super_subs: true,
    });
    for (const isPro of [true, false]) {
      const policy = reservePolicy(custom, { isPro });
      expect(policy).toEqual({
        allowed: true,
        slots: DRAFT_RESERVE_SLOTS,
        lockedReason: null,
      });
    }
  });

  it("forbids reserves on a custom league with super_subs off, PRO included", () => {
    const custom = league({
      entry_code: "ABC123",
      league_type: "custom",
      super_subs: false,
    });
    expect(reservePolicy(custom, { isPro: true })).toEqual({
      allowed: false,
      slots: 0,
      lockedReason: "league_disallows",
    });
  });

  it("gates reserves on PRO for a scheduled league", () => {
    expect(reservePolicy(league(), { isPro: true }).allowed).toBe(true);
    expect(reservePolicy(league(), { isPro: false })).toEqual({
      allowed: false,
      slots: 0,
      lockedReason: "needs_pro",
    });
  });

  it("never reads super_subs=null as 'false, therefore forbidden'", () => {
    // Scheduled leagues send null. Treating that as false would lock PRO users
    // out of the bench they paid for.
    const scheduled = league({ super_subs: null });
    expect(reservePolicy(scheduled, { isPro: true }).allowed).toBe(true);
  });
});

describe("isProUser", () => {
  const user = (claimed: User["claimed_badge"]): User =>
    ({ claimed_badge: claimed }) as User;

  it("is true only for a CLAIMED pro badge", () => {
    expect(isProUser(user("pro"))).toBe(true);
    expect(isProUser(user("master"))).toBe(false);
    expect(isProUser(user(null))).toBe(false);
  });

  it("treats a signed-out viewer as not PRO", () => {
    expect(isProUser(null)).toBe(false);
    expect(isProUser(undefined)).toBe(false);
  });
});

describe("draftCoins", () => {
  it("upper-cases the ticker and derives a readable name from the id", () => {
    const [avax] = draftCoins([
      { id: "avalanche-2", symbol: "avax", image: "" },
    ]);
    expect(avax).toEqual({
      id: "avalanche-2",
      label: "AVAX",
      name: "Avalanche 2",
    });
  });

  it("falls back to the id when the API sent no symbol", () => {
    // symbol is "" on a CoinGecko lookup failure — a blank ticker is unusable.
    const [coin] = draftCoins([{ id: "some-token", symbol: "", image: "" }]);
    expect(coin?.label).toBe("SOME-TOKEN");
  });

  it("attaches prices and the trend line when the market source resolved them", () => {
    const [btc] = draftCoins([{ id: "bitcoin", symbol: "btc", image: "" }], {
      bitcoin: { usd: 64000, change24h: -1.5, sparkline24h: [3, 2, 1] },
    });
    expect(btc?.price).toBe(64000);
    expect(btc?.change24h).toBe(-1.5);
    expect(btc?.sparkline24h).toEqual([3, 2, 1]);
  });

  it("gives a priced coin with no history an empty trend rather than undefined", () => {
    const [btc] = draftCoins([{ id: "bitcoin", symbol: "btc", image: "" }], {
      bitcoin: { usd: 64000, change24h: 0 },
    });
    expect(btc?.sparkline24h).toEqual([]);
  });

  it("leaves change24h ABSENT when the market source has no 24h figure", () => {
    // A priced coin with no 24h change (a fresh listing, or a null from
    // CoinGecko) is not a 0% mover: the row shows the price and no
    // percentage, and the rankings leave it out.
    const [coin] = draftCoins([{ id: "bitcoin", symbol: "btc", image: "" }], {
      bitcoin: { usd: 64000, sparkline24h: [] },
    });
    expect(coin?.price).toBe(64000);
    expect(coin?.change24h).toBeUndefined();
    expect("change24h" in (coin ?? {})).toBe(false);
  });

  it("omits price fields entirely when the market source is unavailable", () => {
    // A third-party outage must not block drafting.
    const [btc] = draftCoins([{ id: "bitcoin", symbol: "btc", image: "" }]);
    expect(btc && "price" in btc).toBe(false);
    expect(btc && "sparkline24h" in btc).toBe(false);
  });

  it("carries the API's coin image through, and omits an empty one", () => {
    // The logo comes from our OWN API (SupportedCoin.image), not from the
    // market source: a rate-limited CoinGecko must not blank a coin's identity.
    const [withImage, without] = draftCoins([
      { id: "pons", symbol: "pons", image: "https://cg.example/pons.png" },
      { id: "bitcoin", symbol: "btc", image: "" },
    ]);
    expect(withImage?.image).toBe("https://cg.example/pons.png");
    expect(without && "image" in without).toBe(false);
  });
});

describe("filterCoins / sortCoins", () => {
  const list = draftCoins(coins(["bitcoin", "ethereum", "avalanche-2"]), {
    bitcoin: { usd: 64000, change24h: 2 },
    ethereum: { usd: 3000, change24h: -4 },
  });

  it("matches ticker, name and raw id, case-insensitively", () => {
    expect(filterCoins(list, "BIT").map((c) => c.id)).toEqual(["bitcoin"]);
    expect(filterCoins(list, "ethereum").map((c) => c.id)).toEqual([
      "ethereum",
    ]);
    expect(filterCoins(list, "avalanche-2").map((c) => c.id)).toEqual([
      "avalanche-2",
    ]);
  });

  it("returns everything for an empty or whitespace query", () => {
    expect(filterCoins(list, "")).toHaveLength(3);
    expect(filterCoins(list, "   ")).toHaveLength(3);
  });

  it("returns nothing when nothing matches", () => {
    expect(filterCoins(list, "zzz")).toEqual([]);
  });

  it("keeps the league's own order by default", () => {
    expect(sortCoins(list, "default").map((c) => c.id)).toEqual([
      "bitcoin",
      "ethereum",
      "avalanche-2",
    ]);
  });

  it("sorts by ticker, gainers and losers", () => {
    expect(sortCoins(list, "symbol").map((c) => c.label)).toEqual([
      "AVA",
      "BIT",
      "ETH",
    ]);
    expect(sortCoins(list, "gainers").map((c) => c.id)[0]).toBe("bitcoin");
    expect(sortCoins(list, "losers").map((c) => c.id)[0]).toBe("ethereum");
  });

  it("sinks price-less coins to the bottom instead of treating them as 0%", () => {
    expect(
      sortCoins(list, "gainers")
        .map((c) => c.id)
        .at(-1),
    ).toBe("avalanche-2");
    expect(
      sortCoins(list, "losers")
        .map((c) => c.id)
        .at(-1),
    ).toBe("avalanche-2");
  });

  it("does not mutate its input", () => {
    const before = list.map((c) => c.id);
    sortCoins(list, "symbol");
    expect(list.map((c) => c.id)).toEqual(before);
  });
});

describe("pickCoin — fills captain, then players, then the bench", () => {
  it("makes the first pick the captain", () => {
    const state = pickCoin(emptyDraft(), "bitcoin", LOCKED);
    expect(state.captain).toBe("bitcoin");
    expect(state.players).toEqual([]);
  });

  it("fills the captain slot whenever it is open — the tap-to-add model", () => {
    // A tap carries no role, so the slot order is the rule: the first open
    // slot takes the coin, and the captain slot comes first. The role buttons
    // are where "only the player sets the captain" applies.
    const oneStarter: DraftState = {
      captain: null,
      players: ["ethereum"],
      reserves: [],
      shortCoins: [],
    };
    expect(pickCoin(oneStarter, "solana", LOCKED).captain).toBe("solana");
    const fourStarters: DraftState = {
      captain: null,
      players: POOL.slice(0, DRAFT_PLAYER_SLOTS),
      reserves: [],
      shortCoins: [],
    };
    const completed = pickCoin(fourStarters, "ripple", LOCKED);
    expect(completed.captain).toBe("ripple");
    expect(isDraftFull(completed, LOCKED)).toBe(true);
  });

  it("returns a removed captain to the captain slot", () => {
    // Removing the captain leaves the slot open, so the slot the toggle opens
    // is the slot the next toggle fills.
    const full = starters();
    const off = toggleCoin(full, "bitcoin", LOCKED);
    expect(off.captain).toBeNull();
    expect(off.players).toEqual(full.players);
    expect(toggleCoin(off, "bitcoin", LOCKED)).toEqual(full);
  });

  it("returns a removed starter as the captain while the captain slot is open", () => {
    // The slot order is the rule for every tap, so a round trip is not an
    // undo: the captain slot is open, and it is the first open slot.
    const captainless: DraftState = {
      captain: null,
      players: POOL.slice(0, DRAFT_PLAYER_SLOTS),
      reserves: [],
      shortCoins: [],
    };
    const off = toggleCoin(captainless, "ethereum", LOCKED);
    expect(off.players).not.toContain("ethereum");
    expect(toggleCoin(off, "ethereum", LOCKED).captain).toBe("ethereum");
  });

  it("fills the four player slots in pick order", () => {
    const state = starters();
    expect(state.captain).toBe("bitcoin");
    expect(state.players).toEqual([
      "ethereum",
      "solana",
      "dogecoin",
      "cardano",
    ]);
  });

  it("overflows into the bench only when the regime allows one", () => {
    const withBench = pickCoin(starters(emptyDraft(), OPEN), "ripple", OPEN);
    expect(withBench.reserves).toEqual(["ripple"]);

    const locked = pickCoin(starters(), "ripple", LOCKED);
    expect(locked.reserves).toEqual([]);
  });

  it("stops at exactly 3 reserves", () => {
    const full = fullBench();
    expect(full.reserves).toHaveLength(DRAFT_RESERVE_SLOTS);
    expect(pickCoin(full, "polkadot", OPEN)).toBe(full);
  });

  it("returns the same object when the pick changes nothing", () => {
    // Identity is a contract: callers use it to skip re-renders.
    const rows: [string, DraftState, string][] = [
      ["a coin already on the team", starters(), "solana"],
      ["an empty coin id", emptyDraft(), ""],
      ["no slot left under a locked regime", starters(), "ripple"],
    ];
    for (const [name, state, coinId] of rows) {
      expect(pickCoin(state, coinId, LOCKED), name).toBe(state);
    }
  });
});

describe("removeCoin", () => {
  it("leaves the captain slot empty when the captain is removed", () => {
    // Only the player sets the captain. Promoting a starter would give the
    // captain slot to a coin the player picked for another role.
    const state = removeCoin(starters(), "bitcoin");
    expect(state.captain).toBeNull();
    expect(state.players).toEqual([
      "ethereum",
      "solana",
      "dogecoin",
      "cardano",
    ]);
  });

  it("leaves no captain when the captain was the only pick", () => {
    const state = removeCoin(
      pickCoin(emptyDraft(), "bitcoin", LOCKED),
      "bitcoin",
    );
    expect(state).toEqual(emptyDraft());
  });

  it("removes a player and a reserve from their own lists", () => {
    const state = fullBench();
    expect(removeCoin(state, "solana").players).toEqual([
      "ethereum",
      "dogecoin",
      "cardano",
    ]);
    expect(removeCoin(state, "chainlink").reserves).toEqual([
      "ripple",
      "avalanche-2",
    ]);
  });

  it("ignores a coin that isn't on the team", () => {
    const state = starters();
    expect(removeCoin(state, "polkadot")).toBe(state);
  });
});

describe("autoDraft — the Best 24h / Worst 24h buttons", () => {
  /**
   * Distinct 24h moves straddling zero, so "best" and "worst" each have one
   * right answer at every rank. Declared in neither ranking order, so a
   * passing test cannot be passing by accident of input order.
   */
  const MOVES: Record<string, number> = {
    bitcoin: 1,
    ethereum: 9,
    solana: -7,
    dogecoin: 5,
    cardano: -1,
    ripple: 7,
    chainlink: -9,
    "avalanche-2": 3,
    polkadot: -3,
  };

  const ranked = draftCoins(
    coins(),
    Object.fromEntries(
      Object.entries(MOVES).map(([id, change24h]) => [
        id,
        { usd: 100, change24h, sparkline24h: [] },
      ]),
    ),
  );

  it("captains the very best mover, then fills the four starters in order", () => {
    const team = autoDraft(ranked, LOCKED, "best");
    expect(team.captain).toBe("ethereum"); // +9
    expect(team.players).toEqual([
      "ripple", // +7
      "dogecoin", // +5
      "avalanche-2", // +3
      "bitcoin", // +1
    ]);
  });

  it("captains the very worst mover for 'worst'", () => {
    const team = autoDraft(ranked, LOCKED, "worst");
    expect(team.captain).toBe("chainlink"); // -9
    expect(team.players).toEqual([
      "solana", // -7
      "polkadot", // -3
      "cardano", // -1
      "bitcoin", // +1 — the pool runs out of losers before the slots run out
    ]);
  });

  it("leaves the bench empty when the regime forbids one", () => {
    // A team the backend would reject is worse than a team with no bench.
    expect(autoDraft(ranked, LOCKED, "best").reserves).toEqual([]);
  });

  it("fills the bench, after the starters, when the league allows one", () => {
    const team = autoDraft(ranked, OPEN, "best");
    expect(team.players).toHaveLength(DRAFT_PLAYER_SLOTS);
    expect(team.reserves).toEqual(["cardano", "polkadot", "solana"]);
    // Every slot filled, nothing used twice.
    const ids = draftCoinIds(team);
    expect(ids).toHaveLength(DRAFT_STARTER_SLOTS + DRAFT_RESERVE_SLOTS);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("produces a submittable team on a PRO scheduled league", () => {
    const team = autoDraft(ranked, OPEN, "best");
    expect(
      validateDraft(team, { league: league(), policy: OPEN, nowMs: NOW })
        .canJoin,
    ).toBe(true);
  });

  it("ignores coins with no 24h change instead of treating them as 0%", () => {
    // "No answer" is not "didn't move": ranking an unpriced coin as flat puts
    // it ahead of every real loser.
    const partial = draftCoins(coins(), {
      bitcoin: { usd: 1, change24h: 4, sparkline24h: [] },
      ethereum: { usd: 1, change24h: -4, sparkline24h: [] },
    });
    const team = autoDraft(partial, OPEN, "best");
    expect(team.captain).toBe("bitcoin");
    expect(team.players).toEqual(["ethereum"]);
    expect(team.reserves).toEqual([]);
  });

  it("fills what exists when the pool is smaller than the slots", () => {
    const tiny = draftCoins(coins(["bitcoin", "ethereum"]), {
      bitcoin: { usd: 1, change24h: 1, sparkline24h: [] },
      ethereum: { usd: 1, change24h: 2, sparkline24h: [] },
    });
    expect(autoDraft(tiny, OPEN, "best")).toEqual({
      captain: "ethereum",
      players: ["bitcoin"],
      reserves: [],
      shortCoins: [],
    });
  });

  it("returns an empty draft when nothing is ranked at all", () => {
    // The UI disables the buttons in this state, and the function refuses to
    // invent a team either way.
    expect(autoDraft(draftCoins(coins()), OPEN, "best")).toEqual(emptyDraft());
    expect(autoDraft([], OPEN, "worst")).toEqual(emptyDraft());
  });

  it("breaks ties on the ticker, so the same numbers give the same team", () => {
    const flat = draftCoins(coins(["cardano", "bitcoin", "ethereum"]), {
      cardano: { usd: 1, change24h: 2, sparkline24h: [] },
      bitcoin: { usd: 1, change24h: 2, sparkline24h: [] },
      ethereum: { usd: 1, change24h: 2, sparkline24h: [] },
    });
    // Labels are the first three id chars upper-cased: BIT, CAR, ETH.
    expect(draftCoinIds(autoDraft(flat, LOCKED, "best"))).toEqual([
      "bitcoin",
      "cardano",
      "ethereum",
    ]);
    // A caller passing a re-sorted view of the same pool gets the same team.
    expect(
      draftCoinIds(autoDraft([...flat].reverse(), LOCKED, "best")),
    ).toEqual(["bitcoin", "cardano", "ethereum"]);
  });

  it("does not mutate the list it was given", () => {
    const input = [...ranked];
    autoDraft(input, OPEN, "worst");
    expect(input.map((coin) => coin.id)).toEqual(ranked.map((coin) => coin.id));
  });
});

describe("toggleCoin", () => {
  it("adds an unpicked coin and removes a picked one", () => {
    const added = toggleCoin(emptyDraft(), "bitcoin", LOCKED);
    expect(added.captain).toBe("bitcoin");
    expect(toggleCoin(added, "bitcoin", LOCKED)).toEqual(emptyDraft());
  });
});

describe("setCaptain", () => {
  it("swaps a player into the captain slot, keeping the five intact", () => {
    const state = setCaptain(starters(), "solana");
    expect(state.captain).toBe("solana");
    expect(state.players).toEqual([
      "ethereum",
      "bitcoin",
      "dogecoin",
      "cardano",
    ]);
    expect(draftCoinIds(state)).toHaveLength(DRAFT_STARTER_SLOTS);
  });

  it("promotes a reserve and benches the outgoing captain", () => {
    const state = setCaptain(fullBench(), "chainlink");
    expect(state.captain).toBe("chainlink");
    expect(state.reserves).toEqual(["ripple", "bitcoin", "avalanche-2"]);
    expect(state.players).toEqual([
      "ethereum",
      "solana",
      "dogecoin",
      "cardano",
    ]);
  });

  it("is a no-op for the current captain and for an unpicked coin", () => {
    const state = starters();
    expect(setCaptain(state, "bitcoin")).toBe(state);
    expect(setCaptain(state, "polkadot")).toBe(state);
  });

  it("vacates a starter's slot when there is no captain to swap with", () => {
    // `players` never holds a null: every write path counts `players.length`
    // against the slot limit, so a null there reads as a filled slot.
    const captainless: DraftState = {
      captain: null,
      players: POOL.slice(0, DRAFT_PLAYER_SLOTS),
      reserves: [],
      shortCoins: [],
    };
    const state = setCaptain(captainless, "ethereum");
    expect(state.captain).toBe("ethereum");
    expect(state.players).toEqual(["bitcoin", "solana", "dogecoin"]);
    expect(state.players).not.toContain(null);
  });

  it("leaves the vacated starter slot fillable, so the team can complete", () => {
    const captainless: DraftState = {
      captain: null,
      players: POOL.slice(0, DRAFT_PLAYER_SLOTS),
      reserves: [],
      shortCoins: [],
    };
    const withCaptain = setCaptain(captainless, "ethereum");
    const completed = pickCoin(withCaptain, "ripple", LOCKED);
    expect(completed.players).toHaveLength(DRAFT_PLAYER_SLOTS);
    expect(isDraftFull(completed, LOCKED)).toBe(true);
  });

  it("promotes a reserve while there is no captain and vacates its bench slot", () => {
    // No null on the bench either: the coin leaves, the bench is one short,
    // and `validateDraft` reports it with `missing_reserves`.
    const captainless = removeCoin(fullBench(), "bitcoin");
    const state = setCaptain(captainless, "chainlink");
    expect(state.captain).toBe("chainlink");
    expect(state.reserves).toEqual(
      captainless.reserves.filter((id) => id !== "chainlink"),
    );
    expect(state.players).toEqual(captainless.players);
  });
});

describe("draftSlots", () => {
  it("lays out 1 captain + 4 players + 3 reserves", () => {
    const slots = draftSlots(fullBench(), OPEN);
    expect(slots).toHaveLength(1 + DRAFT_PLAYER_SLOTS + DRAFT_RESERVE_SLOTS);
    expect(slots[0]).toEqual({
      kind: "captain",
      index: 0,
      coinId: "bitcoin",
      locked: false,
    });
    expect(slots.filter((s) => s.kind === "player")).toHaveLength(
      DRAFT_PLAYER_SLOTS,
    );
  });

  it("still renders the bench when it is locked, so the UI can say why", () => {
    // A row that vanishes teaches the player nothing about PRO.
    const bench = draftSlots(starters(), LOCKED).filter(
      (slot) => slot.kind === "reserve",
    );
    expect(bench).toHaveLength(DRAFT_RESERVE_SLOTS);
    expect(bench.every((slot) => slot.locked && slot.coinId === null)).toBe(
      true,
    );
  });

  it("reports empty slots as null", () => {
    const slots = draftSlots(pickCoin(emptyDraft(), "bitcoin", LOCKED), LOCKED);
    expect(slots.filter((slot) => slot.coinId === null)).toHaveLength(7);
  });
});

describe("slotOf / isPicked / isDraftFull", () => {
  it("reports which slot a coin occupies", () => {
    const state = fullBench();
    expect(slotOf(state, "bitcoin")).toBe("captain");
    expect(slotOf(state, "solana")).toBe("player");
    expect(slotOf(state, "chainlink")).toBe("reserve");
    expect(slotOf(state, "polkadot")).toBeNull();
    expect(isPicked(state, "polkadot")).toBe(false);
  });

  it("is full at five starters when the bench is locked", () => {
    expect(isDraftFull(starters(), LOCKED)).toBe(true);
    expect(isDraftFull(starters(emptyDraft(), OPEN), OPEN)).toBe(false);
    expect(isDraftFull(fullBench(), OPEN)).toBe(true);
  });

  it("is not full while starters are missing", () => {
    expect(isDraftFull(pickCoin(emptyDraft(), "bitcoin", LOCKED), LOCKED)).toBe(
      false,
    );
  });
});

describe("reconcileDraft", () => {
  const shrunk = league({ supported_coins: coins(["ethereum", "solana"]) });

  it("drops coins the league no longer supports and empties the captain slot", () => {
    // It only drops. Filling the slot during render is what showed the first
    // Starter a player picked as their captain.
    const state = reconcileDraft(starters(), shrunk, LOCKED);
    expect(state.captain).toBeNull();
    expect(state.players).toEqual(["ethereum", "solana"]);
  });

  it("never fills an empty captain slot from the starters", () => {
    const captainless: DraftState = {
      captain: null,
      players: ["ethereum"],
      reserves: [],
      shortCoins: [],
    };
    const state = reconcileDraft(captainless, league(), LOCKED);
    expect(state.captain).toBeNull();
    expect(state.players).toEqual(["ethereum"]);
  });

  it("clears the bench when the viewer loses PRO", () => {
    // Submitting a PRO bench as a non-PRO user is a guaranteed 400.
    const state = reconcileDraft(fullBench(), league(), LOCKED);
    expect(state.reserves).toEqual([]);
    expect(state.captain).toBe("bitcoin");
  });

  it("returns the same object when nothing needed changing", () => {
    const state = fullBench();
    expect(reconcileDraft(state, league(), OPEN)).toBe(state);
  });

  it("survives an empty draft", () => {
    const state = emptyDraft();
    expect(reconcileDraft(state, shrunk, LOCKED)).toBe(state);
  });

  it("leaves an empty captain slot empty — a first Starter is not a captain", () => {
    // Nothing was dropped here, so nothing is repaired: the player has not
    // named a captain and this must not do it for them.
    const state = assignRole(emptyDraft(), "ethereum", "player", LOCKED);
    expect(state).toEqual({
      captain: null,
      players: ["ethereum"],
      reserves: [],
      shortCoins: [],
    });
    expect(reconcileDraft(state, league(), LOCKED)).toBe(state);
  });

  it("does not crown a player when the league DROPS the captain", () => {
    const state = reconcileDraft(
      {
        captain: "pepe",
        players: ["ethereum", "solana"],
        reserves: [],
        shortCoins: [],
      },
      shrunk,
      LOCKED,
    );
    expect(state).toEqual({
      captain: null,
      players: ["ethereum", "solana"],
      reserves: [],
      shortCoins: [],
    });
  });
});

describe("validateDraft — roster rules", () => {
  const context = (
    overrides: Partial<{ league: League; policy: typeof OPEN }> = {},
  ) => ({
    league: overrides.league ?? league(),
    policy: overrides.policy ?? LOCKED,
    nowMs: NOW,
  });

  it("asks for a captain first, because the captain scores double", () => {
    const result = validateDraft(emptyDraft(), context());
    expect(result.issues[0]?.code).toBe("no_captain");
    expect(result.issues[0]?.message).toContain("score double");
    expect(result.canJoin).toBe(false);
  });

  it("counts the players still needed, in singular and plural", () => {
    const one = validateDraft(
      {
        captain: "bitcoin",
        players: POOL.slice(1, 4),
        reserves: [],
        shortCoins: [],
      },
      context(),
    );
    expect(one.issues[0]).toEqual({
      code: "missing_players",
      message: "Pick 1 more player.",
    });

    const three = validateDraft(
      {
        captain: "bitcoin",
        players: ["ethereum"],
        reserves: [],
        shortCoins: [],
      },
      context(),
    );
    expect(three.issues[0]?.message).toBe("Pick 3 more players.");
  });

  it("accepts a complete five when the bench is locked", () => {
    const result = validateDraft(starters(), context());
    expect(result.isComplete).toBe(true);
    expect(result.canJoin).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.startersFilled).toBe(DRAFT_STARTER_SLOTS);
    expect(result.reservesRequired).toBe(0);
  });

  it("demands a FULL bench when the regime allows one — no partial benches", () => {
    // The backend rejects 1 or 2 reserves with "must provide exactly 3".
    const partial = pickCoin(starters(emptyDraft(), OPEN), "ripple", OPEN);
    const result = validateDraft(partial, context({ policy: OPEN }));
    expect(result.isComplete).toBe(false);
    expect(result.issues.map((i) => i.code)).toContain("missing_reserves");
    expect(result.reservesRequired).toBe(DRAFT_RESERVE_SLOTS);

    expect(validateDraft(fullBench(), context({ policy: OPEN })).canJoin).toBe(
      true,
    );
  });

  it("rejects reserves submitted under a locked regime, and says why", () => {
    const sneaky: DraftState = { ...starters(), reserves: ["ripple"] };
    const proGated = validateDraft(sneaky, context());
    expect(proGated.issues[0]).toEqual({
      code: "reserves_not_allowed",
      message: "Reserves are a PRO feature on scheduled leagues.",
    });

    const customLeague = league({
      entry_code: "ABC123",
      league_type: "custom",
      super_subs: false,
    });
    const disallowed = validateDraft(
      sneaky,
      context({
        league: customLeague,
        policy: reservePolicy(customLeague, { isPro: true }),
      }),
    );
    expect(disallowed.issues[0]?.message).toBe(
      "This league doesn't allow reserves.",
    );
  });

  it("catches a coin used twice", () => {
    const duplicated: DraftState = {
      captain: "bitcoin",
      players: ["ethereum", "solana", "dogecoin", "bitcoin"],
      reserves: [],
      shortCoins: [],
    };
    expect(validateDraft(duplicated, context()).issues[0]?.code).toBe(
      "duplicate_coin",
    );
  });

  it("catches a coin outside the league's pool", () => {
    const offPool: DraftState = {
      captain: "bitcoin",
      players: ["ethereum", "solana", "dogecoin", "not-a-coin"],
      reserves: [],
      shortCoins: [],
    };
    expect(validateDraft(offPool, context()).issues[0]?.code).toBe(
      "unsupported_coin",
    );
  });
});

describe("validateDraft — league rules", () => {
  const withLeague = (l: League, policy = LOCKED) => ({
    league: l,
    policy,
    nowMs: NOW,
  });

  it("flags a pool too small to field a team", () => {
    const tiny = league({ supported_coins: coins(["bitcoin", "ethereum"]) });
    const result = validateDraft(emptyDraft(), withLeague(tiny));
    expect(result.issues.map((i) => i.code)).toContain("pool_too_small");
    expect(
      result.issues.find((i) => i.code === "pool_too_small")?.message,
    ).toContain("only lists 2 coins");
  });

  it("counts the bench when deciding whether the pool is big enough", () => {
    // 5 starters + 3 reserves = 8. A 6-coin league is fine for a non-PRO and
    // impossible for a PRO.
    const six = league({ supported_coins: coins(POOL.slice(0, 6)) });
    expect(
      validateDraft(emptyDraft(), withLeague(six, LOCKED)).issues.map(
        (i) => i.code,
      ),
    ).not.toContain("pool_too_small");
    expect(
      validateDraft(emptyDraft(), withLeague(six, OPEN)).issues.map(
        (i) => i.code,
      ),
    ).toContain("pool_too_small");
  });

  it("blocks a league that is already joined", () => {
    const result = validateDraft(
      starters(),
      withLeague(league({ joined: true })),
    );
    expect(result.isComplete).toBe(true);
    expect(result.canJoin).toBe(false);
    expect(result.issues[0]?.code).toBe("already_joined");
  });

  it("blocks a league outside its enrollment window", () => {
    const closed = league({ enrollment_end: hours(-1) });
    expect(validateDraft(starters(), withLeague(closed)).issues[0]?.code).toBe(
      "league_closed",
    );
  });

  it("surfaces an unenterable pool ahead of the roster, even when empty", () => {
    const tiny = league({ supported_coins: coins(["bitcoin", "ethereum"]) });
    expect(validateDraft(emptyDraft(), withLeague(tiny)).issues[0]?.code).toBe(
      "pool_too_small",
    );
  });

  it("leads with the league problem, not with roster advice that can't help", () => {
    // The UI shows issues[0] as the reason the CTA is dead, and picking four
    // more players cannot change a closed league's outcome.
    const closed = league({ enrollment_end: hours(-1) });
    const result = validateDraft(emptyDraft(), withLeague(closed));
    expect(result.issues[0]?.code).toBe("league_closed");
    expect(result.issues.map((i) => i.code)).toContain("no_captain");
  });

  it("still reports the ROSTER as complete when only the league blocks", () => {
    // isComplete answers whether the lineup is legal, which is what the slot
    // counters render. canJoin folds in the league.
    const closed = league({ enrollment_end: hours(-1) });
    const result = validateDraft(starters(), withLeague(closed));
    expect(result.isComplete).toBe(true);
    expect(result.canJoin).toBe(false);
  });
});

describe("toJoinTeam", () => {
  const context = (l = league(), policy = LOCKED) => ({
    league: l,
    policy,
    nowMs: NOW,
  });

  it("returns null for an unsubmittable draft", () => {
    expect(toJoinTeam(emptyDraft(), context())).toBeNull();
    expect(
      toJoinTeam(starters(), context(league({ joined: true }))),
    ).toBeNull();
  });

  it("omits reserves entirely when the bench is locked", () => {
    // Not `reserves: []` — the wire shape the backend expects has the key absent.
    const team = toJoinTeam(starters(), context());
    expect(team).toEqual({
      captain: "bitcoin",
      players: ["ethereum", "solana", "dogecoin", "cardano"],
    });
    expect(team && "reserves" in team).toBe(false);
  });

  it("sends exactly three reserves when the bench is in play", () => {
    const team = toJoinTeam(fullBench(), context(league(), OPEN));
    expect(team?.reserves).toEqual(["ripple", "chainlink", "avalanche-2"]);
  });

  it("forwards the entry code for a custom league", () => {
    const custom = league({
      entry_code: "ABC123",
      league_type: "custom",
      super_subs: false,
    });
    const team = toJoinTeam(
      starters(),
      context(custom, reservePolicy(custom, { isPro: false })),
    );
    expect(team?.entry_code).toBe("ABC123");
  });

  it("copies the arrays, so mutating the payload can't corrupt the draft", () => {
    const state = starters();
    const team = toJoinTeam(state, context());
    team?.players.push("polkadot");
    expect(state.players).toHaveLength(DRAFT_PLAYER_SLOTS);
  });
});

describe("assignRole — what a role button does", () => {
  it("clears the coin when you click the role it already holds", () => {
    const state = fullBench();
    expect(assignRole(state, "solana", "player", OPEN).players).not.toContain(
      "solana",
    );
    expect(
      assignRole(state, "chainlink", "reserve", OPEN).reserves,
    ).not.toContain("chainlink");
    // Clearing the captain leaves the slot empty: this button is how the
    // captain slot empties, and nothing else sets it.
    const cleared = assignRole(state, "bitcoin", "captain", OPEN);
    expect(cleared.captain).toBeNull();
    expect(cleared.players).toEqual([
      "ethereum",
      "solana",
      "dogecoin",
      "cardano",
    ]);
  });

  it("sets a starter as captain while captainless without leaving a hole in the four", () => {
    const captainless = assignRole(starters(), "bitcoin", "captain", LOCKED);
    const next = assignRole(captainless, "solana", "captain", LOCKED);
    expect(next.captain).toBe("solana");
    expect(next.players).toEqual(["ethereum", "dogecoin", "cardano"]);
    expect(assignRole(next, "ripple", "player", LOCKED).players).toEqual([
      "ethereum",
      "dogecoin",
      "cardano",
      "ripple",
    ]);
  });

  it("sets a reserve as captain while there is no captain and leaves the bench short", () => {
    // The same move as Starter on a reserve: the bench shrinks, and
    // `validateDraft` reports it with `missing_reserves`.
    const captainless = assignRole(fullBench(), "bitcoin", "captain", OPEN);
    const state = assignRole(captainless, "chainlink", "captain", OPEN);
    expect(state.captain).toBe("chainlink");
    expect(state.reserves).not.toContain("chainlink");
    expect(state.reserves).toHaveLength(2);
    expect(state.players).toEqual(captainless.players);
  });

  it("swaps a player into the captain slot", () => {
    const state = assignRole(starters(), "solana", "captain", LOCKED);
    expect(state.captain).toBe("solana");
    expect(state.players).toContain("bitcoin");
    expect(draftCoinIds(state)).toHaveLength(DRAFT_STARTER_SLOTS);
  });

  it("lets a fresh coin REPLACE the captain, keeping a complete five complete", () => {
    // The team is full, and "Captain" on a sixth coin must still act rather
    // than fail silently.
    const state = assignRole(starters(), "polkadot", "captain", LOCKED);
    expect(state.captain).toBe("polkadot");
    expect(state.players).toEqual([
      "ethereum",
      "solana",
      "dogecoin",
      "cardano",
    ]);
    expect(draftCoinIds(state)).not.toContain("bitcoin");
  });

  it("lets a fresh coin REPLACE the captain on a partial roster too", () => {
    // The Captain button is about the captain slot only, so the outgoing
    // captain leaves rather than taking one of the open starter slots.
    const partial: DraftState = {
      captain: "bitcoin",
      players: ["ethereum"],
      reserves: [],
      shortCoins: [],
    };
    const state = assignRole(partial, "polkadot", "captain", LOCKED);
    expect(state.captain).toBe("polkadot");
    expect(state.players).toEqual(["ethereum"]);
    expect(draftCoinIds(state)).not.toContain("bitcoin");
  });

  it("refuses to demote the captain with one click", () => {
    // The Captain button is the one that empties the captain slot. Starter or
    // Super Sub here would empty the captain slot as a side effect of a click
    // about another role.
    const state = starters();
    expect(assignRole(state, "bitcoin", "player", LOCKED)).toBe(state);
    expect(assignRole(state, "bitcoin", "reserve", OPEN)).toBe(state);
  });

  it("moves a reserve up into an open player slot", () => {
    const benched = assignRole(
      pickCoin(
        pickCoin(
          pickCoin(pickCoin(emptyDraft(), "bitcoin", OPEN), "ethereum", OPEN),
          "solana",
          OPEN,
        ),
        "dogecoin",
        OPEN,
      ),
      "ripple",
      "reserve",
      OPEN,
    );
    expect(benched.reserves).toEqual(["ripple"]);
    const promoted = assignRole(benched, "ripple", "player", OPEN);
    expect(promoted.players).toContain("ripple");
    expect(promoted.reserves).toEqual([]);
  });

  it("no-ops rather than evicting when the target row is full", () => {
    // With four players there is no way to guess which one should make way.
    const state = starters();
    expect(assignRole(state, "polkadot", "player", LOCKED)).toBe(state);
    const full = fullBench();
    expect(assignRole(full, "polkadot", "reserve", OPEN)).toBe(full);
  });

  it("ignores a reserve under a locked regime and an empty coin id", () => {
    const rows: [string, string, "captain" | "reserve"][] = [
      ["a reserve under a locked regime", "polkadot", "reserve"],
      ["an empty coin id", "", "captain"],
    ];
    for (const [name, coinId, role] of rows) {
      const state = starters();
      expect(assignRole(state, coinId, role, LOCKED), name).toBe(state);
    }
  });
});

describe("draftRoleOptions", () => {
  const optionFor = (
    state: DraftState,
    coinId: string,
    role: "captain" | "player" | "reserve",
    policy = LOCKED,
  ) => draftRoleOptions(state, coinId, policy).find((o) => o.role === role);

  it("marks the role a coin currently holds as selected", () => {
    const state = fullBench();
    expect(optionFor(state, "bitcoin", "captain", OPEN)?.selected).toBe(true);
    expect(optionFor(state, "solana", "player", OPEN)?.selected).toBe(true);
    expect(optionFor(state, "chainlink", "reserve", OPEN)?.selected).toBe(true);
  });

  it("keeps Captain actionable on every coin", () => {
    // It always does something: swap, promote, replace or clear.
    for (const id of ["bitcoin", "solana", "polkadot"]) {
      expect(optionFor(starters(), id, "captain")?.enabled).toBe(true);
    }
  });

  it("disables Player when the four slots are taken", () => {
    expect(optionFor(starters(), "polkadot", "player")?.enabled).toBe(false);
    // …but not for a coin already in one, which needs to be de-selectable.
    expect(optionFor(starters(), "solana", "player")?.enabled).toBe(true);
  });

  it("reports WHY the bench is closed instead of only disabling it", () => {
    const locked = optionFor(starters(), "polkadot", "reserve");
    expect(locked?.enabled).toBe(false);
    expect(locked?.lockedReason).toBe("needs_pro");

    const custom = league({
      entry_code: "ABC123",
      league_type: "custom",
      super_subs: false,
    });
    const disallowed = optionFor(
      starters(),
      "polkadot",
      "reserve",
      reservePolicy(custom, { isPro: true }),
    );
    expect(disallowed?.lockedReason).toBe("league_disallows");
  });

  it("carries no lock reason once the bench is open", () => {
    const open = optionFor(
      starters(emptyDraft(), OPEN),
      "polkadot",
      "reserve",
      OPEN,
    );
    expect(open?.enabled).toBe(true);
    expect(open?.lockedReason).toBeNull();
  });

  it("disables Reserve for a coin already starting", () => {
    expect(optionFor(fullBench(), "solana", "reserve", OPEN)?.enabled).toBe(
      false,
    );
  });
});

describe("hasDraftProgress", () => {
  it("is false for a fresh draft", () => {
    expect(hasDraftProgress(emptyDraft())).toBe(false);
  });

  it("is true once anything is picked — captain alone is enough", () => {
    const state = pickCoin(emptyDraft(), "bitcoin", LOCKED);
    expect(hasDraftProgress(state)).toBe(true);
  });

  it("is true with only a reserve picked, no captain or players yet", () => {
    const state: DraftState = {
      captain: null,
      players: [],
      reserves: ["bitcoin"],
      shortCoins: [],
    };
    expect(hasDraftProgress(state)).toBe(true);
  });

  it("goes false again once every pick is removed", () => {
    const state = removeCoin(
      pickCoin(emptyDraft(), "bitcoin", LOCKED),
      "bitcoin",
    );
    expect(hasDraftProgress(state)).toBe(false);
  });
});

describe("directionOf / setDirection — Up or Down per coin", () => {
  it("reads every picked coin as Up until it is told otherwise", () => {
    const state = starters();
    for (const id of draftCoinIds(state)) {
      expect(directionOf(state, id)).toBe("up");
    }
    expect(state.shortCoins).toEqual([]);
  });

  it("reads an unpicked coin as Up rather than as nothing", () => {
    expect(directionOf(starters(), "polkadot")).toBe("up");
  });

  it("turns one coin Down and leaves the rest of the team alone", () => {
    const down = setDirection(starters(), "solana", "down");
    expect(directionOf(down, "solana")).toBe("down");
    expect(directionOf(down, "bitcoin")).toBe("up");
    expect(down.shortCoins).toEqual(["solana"]);
  });

  it("turns a Down coin back Up", () => {
    const state = setDirection(starters(), "solana", "down");
    expect(setDirection(state, "solana", "up").shortCoins).toEqual([]);
  });

  it("gives the captain and a reserve a direction too", () => {
    const state = setDirection(
      setDirection(fullBench(), "bitcoin", "down"),
      "avalanche-2",
      "down",
    );
    expect(directionOf(state, "bitcoin")).toBe("down");
    expect(directionOf(state, "avalanche-2")).toBe("down");
  });

  it("is a no-op on a coin that is not on the team", () => {
    // A direction with no pick behind it would break the
    // `shortCoins ⊆ draftCoinIds` invariant.
    const state = starters();
    expect(setDirection(state, "polkadot", "down")).toBe(state);
    expect(setDirection(state, "", "down")).toBe(state);
  });

  it("returns the SAME object when the direction does not change", () => {
    const state = starters();
    expect(setDirection(state, "solana", "up")).toBe(state);
    const down = setDirection(state, "solana", "down");
    expect(setDirection(down, "solana", "down")).toBe(down);
  });
});

describe("shortCoins stays a subset of the team", () => {
  const isSubset = (state: DraftState) => {
    const onTeam = new Set(draftCoinIds(state));
    return state.shortCoins.every((id) => onTeam.has(id));
  };

  it("drops the direction when the coin is removed", () => {
    const state = setDirection(starters(), "solana", "down");
    const after = removeCoin(state, "solana");
    expect(after.shortCoins).toEqual([]);
    expect(isSubset(after)).toBe(true);
  });

  it("keeps every remaining coin's direction when the captain is removed", () => {
    // The captain leaves and takes its direction with it. The slot stays
    // empty, and the coins still on the team keep what they bet on.
    const state = setDirection(
      setDirection(starters(), "bitcoin", "down"),
      "ethereum",
      "down",
    );
    const after = removeCoin(state, "bitcoin");
    expect(after.captain).toBeNull();
    expect(after.shortCoins).toEqual(["ethereum"]);
  });

  it("drops the outgoing captain's direction when a fresh coin replaces it", () => {
    // `assignRole(..., "captain")` on an unpicked coin evicts the captain from
    // the team outright — the one branch that removes a coin without going
    // through `removeCoin`.
    const state = setDirection(starters(), "bitcoin", "down");
    const after = assignRole(state, "polkadot", "captain", LOCKED);
    expect(after.captain).toBe("polkadot");
    expect(after.shortCoins).toEqual([]);
    expect(isSubset(after)).toBe(true);
  });

  it("keeps both directions when the armband merely swaps", () => {
    const state = setDirection(
      setDirection(starters(), "bitcoin", "down"),
      "ethereum",
      "down",
    );
    const after = setCaptain(state, "ethereum");
    expect(after.captain).toBe("ethereum");
    expect(after.shortCoins).toEqual(["bitcoin", "ethereum"]);
  });

  it("keeps a coin's direction when it MOVES between roles", () => {
    // The direction belongs to the coin, not to the slot. A reserve promoted
    // to a starter is the same bet in a different place.
    const state = setDirection(fullBench(), "avalanche-2", "down");
    const room = removeCoin(state, "solana");
    const after = assignRole(room, "avalanche-2", "player", OPEN);
    expect(after.players).toContain("avalanche-2");
    expect(directionOf(after, "avalanche-2")).toBe("down");
    expect(isSubset(after)).toBe(true);
  });

  it("drops directions for coins the league no longer supports", () => {
    const shrunk = league({ supported_coins: coins(["ethereum", "solana"]) });
    const state = setDirection(
      setDirection(starters(), "bitcoin", "down"),
      "solana",
      "down",
    );
    const after = reconcileDraft(state, shrunk, LOCKED);
    expect(after.shortCoins).toEqual(["solana"]);
    expect(isSubset(after)).toBe(true);
  });

  it("drops directions for a bench the viewer lost PRO for", () => {
    const state = setDirection(fullBench(), "avalanche-2", "down");
    const after = reconcileDraft(state, league(), LOCKED);
    expect(after.reserves).toEqual([]);
    expect(after.shortCoins).toEqual([]);
  });

  it("still returns the same object when reconciling changes nothing", () => {
    const state = setDirection(fullBench(), "avalanche-2", "down");
    expect(reconcileDraft(state, league(), OPEN)).toBe(state);
  });

  it("leaves every coin Up on an auto-picked team", () => {
    // The 24h ranking picks the coins. It does not decide what they bet on —
    // that would be a bet the player never made.
    const priced = draftCoins(coins(), {
      bitcoin: { usd: 1, change24h: 5 },
      ethereum: { usd: 1, change24h: 4 },
      solana: { usd: 1, change24h: 3 },
      dogecoin: { usd: 1, change24h: 2 },
      cardano: { usd: 1, change24h: 1 },
      ripple: { usd: 1, change24h: -1 },
      chainlink: { usd: 1, change24h: -2 },
      "avalanche-2": { usd: 1, change24h: -3 },
    });
    expect(autoDraft(priced, OPEN, "best").shortCoins).toEqual([]);
    expect(autoDraft(priced, OPEN, "worst").shortCoins).toEqual([]);
    expect(autoDraft([], OPEN, "best").shortCoins).toEqual([]);
  });
});

describe("toJoinTeam — short_coins on the wire", () => {
  const context = (l = league(), policy = LOCKED) => ({
    league: l,
    policy,
    nowMs: NOW,
  });

  it("omits the key entirely when every coin is Up", () => {
    // Byte-identical to the body this app sent before directions existed.
    const team = toJoinTeam(starters(), context());
    expect(team && "short_coins" in team).toBe(false);
  });

  it("sends the Down coins when there are any", () => {
    const state = setDirection(
      setDirection(starters(), "bitcoin", "down"),
      "dogecoin",
      "down",
    );
    expect(toJoinTeam(state, context())?.short_coins).toEqual([
      "bitcoin",
      "dogecoin",
    ]);
  });

  it("sends a Down reserve when the bench is in play", () => {
    const state = setDirection(fullBench(), "avalanche-2", "down");
    expect(toJoinTeam(state, context(league(), OPEN))?.short_coins).toEqual([
      "avalanche-2",
    ]);
  });

  it("drops a Down reserve when the regime forbids the bench", () => {
    // The bench is not sent, so naming one of its coins would be a 400 —
    // "short_coins must name coins on the team".
    const state = setDirection(fullBench(), "avalanche-2", "down");
    const team = toJoinTeam({ ...state, reserves: [] }, context());
    expect(team && "short_coins" in team).toBe(false);
  });
});
