import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
} from "@solana/addresses";
import type { FetchLike } from "../api/client.ts";
import type {
  HostTxIntent,
  SolanaInstruction,
  SolanaTransactionRequest,
} from "../host/HostAdapter.ts";

/**
 * The Solana half of the chain layer: the wire shape of an API-built
 * transaction, how instructions split, canonical address derivation, and RPC
 * reads. Core never builds program data. Compiling and signing a message is
 * the host's job, because the transaction SDK is platform-bound.
 */

/** A transaction the API built, as it arrives on the wire. */
export interface SolanaTransactionWire {
  encoding: "solana";
  chain: string;
  deployment_id: string;
  /** The base58 wallet that signs and pays. */
  from: string;
  instructions: SolanaInstruction[];
  lookup_tables?: string[];
}

export function solanaRequestFromWire(
  wire: SolanaTransactionWire,
  extras: {
    intent?: HostTxIntent;
    signing?: "prompt" | "auto";
    allowLinkedExternalWallet?: boolean;
  } = {},
): SolanaTransactionRequest {
  return {
    encoding: "solana",
    chain: wire.chain,
    deploymentId: wire.deployment_id,
    from: wire.from,
    instructions: wire.instructions,
    lookupTables: wire.lookup_tables ?? [],
    ...extras,
  };
}

/** The packet limit a serialized transaction must fit in. */
export const SOLANA_PACKET_BYTES = 1232;

function compactLength(value: number): number {
  return value < 0x80 ? 1 : value < 0x4000 ? 2 : 3;
}

function base64Bytes(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * The serialized size of a legacy transaction holding these instructions.
 * Lookup tables only shrink a transaction, so a group that fits here fits
 * however the host compiles it.
 */
export function estimateSolanaTransactionBytes(
  instructions: readonly SolanaInstruction[],
  payer: string,
): number {
  const keys = new Set<string>([payer]);
  const signers = new Set<string>([payer]);
  let body = 0;
  for (const instruction of instructions) {
    keys.add(instruction.program);
    for (const account of instruction.accounts) {
      keys.add(account.pubkey);
      if (account.is_signer) signers.add(account.pubkey);
    }
    const data = base64Bytes(instruction.data);
    body +=
      1 +
      compactLength(instruction.accounts.length) +
      instruction.accounts.length +
      compactLength(data) +
      data;
  }
  return (
    compactLength(signers.size) +
    64 * signers.size +
    3 +
    compactLength(keys.size) +
    32 * keys.size +
    32 +
    compactLength(instructions.length) +
    body
  );
}

/**
 * Split instructions into as few transactions as the packet limit allows, in
 * order. An instruction too large for a transaction of its own still gets
 * one, and the host reports the failure when it compiles it.
 */
export function packSolanaInstructions(
  instructions: readonly SolanaInstruction[],
  payer: string,
  limit: number = SOLANA_PACKET_BYTES,
): SolanaInstruction[][] {
  const groups: SolanaInstruction[][] = [];
  let current: SolanaInstruction[] = [];
  for (const instruction of instructions) {
    const candidate = [...current, instruction];
    if (
      current.length > 0 &&
      estimateSolanaTransactionBytes(candidate, payer) > limit
    ) {
      groups.push(current);
      current = [instruction];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** The JSON-RPC calls the app makes to a Solana cluster. */
export interface SolanaRpc {
  call(method: string, params: readonly unknown[]): Promise<unknown>;
}

export class SolanaRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaRpcError";
  }
}

/** A JSON-RPC client over the injected fetch; core reads no globals. */
export function createSolanaRpc(
  url: string,
  fetchFn: FetchLike = (input, init) => fetch(input, init),
): SolanaRpc {
  let id = 0;
  return {
    async call(method, params) {
      id += 1;
      const response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      if (!response.ok) {
        throw new SolanaRpcError(`${method}: HTTP ${response.status}`);
      }
      const body = (await response.json()) as {
        result?: unknown;
        error?: { message?: string };
      };
      if (body.error) {
        throw new SolanaRpcError(
          `${method}: ${body.error.message ?? "RPC error"}`,
        );
      }
      return body.result;
    },
  };
}

interface ParsedTokenAccount {
  value?: ({
    data?: { parsed?: { info?: { tokenAmount?: { amount?: string } } } };
  } | null)[];
}

export const TOKEN_PROGRAM = address(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
export const ASSOCIATED_TOKEN_PROGRAM = address(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);

/** The canonical token account of `owner` for `mint`, under the SPL token program. */
export async function associatedTokenAccount(
  owner: string,
  mint: string,
): Promise<string> {
  const encode = getAddressEncoder();
  const [account] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [
      encode.encode(address(owner)),
      encode.encode(TOKEN_PROGRAM),
      encode.encode(address(mint)),
    ],
  });
  return account;
}

/**
 * The wallet's associated-token-account balance for one mint, atomic. Money
 * paths use that same canonical account, so the displayed balance cannot
 * include funds they will not spend. A wallet with no account reads zero. A
 * malformed answer throws, so it never reads as an empty wallet.
 */
export async function readSolanaTokenBalance(
  rpc: SolanaRpc,
  params: { owner: string; mint: string },
): Promise<bigint> {
  const account = await associatedTokenAccount(params.owner, params.mint);
  const result = (await rpc.call("getMultipleAccounts", [
    [account],
    { encoding: "jsonParsed", commitment: "confirmed" },
  ])) as ParsedTokenAccount | null;
  if (!Array.isArray(result?.value)) {
    throw new SolanaRpcError("getMultipleAccounts: no account list");
  }
  const entry = result.value[0];
  if (entry === null || entry === undefined) return 0n;
  const amount = entry.data?.parsed?.info?.tokenAmount?.amount;
  if (typeof amount !== "string" || !/^\d+$/.test(amount)) {
    throw new SolanaRpcError("getMultipleAccounts: malformed token amount");
  }
  return BigInt(amount);
}

/** One entry of `getSignatureStatuses`, as far as a sender reads it. */
export interface SolanaSignatureStatus {
  err: unknown;
  confirmationStatus?: "processed" | "confirmed" | "finalized" | null;
}

/**
 * What one RPC view knows about a sent signature. A processed signature stays
 * pending. A missing status after blockhash expiry is unknown, not proof of
 * absence: a load balancer may answer height and status from different nodes.
 */
export function solanaSignatureOutcome(
  status: SolanaSignatureStatus | null | undefined,
  height: bigint,
  lastValidBlockHeight: bigint,
): "confirmed" | "failed" | "pending" | "unknown" {
  if (!status && height > lastValidBlockHeight) return "unknown";
  if (
    !status ||
    (status.confirmationStatus !== "confirmed" &&
      status.confirmationStatus !== "finalized")
  ) {
    return "pending";
  }
  if (status.err) return "failed";
  return "confirmed";
}

const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function base64ToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(base64Bytes(value));
  let buffer = 0;
  let bits = 0;
  let out = 0;
  for (const char of value) {
    const digit = BASE64.indexOf(char);
    if (digit < 0) continue;
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[out++] = (buffer >> bits) & 0xff;
    }
  }
  return bytes;
}

