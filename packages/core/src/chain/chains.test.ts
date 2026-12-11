import { describe, expect, it } from "vitest";
import {
  type ChainInfo,
  chainEncoding,
  chainScope,
  chainUnavailableReason,
  explorerAddressLink,
  explorerTxLink,
  findChain,
  leagueChainKey,
  onChain,
  paysByLegacyClaim,
  preferredChain,
  shownLeagues,
  withdrawSources,
} from "./chains.ts";

const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

const BASE: ChainInfo = {
  key: "eip155:8453",
  name: "Base",
  encoding: "evm",
  deployment_id: "lfd1_base",
  explorer_tx: "https://basescan.org/tx/{}",
  explorer_address: "https://basescan.org/address/{}",
  payment_token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  token_decimals: 6,
  chain_id: 8453,
  gateway: "0x0000000000000000000000000000000000000001",
};

const SOLANA: ChainInfo = {
  key: SOLANA_KEY,
  name: "Solana",
  encoding: "solana",
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  token_decimals: 6,
  lookup_tables: [],
};

const CHAINS = [BASE, SOLANA];

describe("chainEncoding", () => {
  it("reads the encoding from the CAIP-2 namespace", () => {
    expect(chainEncoding("eip155:31337")).toBe("evm");
    expect(chainEncoding(SOLANA_KEY)).toBe("solana");
  });

  it("refuses a namespace this app cannot sign in", () => {
    expect(chainEncoding("bip122:000000000019d6689c085ae165831e93")).toBeNull();
    expect(chainEncoding("solana:short")).toBeNull();
    expect(chainEncoding("")).toBeNull();
  });
});

describe("leagueChainKey", () => {
  it("uses the league's own chain", () => {
    expect(leagueChainKey({ chain: SOLANA_KEY }, CHAINS)).toBe(SOLANA_KEY);
  });

  it("puts a league with no recorded chain on the box's Base chain", () => {
    expect(leagueChainKey({ chain: "" }, CHAINS)).toBe(BASE.key);
    expect(leagueChainKey({}, [SOLANA])).toBeNull();
    expect(leagueChainKey({ chain: null }, undefined)).toBeNull();
  });
});

describe("explorer links", () => {
  it("fills the chain's template", () => {
    expect(explorerTxLink(BASE, "0xabc")).toBe("https://basescan.org/tx/0xabc");
    expect(explorerAddressLink(BASE, "0x1")).toBe(
      "https://basescan.org/address/0x1",
    );
  });

  it("gives no link for a chain without an explorer, or no chain", () => {
    expect(explorerTxLink(SOLANA, "sig")).toBeNull();
    expect(explorerAddressLink(SOLANA, "addr")).toBeNull();
    expect(explorerTxLink(undefined, "sig")).toBeNull();
    expect(explorerAddressLink(undefined, "addr")).toBeNull();
  });
});

describe("chainScope", () => {
  it("fixes a page to a chain the URL names", () => {
    const scope = chainScope(CHAINS, SOLANA_KEY);
    expect(scope.fixed).toBe(SOLANA);
    expect(scope.choices).toEqual([SOLANA]);
  });

  it("offers every chain when the URL names none or an unknown one", () => {
    expect(chainScope(CHAINS, null)).toEqual({
      fixed: null,
      choices: [SOLANA, BASE],
    });
    expect(chainScope(CHAINS, "eip155:1").fixed).toBeNull();
    expect(chainScope(undefined, SOLANA_KEY)).toEqual({
      fixed: null,
      choices: [],
    });
  });

  it("finds a chain by key", () => {
    expect(findChain(CHAINS, BASE.key)).toBe(BASE);
    expect(findChain(CHAINS, null)).toBeUndefined();
    expect(findChain(undefined, BASE.key)).toBeUndefined();
  });
});

describe("onChain", () => {
  const items = [
    { id: "a", chain: BASE.key },
    { id: "b", chain: SOLANA_KEY },
    { id: "c", chain: "" },
  ];

  it("keeps every item without a filter", () => {
    expect(onChain(items, null, CHAINS)).toHaveLength(3);
  });

  it("keeps one chain, counting an unrecorded chain as Base", () => {
    expect(onChain(items, BASE.key, CHAINS).map((item) => item.id)).toEqual([
      "a",
      "c",
    ]);
    expect(onChain(items, SOLANA_KEY, CHAINS).map((item) => item.id)).toEqual([
      "b",
    ]);
  });
});

