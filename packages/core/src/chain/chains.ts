/**
 * The chains this box runs leagues on, as `GET /chains` names them, and the
 * rules every screen applies to them: which chain a league is on, which chains
 * a page may show, where an explorer link points, and which chain a picker
 * preselects.
 *
 * A chain is a network with a CAIP-2 key (DECISIONS 2026-09-23 #12). The
 * encoding picks the wallet, the address format and the transaction format;
 * no screen shows it.
 */

export type ChainEncoding = "evm" | "solana";

/** `GET /chains`: one row per deployment this box registers, Base first. */
export interface ChainInfo {
  /** CAIP-2: `eip155:<chain id>` or `solana:<genesis prefix>`. */
  key: string;
  /** The configured display name. */
  name: string;
  encoding: ChainEncoding;
  deployment_id: string;
  /** Explorer URL template with one `{}`, or empty when the chain has none. */
  explorer_tx: string;
  explorer_address: string;
  /** The USDC contract (EVM) or mint (Solana). */
  payment_token: string;
  token_decimals: number;
  chain_id?: number;
  gateway?: string;
  program?: string;
  lookup_tables?: string[];
}

/**
 * The encoding a CAIP-2 key implies. Null for a namespace this app cannot
 * sign in, so a caller refuses instead of guessing a wallet.
 */
export function chainEncoding(key: string): ChainEncoding | null {
  if (/^eip155:\d+$/.test(key)) return "evm";
  if (/^solana:[1-9A-HJ-NP-Za-km-z]{32}$/.test(key)) return "solana";
  return null;
}

export function findChain(
  chains: readonly ChainInfo[] | undefined,
  key: string | null | undefined,
): ChainInfo | undefined {
  if (!key) return undefined;
  return chains?.find((chain) => chain.key === key);
}

/**
 * The chain a league runs on. A league created before deployments were
 * recorded carries no chain; it is on this box's Base chain, the only chain
 * that existed then.
 */
export function leagueChainKey(
  league: { chain?: string | null },
  chains: readonly ChainInfo[] | undefined,
): string | null {
  if (league.chain) return league.chain;
  return chains?.find((chain) => chain.encoding === "evm")?.key ?? null;
}

/**
 * Whether a league's prize is paid by `Gateway.claim()`. An API that predates
 * `settlement` served only legacy Base leagues and Solana ones, so the chain
 * decides then; an unclassified league (null) never gets the legacy claim.
 */
export function paysByLegacyClaim(league: {
  chain?: string | null;
  settlement?: "legacy" | "merkle" | null;
}): boolean {
  if (league.settlement !== undefined) return league.settlement === "legacy";
  return !league.chain || chainEncoding(league.chain) === "evm";
}

function fillTemplate(template: string, value: string): string | null {
  return template.includes("{}") ? template.replace("{}", value) : null;
}

/** The explorer page of a transaction on its chain, when the chain has one. */
export function explorerTxLink(
  chain: ChainInfo | undefined,
  id: string,
): string | null {
  return chain ? fillTemplate(chain.explorer_tx, id) : null;
}

/** The explorer page of an address on its chain, when the chain has one. */
export function explorerAddressLink(
  chain: ChainInfo | undefined,
  address: string,
): string | null {
  return chain ? fillTemplate(chain.explorer_address, address) : null;
}

/**
 * What a page may show. `fixed` is set when the URL names a chain this box
 * runs (DECISIONS 2026-09-23 #15): the page shows that chain only and hides
 * its filter and pickers. An unknown key fixes nothing, so a stale link shows
 * every chain rather than an empty page.
 */
export interface ChainScope {
  fixed: ChainInfo | null;
  /** The chains a picker or filter offers. */
  choices: readonly ChainInfo[];
}

export function chainScope(
  chains: readonly ChainInfo[] | undefined,
  urlKey: string | null | undefined,
): ChainScope {
  const all = displayOrder(chains ?? []);
  const fixed = findChain(all, urlKey) ?? null;
  return { fixed, choices: fixed ? [fixed] : all };
}

/**
 * Solana chains first, then the server's order (DECISIONS 2026-10-14, all
 * leagues #2).
 * `GET /chains` keeps Base first, because a league with no chain is on Base.
 */
