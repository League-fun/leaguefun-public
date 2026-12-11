import type {
  ClaimCard,
  ClaimItem,
  ReferralChainBalance,
} from "./api/types.ts";
import { type ChainInfo, findChain } from "./chain/chains.ts";
import { encodeClaimSettlements } from "./chain/encode.ts";
import { type ChainReader, readSettlementClaimed } from "./chain/reads.ts";
import {
  packSolanaInstructions,
  readSolanaLeavesClaimed,
  type SolanaRpc,
} from "./chain/solana.ts";
import {
  SolanaTransactionRefused,
  verifySolanaClaim,
} from "./chain/solanaVerify.ts";
import { ClaimError, runClaim } from "./claim.ts";
import type {
  HostAdapter,
  HostTxError,
  SolanaInstruction,
} from "./host/HostAdapter.ts";
import { chainClaimIntent } from "./host/intents.ts";
import { toHostTxError } from "./host/txErrors.ts";
import { parseAtomicOr0 } from "./money.ts";

/**
 * One claim card per wallet per chain (DECISIONS 2026-09-23 #16): the card
 * pays every prize and refund the wallet is owed on that chain, with no
 * prompt per league.
 *
 * On Base a card joins two sources: the legacy `Gateway.claim()` balance of
 * leagues created before the Merkle upgrade, and the Merkle leaves the API
 * lists. On Solana every league is a Merkle league.
 *
 * A Merkle leaf is paid once, whoever sends it: the contract and the program
 * keep a claimed bit per leaf. Each claim reads the bits first and sends only
 * the unpaid leaves, so a retry after an unclear failure cannot pay twice.
 */
export interface ChainClaimCard {
  chain: string;
  chainName: string;
  encoding: "evm" | "solana";
  wallet: string;
  /** `Gateway.getClaimable(wallet)`: legacy prizes, Base only. */
  legacy: bigint;
  items: ClaimItem[];
  /** `legacy` plus every item, atomic USDC. */
  total: bigint;
}

function itemsTotal(items: readonly ClaimItem[]): bigint {
  return items.reduce((sum, item) => sum + parseAtomicOr0(item.amount), 0n);
}

/**
 * The cards a claim screen draws, in a stable order: chains as `GET /chains`
 * lists them, then the session's wallet before the others. A legacy balance
 * joins the Base card of its wallet.
 */
export function buildClaimCards(params: {
  chains: readonly ChainInfo[] | undefined;
  cards: readonly ClaimCard[] | undefined;
  legacy: readonly { player: string; amount: bigint }[] | undefined;
  activeWallets?: readonly string[];
  /**
   * The build's own Base chain, for legacy balances while `GET /chains` has
   * not answered: a legacy prize must stay claimable without it.
   */
  base?: { key: string; name: string };
}): ChainClaimCard[] {
  const out: ChainClaimCard[] = [];
  const baseChain =
    params.chains?.find((chain) => chain.encoding === "evm") ?? params.base;
  const keyOf = (chain: string, wallet: string) =>
    `${chain}|${wallet.toLowerCase()}`;
  const byKey = new Map<string, ChainClaimCard>();

  for (const card of params.cards ?? []) {
    if (card.items.length === 0) continue;
    const entry: ChainClaimCard = {
      chain: card.chain,
      chainName: card.chain_name,
      encoding: card.encoding,
      wallet: card.wallet,
      legacy: 0n,
      items: card.items,
      total: itemsTotal(card.items),
    };
    byKey.set(keyOf(card.chain, card.wallet), entry);
    out.push(entry);
  }
  for (const share of params.legacy ?? []) {
    if (share.amount <= 0n || !baseChain) continue;
    const existing = byKey.get(keyOf(baseChain.key, share.player));
    if (existing) {
      existing.legacy = share.amount;
      existing.total += share.amount;
      continue;
    }
    const entry: ChainClaimCard = {
      chain: baseChain.key,
      chainName: baseChain.name,
      encoding: "evm",
      wallet: share.player,
      legacy: share.amount,
      items: [],
      total: share.amount,
    };
    byKey.set(keyOf(baseChain.key, share.player), entry);
    out.push(entry);
  }

  const chainOrder = (key: string) => {
    const index = params.chains?.findIndex((chain) => chain.key === key) ?? -1;
    return index < 0 ? Number.MAX_SAFE_INTEGER : index;
  };
  const active = new Set(
    (params.activeWallets ?? []).map((wallet) => wallet.toLowerCase()),
  );
  return out.sort(
    (a, b) =>
      chainOrder(a.chain) - chainOrder(b.chain) ||
      Number(active.has(b.wallet.toLowerCase())) -
        Number(active.has(a.wallet.toLowerCase())),
  );
}