describe("shownLeagues", () => {
  const leagues = [
    { id: "base", chain: BASE.key, joined: false },
    { id: "solana", chain: SOLANA_KEY, joined: false },
    { id: "legacy", chain: "", joined: false },
    { id: "mine", chain: BASE.key, joined: true },
  ];
  const ids = (checked: string[], fixed: ChainInfo | null = null) =>
    shownLeagues(leagues, { fixed, checked }, CHAINS).map(
      (league) => league.id,
    );

  it("keeps every league when no chain is checked", () => {
    expect(ids([])).toEqual(["base", "solana", "legacy", "mine"]);
  });

  it("keeps the checked chains, counting an unrecorded chain as Base", () => {
    expect(ids([BASE.key])).toEqual(["base", "legacy", "mine"]);
    expect(ids([BASE.key, SOLANA_KEY])).toEqual([
      "base",
      "solana",
      "legacy",
      "mine",
    ]);
  });

  it("never hides a league the player joined", () => {
    expect(ids([SOLANA_KEY])).toEqual(["solana", "mine"]);
  });

  it("shows a URL-fixed chain only, joined leagues included", () => {
    expect(ids([BASE.key], SOLANA)).toEqual(["solana"]);
  });

  it("drops an unrecorded chain when no Base chain is known", () => {
    const shown = shownLeagues(
      [{ chain: "", joined: false }],
      { fixed: null, checked: [SOLANA_KEY] },
      undefined,
    );
    expect(shown).toEqual([]);
  });
});

describe("chainUnavailableReason", () => {
  it("keeps the mini app on Base", () => {
    expect(chainUnavailableReason({ chain: SOLANA_KEY }, "farcaster")).toBe(
      "This league is on Solana. Open league.fun in a browser to play it.",
    );
    expect(chainUnavailableReason({ chain: BASE.key }, "farcaster")).toBeNull();
    expect(chainUnavailableReason({ chain: "" }, "farcaster")).toBeNull();
  });

  it("lets the web play every chain", () => {
    expect(chainUnavailableReason({ chain: SOLANA_KEY }, "web")).toBeNull();
    expect(
      chainUnavailableReason({ chain: SOLANA_KEY }, "embedded"),
    ).toBeNull();
  });
});

describe("preferredChain", () => {
  it("picks the chain where the player holds the most USDC", () => {
    expect(
      preferredChain(CHAINS, [
        { chain: BASE.key, amount: 5n },
        { chain: SOLANA_KEY, amount: 9n },
      ]),
    ).toBe(SOLANA);
  });

  it("gives Solana a tie or no balances, in display order", () => {
    const { choices } = chainScope(CHAINS, null);
    expect(
      preferredChain(choices, [
        { chain: BASE.key, amount: 5n },
        { chain: SOLANA_KEY, amount: 5n },
      ]),
    ).toBe(SOLANA);
    expect(preferredChain(choices, undefined)).toBe(SOLANA);
    expect(preferredChain([], undefined)).toBeNull();
  });
});

describe("paysByLegacyClaim", () => {
  const base = "eip155:84532";
  const devnet = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

  it("follows the league's settlement when the API names it", () => {
    expect(paysByLegacyClaim({ chain: base, settlement: "legacy" })).toBe(true);
    expect(paysByLegacyClaim({ chain: base, settlement: "merkle" })).toBe(
      false,
    );
    expect(paysByLegacyClaim({ chain: devnet, settlement: "merkle" })).toBe(
      false,
    );
  });

  it("never offers the legacy claim for an unclassified league", () => {
    expect(paysByLegacyClaim({ chain: base, settlement: null })).toBe(false);
  });

  it("falls back to the chain when the API predates the field", () => {
    expect(paysByLegacyClaim({ chain: base })).toBe(true);
    expect(paysByLegacyClaim({ chain: null })).toBe(true);
    expect(paysByLegacyClaim({ chain: devnet })).toBe(false);
  });
});

describe("withdrawSources", () => {
  const both = { evm: "0xaa", solana: "Sol" };
  const all = chainScope(CHAINS, null);

  it("offers both wallets, Solana first, and waits for the balances to start", () => {
    const waiting = withdrawSources(all, both, undefined);
    expect(waiting.offered).toEqual([SOLANA, BASE]);
    expect(waiting.start).toBeNull();
    expect(
      withdrawSources(all, both, [
        { chain: BASE.key, amount: 9n },
        { chain: SOLANA_KEY, amount: 5n },
      ]).start,
    ).toBe(BASE);
    // A tie, or a read that returned nothing, goes to Solana.
    expect(withdrawSources(all, both, []).start).toBe(SOLANA);
  });

  it("starts on the only ready wallet without waiting", () => {
    const sources = withdrawSources(
      all,
      { evm: "0xaa", solana: null },
      undefined,
    );
    expect(sources.offered).toEqual([BASE]);
    expect(sources.start).toBe(BASE);
    expect(sources.setup).toBeNull();
  });

  it("offers only the chain the URL fixes", () => {
    const fixed = chainScope(CHAINS, BASE.key);
    const sources = withdrawSources(fixed, both, [
      { chain: SOLANA_KEY, amount: 9n },
    ]);
    expect(sources.offered).toEqual([BASE]);
    expect(sources.start).toBe(BASE);
  });

  it("shows a fixed chain's wallet as being set up rather than using the other one", () => {
    const fixed = chainScope(CHAINS, SOLANA_KEY);
    const sources = withdrawSources(fixed, { evm: "0xaa", solana: null }, []);
    expect(sources.offered).toEqual([]);
    expect(sources.start).toBeNull();
    expect(sources.setup).toBe(SOLANA);
  });

  it("names no setup chain on a page with no fixed chain", () => {
    expect(
      withdrawSources(all, { evm: null, solana: null }, []).setup,
    ).toBeNull();
  });
});