/** The program's CLAIM_PAGE_BITS: leaf indexes per `ClaimPage` account. */
export const SOLANA_CLAIM_PAGE_BITS = 8192;
/** The bitmap's offset in a `ClaimPage`: discriminator, version, league, page. */
const CLAIM_BITMAP_OFFSET = 8 + 1 + 32 + 8;
/** The RPC limit of `getMultipleAccounts`. */
const MAX_ACCOUNTS_PER_READ = 100;

/**
 * Whether the program already paid each leaf, read from the leaf's claim
 * page at confirmed commitment. Only a page that does not exist (a null
 * entry) means unpaid. A short list or a malformed entry throws.
 */
export async function readSolanaLeavesClaimed(
  rpc: SolanaRpc,
  leaves: readonly { page: string; index: number }[],
): Promise<boolean[]> {
  const pages = [...new Set(leaves.map((leaf) => leaf.page))];
  const bitmaps = new Map<string, Uint8Array>();
  for (let start = 0; start < pages.length; start += MAX_ACCOUNTS_PER_READ) {
    const batch = pages.slice(start, start + MAX_ACCOUNTS_PER_READ);
    const result = (await rpc.call("getMultipleAccounts", [
      batch,
      { encoding: "base64", commitment: "confirmed" },
    ])) as { value?: ({ data?: unknown[] } | null)[] } | null;
    const entries = result?.value;
    if (!Array.isArray(entries) || entries.length !== batch.length) {
      throw new SolanaRpcError("getMultipleAccounts: no account list");
    }
    batch.forEach((page, i) => {
      const entry = entries[i];
      if (entry === null) return;
      const data = entry?.data?.[0];
      if (typeof data !== "string") {
        throw new SolanaRpcError("getMultipleAccounts: malformed claim page");
      }
      bitmaps.set(page, base64ToBytes(data));
    });
  }
  return leaves.map((leaf) => {
    const bitmap = bitmaps.get(leaf.page);
    if (!bitmap) return false;
    const bit = leaf.index % SOLANA_CLAIM_PAGE_BITS;
    const byte = bitmap[CLAIM_BITMAP_OFFSET + Math.floor(bit / 8)] ?? 0;
    return (byte & (1 << (bit % 8))) !== 0;
  });
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Whether the text is a base58 Solana public key: exactly 32 bytes. */
export function isSolanaAddress(text: string): boolean {
  if (text.length < 32 || text.length > 44) return false;
  let value = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  let leadingZeros = 0;
  while (text[leadingZeros] === "1") leadingZeros += 1;
  let length = 0;
  while (value > 0n) {
    value >>= 8n;
    length += 1;
  }
  return leadingZeros + length === 32;
}