/** One thing a claim card pays, as the card lists it under its total. */
export interface ChainClaimLine {
  /** Null for the legacy balance, which the contract keeps without leagues. */
  leagueId: string | null;
  leagueName: string;
  kind: "prize" | "refund";
  amount: bigint;
  /** The leaf the line pays; null for the legacy balance. */
  leafIndex: number | null;
}

/** What a card pays: each leaf, then the legacy balance as one line. */
export function claimCardLines(card: ChainClaimCard): ChainClaimLine[] {
  const lines: ChainClaimLine[] = card.items.map((item) => ({
    leagueId: item.league_id,
    leagueName: item.league_name,
    kind: item.kind,
    amount: parseAtomicOr0(item.amount),
    leafIndex: item.index,
  }));
  if (card.legacy > 0n) {
    lines.push({
      leagueId: null,
      leagueName: "Earlier prizes",
      kind: "prize",
      amount: card.legacy,
      leafIndex: null,
    });
  }
  return lines;
}

export type ChainClaimStep = "preflight" | "send" | "done";

export interface ChainClaimDeps {
  host: HostAdapter;
  chains?: readonly ChainInfo[];
  /** Base reads: the legacy balance and each leaf's claimed bit. */
  chain?: ChainReader;
  gatewayAddress?: `0x${string}`;
  /** The Base chain id, named in the legacy claim's confirmation. */
  chainId: number;
  /** Solana reads: each leaf's claimed bit. */
  solanaRpc?: SolanaRpc;
}

export interface ChainClaimResult {
  /** Atomic USDC the sends paid to the wallet. */
  amount: bigint;
  /** Hashes on Base, signatures on Solana, in send order. */
  transactions: string[];
}

function claimFailure(error: unknown): ClaimError {
  const failure: HostTxError = toHostTxError(error);
  // A leaf is paid once, and a retry re-reads which leaves are still unpaid.
  // `nonRetryable` is the host's word that the send may have gone out; the
  // in-flight guard holds the wallet on it.
  return new ClaimError(failure.kind, "send", failure.message, true, {
    mayHaveBroadcast: failure.nonRetryable,
  });
}

function unavailable(chain: string): ClaimError {
  return new ClaimError(
    "unavailable",
    "preflight",
    `This build cannot read ${chain}, so claiming is unavailable.`,
    false,
  );
}

function claimKind(items: readonly ClaimItem[]): "prize" | "refund" {
  return items.every((item) => item.kind === "refund") ? "refund" : "prize";
}

/**
 * One `claimSettlements` for every unpaid leaf. The host verifies that the
 * card wallet is an embedded wallet or an exact connected external wallet.
 */