function displayOrder(chains: readonly ChainInfo[]): ChainInfo[] {
  return [
    ...chains.filter((chain) => chain.encoding === "solana"),
    ...chains.filter((chain) => chain.encoding !== "solana"),
  ];
}

/**
 * Keep the items on one chain. A null key keeps every item. Items with no
 * chain are on the box's Base chain (see `leagueChainKey`).
 */
export function onChain<T extends { chain?: string | null }>(
  items: readonly T[],
  key: string | null,
  chains: readonly ChainInfo[] | undefined,
): T[] {
  if (key === null) return [...items];
  return items.filter((item) => leagueChainKey(item, chains) === key);
}

/**
 * The leagues a list shows. A page that the URL fixes to one chain shows that
 * chain only. Otherwise it shows the checked chains, or every chain when none
 * is checked, plus every league the player joined: a filter never hides a
 * league that holds the player's money (DECISIONS 2026-10-14, all leagues #1).
 */
export function shownLeagues<
  T extends { chain?: string | null; joined: boolean },
>(
  leagues: readonly T[],
  scope: { fixed: ChainInfo | null; checked: readonly string[] },
  chains: readonly ChainInfo[] | undefined,
): T[] {
  if (scope.fixed) return onChain(leagues, scope.fixed.key, chains);
  if (scope.checked.length === 0) return [...leagues];
  return leagues.filter((league) => {
    if (league.joined) return true;
    const key = leagueChainKey(league, chains);
    return key !== null && scope.checked.includes(key);
  });
}

/**
 * Why this surface cannot play a league's chain, or null when it can. The
 * Farcaster mini app plays Base only (DECISIONS 2026-10-14, all leagues #5).
 */
export function chainUnavailableReason(
  league: { chain?: string | null },
  hostKind: string,
): string | null {
  if (hostKind !== "farcaster") return null;
  if (!league.chain || chainEncoding(league.chain) !== "solana") return null;
  return "This league is on Solana. Open league.fun in a browser to play it.";
}

/** One chain's USDC balance for the player, atomic. */
export interface ChainBalance {
  chain: string;
  amount: bigint;
}

/**
 * The chain a picker preselects: the one where the player holds the most USDC
 * (DECISIONS 2026-09-23 #14c). Ties and unknown balances go to the first
 * chain in `choices`, which `chainScope` puts in display order.
 */
export function preferredChain(
  choices: readonly ChainInfo[],
  balances: readonly ChainBalance[] | undefined,
): ChainInfo | null {
  let best: ChainInfo | null = choices[0] ?? null;
  let bestAmount = -1n;
  for (const chain of choices) {
    const amount =
      balances?.find((balance) => balance.chain === chain.key)?.amount ?? 0n;
    if (amount > bestAmount) {
      best = chain;
      bestAmount = amount;
    }
  }
  return best;
}

/** The chains a withdrawal can spend from, and where it starts. */
export interface WithdrawSources {
  /** The chains in scope whose wallet exists, in display order. */
  offered: readonly ChainInfo[];
  /**
   * The chain the withdrawal starts on. With two or more offered, it waits
   * for the balances, so a late read cannot move a chosen default.
   */
  start: ChainInfo | null;
  /** The chain the URL fixes, while its wallet does not exist yet. */
  setup: ChainInfo | null;
}

/**
 * Which wallets a withdrawal offers. A page the URL fixes to one chain offers
 * that chain only (DECISIONS 2026-09-23 #15). Otherwise it starts on the chain
 * with more USDC (DECISIONS 2026-09-23 #14c). `balances` is undefined until
 * the read settles.
 */
export function withdrawSources(
  scope: ChainScope,
  wallets: { evm: string | null; solana: string | null },
  balances: readonly ChainBalance[] | undefined,
): WithdrawSources {
  const offered = scope.choices.filter((chain) =>
    chain.encoding === "solana" ? wallets.solana : wallets.evm,
  );
  const setup = scope.fixed && offered.length === 0 ? scope.fixed : null;
  if (offered.length < 2) return { offered, start: offered[0] ?? null, setup };
  const start = balances ? preferredChain(offered, balances) : null;
  return { offered, start, setup };
}
