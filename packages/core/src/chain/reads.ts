import { erc20Abi, TransactionReceiptNotFoundError } from "viem";
import { gatewayAbi, LEAGUE_STATUS, type OnChainLeagueStatus } from "./abis.ts";

/**
 * Chain reads, each through a viem PublicClient the caller injects: the RPC
 * URL is app config and core reads no globals.
 *
 * Writes go through `HostAdapter.sendTransaction` with calldata from
 * `encode.ts`. Keeping the two apart makes a read testable without a wallet
 * and a write portable across surfaces.
 */

/** The slice of viem's PublicClient these helpers need. */
export interface ChainReader {
  readContract(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
  getChainId(): Promise<number>;
  getCode(args: { address: `0x${string}` }): Promise<string | undefined>;
  /** Native balance, in wei. */
  getBalance(args: { address: `0x${string}` }): Promise<bigint>;
  /** The current gas price, in wei. */
  getGasPrice(): Promise<bigint>;
  /** The latest block. */
  getBlock(): Promise<{ number: bigint; timestamp: bigint }>;
  /** Rejects with `TransactionReceiptNotFoundError` until the hash is mined. */
  getTransactionReceipt(args: {
    hash: `0x${string}`;
  }): Promise<{ status: "success" | "reverted" }>;
}

/** A transaction's outcome. Null while it is not mined. */
export async function readReceiptStatus(
  client: ChainReader,
  hash: `0x${string}`,
): Promise<"success" | "reverted" | null> {
  try {
    return (await client.getTransactionReceipt({ hash })).status;
  } catch (error) {
    if (error instanceof TransactionReceiptNotFoundError) return null;
    throw error;
  }
}

/** ERC-20 `balanceOf`, in atomic units. */
export async function readUsdcBalance(
  client: ChainReader,
  params: { usdcAddress: `0x${string}`; owner: `0x${string}` },
): Promise<bigint> {
  return (await client.readContract({
    address: params.usdcAddress,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [params.owner],
  })) as bigint;
}

/**
 * ERC-20 `allowance(owner, spender)`, in atomic units. The join flow reads it
 * to skip an approve the user already answered.
 */
export async function readUsdcAllowance(
  client: ChainReader,
  params: {
    usdcAddress: `0x${string}`;
    owner: `0x${string}`;
    spender: `0x${string}`;
  },
): Promise<bigint> {
  return (await client.readContract({
    address: params.usdcAddress,
    abi: erc20Abi,
    functionName: "allowance",
    args: [params.owner, params.spender],
  })) as bigint;
}

export interface OnChainLeague {
  id: bigint;
  /** Atomic units, and the authoritative prize pool. */
  prizepool: bigint;
  players: readonly `0x${string}`[];
  status: OnChainLeagueStatus;
}

/** `Gateway.getLeague(id)`. `id` is the CONTRACT league id, not the UUID. */
export async function readLeague(
  client: ChainReader,
  params: { gatewayAddress: `0x${string}`; contractLeagueId: bigint },
): Promise<OnChainLeague> {
  const raw = (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "getLeague",
    args: [params.contractLeagueId],
  })) as {
    id: bigint;
    prizepool: bigint;
    players: readonly `0x${string}`[];
    status: number;
  };
  return {
    id: raw.id,
    prizepool: raw.prizepool,
    players: raw.players,
    status: LEAGUE_STATUS[raw.status] ?? "active",
  };
}

/** `Gateway.getClaimable(player)` — unclaimed prize money, atomic units. */
export async function readClaimable(
  client: ChainReader,
  params: { gatewayAddress: `0x${string}`; player: `0x${string}` },
): Promise<bigint> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "getClaimable",
    args: [params.player],
  })) as bigint;
}

/** `Gateway.referralClaimable(referrer)` — accrued referral cut, atomic. */
export async function readReferralClaimable(
  client: ChainReader,
  params: { gatewayAddress: `0x${string}`; referrer: `0x${string}` },
): Promise<bigint> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "referralClaimable",
    args: [params.referrer],
  })) as bigint;
}

/** `Gateway.isSettlementClaimed(...)` — whether a leaf is already paid. */
export async function readSettlementClaimed(
  client: ChainReader,
  params: {
    gatewayAddress: `0x${string}`;
    contractLeagueId: bigint;
    index: number;
  },
): Promise<boolean> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "isSettlementClaimed",
    args: [params.contractLeagueId, BigInt(params.index)],
  })) as boolean;
}

/** `Gateway.isPlayerInLeague(...)` — the on-chain record of a join. */
export async function readIsPlayerInLeague(
  client: ChainReader,
  params: {
    gatewayAddress: `0x${string}`;
    contractLeagueId: bigint;
    player: `0x${string}`;
  },
): Promise<boolean> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "isPlayerInLeague",
    args: [params.contractLeagueId, params.player],
  })) as boolean;
}

/** `Gateway.proPrice()` — atomic units. 0 means PRO purchase isn't configured. */
export async function readProPrice(
  client: ChainReader,
  params: { gatewayAddress: `0x${string}` },
): Promise<bigint> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "proPrice",
  })) as bigint;
}

/**
 * `Gateway.paymentToken()` — the only token `applyLeague` pulls.
 *
 * Approving a different ERC-20 succeeds and then the join reverts, so the join
 * preflight compares this against the configured USDC address before asking
 * for an approval.
 */
export async function readPaymentToken(
  client: ChainReader,
  params: { gatewayAddress: `0x${string}` },
): Promise<`0x${string}`> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "paymentToken",
  })) as `0x${string}`;
}

/**
 * `Gateway.paused()` — the incident switch. When true, every user money path
 * reverts with `EnforcedPause`, claims included. Flows read it in preflight so
 * the UI says "paused, funds are safe" instead of surfacing a raw revert.
 */
export async function readGatewayPaused(
  client: ChainReader,
  params: { gatewayAddress: `0x${string}` },
): Promise<boolean> {
  return (await client.readContract({
    address: params.gatewayAddress,
    abi: gatewayAbi,
    functionName: "paused",
  })) as boolean;
}

export interface GatewayStatus {
  chainId: number;
  /** null when no gateway address is configured. */
  deployed: boolean | null;
}

/** Is there bytecode where we think the Gateway is? Cheap misconfig check. */
export async function readGatewayStatus(
  client: ChainReader,
  params: { gatewayAddress: string },
): Promise<GatewayStatus> {
  const chainId = await client.getChainId();
  if (!/^0x[0-9a-fA-F]{40}$/.test(params.gatewayAddress)) {
    return { chainId, deployed: null };
  }
  const code = await client.getCode({
    address: params.gatewayAddress as `0x${string}`,
  });
  return { chainId, deployed: code !== undefined && code !== "0x" };
}