async function claimEvmItems(
  card: ChainClaimCard,
  deps: ChainClaimDeps,
  result: ChainClaimResult,
): Promise<void> {
  if (card.items.length === 0) return;
  const gateway = deps.gatewayAddress;
  const chain = deps.chain;
  if (!gateway || !chain) throw unavailable("Base");
  const paid = await Promise.all(
    card.items.map((item) =>
      readSettlementClaimed(chain, {
        gatewayAddress: gateway,
        contractLeagueId: BigInt(item.contract_league_id ?? "0"),
        index: item.index,
      }),
    ),
  );
  const unpaid = card.items.filter((_, i) => !paid[i]);
  if (unpaid.length === 0) return;
  const wallet = card.wallet as `0x${string}`;
  const amount = itemsTotal(unpaid);
  try {
    const sent = await deps.host.sendTransaction({
      ...encodeClaimSettlements({
        gatewayAddress: gateway,
        claims: unpaid.map((item) => ({
          contractLeagueId: item.contract_league_id ?? "0",
          index: item.index,
          account: wallet,
          amount: item.amount,
          proof: item.proof,
        })),
      }),
      from: wallet,
      allowLinkedExternalWallet: true,
      signing: "auto",
      intent: chainClaimIntent({
        kind: claimKind(unpaid),
        amount,
        wallet,
        chainName: card.chainName,
      }),
    });
    result.amount += amount;
    if (sent.encoding === "evm") result.transactions.push(sent.hash);
  } catch (error) {
    throw claimFailure(error);
  }
}

/**
 * The leaves their claim page marks as paid. A leaf with no `claim_page` is
 * unknown and stays claimable; the program refuses a second payment.
 */
async function readPaidLeaves(
  rpc: SolanaRpc,
  items: readonly ClaimItem[],
): Promise<Set<ClaimItem>> {
  const named = items.filter((item) => item.claim_page);
  let paid: boolean[];
  try {
    paid = await readSolanaLeavesClaimed(
      rpc,
      named.map((item) => ({ page: item.claim_page ?? "", index: item.index })),
    );
  } catch {
    throw new ClaimError(
      "unavailable",
      "preflight",
      "Could not read which prizes are already paid. Nothing was sent. Try again.",
      true,
    );
  }
  return new Set(named.filter((_, i) => paid[i]));
}

/** The wallet signs claims with no prompt, so this check is their only confirmation. */
async function verifyClaims(
  instructions: readonly SolanaInstruction[],
  leaves: readonly ClaimItem[],
  card: ChainClaimCard,
  chain: ChainInfo | undefined,
): Promise<void> {
  if (!chain?.program) throw unavailable(card.chainName);
  try {
    await verifySolanaClaim(instructions, {
      program: chain.program,
      mint: chain.payment_token,
      wallet: card.wallet,
      leaves: leaves.map((leaf) => ({
        index: leaf.index,
        amount: parseAtomicOr0(leaf.amount),
      })),
    });
  } catch (error) {
    if (!(error instanceof SolanaTransactionRefused)) throw error;
    throw new ClaimError(
      "unavailable",
      "preflight",
      `${error.message} Nothing was sent. Contact support.`,
      false,
    );
  }
}

/**
 * Every unpaid leaf, packed into as few transactions as fit. The host owns the
 * signer address, so referral and reward claims cannot select different wallets.
 */
async function claimSolanaItems(
  card: ChainClaimCard,
  deps: ChainClaimDeps,
  result: ChainClaimResult,
): Promise<void> {
  const items = card.items.filter((item) => item.instruction);
  if (items.length === 0) return;
  if (!deps.solanaRpc) throw unavailable(card.chainName);
  const sender = await deps.host.getSolanaWalletAddress();
  if (!sender) {
    throw new ClaimError(
      "unavailable",
      "preflight",
      "Sign in with your Solana wallet to claim.",
      false,
    );
  }
  const paid = await readPaidLeaves(deps.solanaRpc, items);
  const byInstruction = new Map<SolanaInstruction, ClaimItem>();
  for (const item of items) {
    if (!paid.has(item) && item.instruction) {
      byInstruction.set(item.instruction, item);
    }
  }
  const chain = findChain(deps.chains, card.chain);
  // Every group before the first send, so a refusal sends nothing.
  if (byInstruction.size > 0) {
    await verifyClaims(
      [...byInstruction.keys()],
      [...byInstruction.values()],
      card,
      chain,
    );
  }
  for (const group of packSolanaInstructions(
    [...byInstruction.keys()],
    sender,
  )) {
    const leaves = group.flatMap((ix) => byInstruction.get(ix) ?? []);
    const amount = itemsTotal(leaves);
    try {
      const sent = await deps.host.sendTransaction({
        encoding: "solana",
        chain: card.chain,
        deploymentId: chain?.deployment_id ?? "",
        from: sender,
        instructions: group,
        lookupTables: chain?.lookup_tables ?? [],
        signing: "auto",
        intent: chainClaimIntent({
          kind: claimKind(leaves),
          amount,
          wallet: card.wallet,
          chainName: card.chainName,
        }),
      });
      result.amount += amount;
      if (sent.encoding === "solana") result.transactions.push(sent.signature);
    } catch (error) {
      throw claimFailure(error);
    }
  }
}

/**
 * Pay one card. The legacy half runs first through `runClaim`, which keeps
 * its own guard against a second `claim()`; the Merkle leaves follow.
 */
export async function runChainClaim(
  card: ChainClaimCard,
  deps: ChainClaimDeps,
  onStep?: (step: ChainClaimStep) => void,
): Promise<ChainClaimResult> {
  onStep?.("preflight");
  const result: ChainClaimResult = { amount: 0n, transactions: [] };
  if (card.encoding === "evm" && card.legacy > 0n) {
    if (!deps.chain || !deps.gatewayAddress) {
      throw new ClaimError(
        "unavailable",
        "preflight",
        "This build has no Base contract configured, so claiming is unavailable.",
        false,
      );
    }
    onStep?.("send");
    try {
      const legacy = await runClaim("prize", {
        host: deps.host,
        chain: deps.chain,
        gatewayAddress: deps.gatewayAddress,
        chainId: deps.chainId,
        wallet: card.wallet as `0x${string}`,
      });
      result.amount += legacy.amount;
      if (legacy.hash) result.transactions.push(legacy.hash);
    } catch (error) {
      if (!(error instanceof ClaimError && error.kind === "nothing_to_claim")) {
        throw error;
      }
    }
  }
  onStep?.("send");
  if (card.encoding === "evm") await claimEvmItems(card, deps, result);
  else await claimSolanaItems(card, deps, result);
  // The API can list a leaf the chain already paid, when its claim event has
  // not reached the database. A receipt for 0 reads as a claim that paid.
  if (result.amount === 0n) {
    throw new ClaimError(
      "already_paid",
      "preflight",
      "The chain shows every prize on this card as paid. Nothing was sent.",
      false,
    );
  }
  onStep?.("done");
  return result;
}

/**
 * The referral balance on one Solana chain. `claim_referral` pays the whole
 * balance and leaves zero, so a repeat has nothing to pay.
 */
export async function runSolanaReferralClaim(
  balance: ReferralChainBalance,
  deps: { host: HostAdapter; chains?: readonly ChainInfo[] },
): Promise<ChainClaimResult> {
  if (!balance.instruction) {
    throw new ClaimError(
      "nothing_to_claim",
      "preflight",
      "There is nothing to claim on this chain.",
      false,
    );
  }
  const chain = findChain(deps.chains, balance.chain);
  const amount = parseAtomicOr0(balance.claimable);
  const sender = await deps.host.getSolanaWalletAddress();
  if (!sender) {
    throw new ClaimError(
      "unavailable",
      "preflight",
      "Sign in with your Solana wallet to claim.",
      false,
    );
  }
  try {
    const sent = await deps.host.sendTransaction({
      encoding: "solana",
      chain: balance.chain,
      deploymentId: balance.deployment_id,
      from: sender,
      instructions: [balance.instruction],
      lookupTables: chain?.lookup_tables ?? [],
      intent: chainClaimIntent({
        kind: "referral",
        amount,
        wallet: balance.wallet,
        chainName: balance.chain_name,
      }),
    });
    return {
      amount,
      transactions: sent.encoding === "solana" ? [sent.signature] : [],
    };
  } catch (error) {
    throw claimFailure(error);
  }
}
