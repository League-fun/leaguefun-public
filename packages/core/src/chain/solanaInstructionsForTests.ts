import { sha256, stringToBytes } from "viem";
import type { SolanaInstruction } from "../host/HostAdapter.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  associatedTokenAccount,
  TOKEN_PROGRAM,
} from "./solana.ts";

/**
 * Test fixtures in the layouts of `apps/api/pkg/solanaprogram` and
 * `apps/api/pkg/solanatx`. Tests only: the app never builds instruction data.
 */

export const TEST_PROGRAM = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
const FILLER = "11111111111111111111111111111111";

const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk =
      ((bytes[i] ?? 0) << 16) |
      ((bytes[i + 1] ?? 0) << 8) |
      (bytes[i + 2] ?? 0);
    const chars = Math.min(4, Math.ceil(((bytes.length - i) * 8) / 6));
    for (let c = 0; c < 4; c += 1) {
      out += c < chars ? ALPHABET[(chunk >> (18 - 6 * c)) & 63] : "=";
    }
  }
  return out;
}

function u64(value: bigint): number[] {
  return Array.from({ length: 8 }, (_, i) =>
    Number((value >> BigInt(8 * i)) & 0xffn),
  );
}

function tag(name: string): number[] {
  return [...sha256(stringToBytes(`global:${name}`), "bytes").slice(0, 8)];
}

function meta(pubkey: string, is_signer = false, is_writable = false) {
  return { pubkey, is_signer, is_writable };
}

export async function testJoinInstruction(params: {
  wallet: string;
  mint: string;
  amount: bigint;
  program?: string;
}): Promise<SolanaInstruction> {
  const source = await associatedTokenAccount(params.wallet, params.mint);
  const data = [
    ...tag("join_league"),
    ...u64(params.amount),
    ...new Array(32).fill(0),
    0,
    0,
    ...u64(1_900_000_000n),
  ];
  return {
    program: params.program ?? TEST_PROGRAM,
    data: base64(Uint8Array.from(data)),
    accounts: [
      meta(FILLER),
      meta(params.mint),
      meta(FILLER, false, true),
      meta(FILLER, false, true),
      meta(source, false, true),
      meta(FILLER, false, true),
      meta(params.wallet, true),
      meta(FILLER),
      meta(TOKEN_PROGRAM),
    ],
  };
}

export async function testBuyProInstruction(params: {
  wallet: string;
  mint: string;
  amount: bigint;
}): Promise<SolanaInstruction> {
  const source = await associatedTokenAccount(params.wallet, params.mint);
  return {
    program: TEST_PROGRAM,
    data: base64(Uint8Array.from([...tag("buy_pro"), ...u64(params.amount)])),
    accounts: [
      meta(FILLER),
      meta(params.mint),
      meta(source, false, true),
      meta(FILLER, false, true),
      meta(params.wallet, true),
      meta(TOKEN_PROGRAM),
    ],
  };
}

export async function testCreateAccountInstruction(params: {
  payer: string;
  owner: string;
  mint: string;
}): Promise<SolanaInstruction> {
  const account = await associatedTokenAccount(params.owner, params.mint);
  return {
    program: ASSOCIATED_TOKEN_PROGRAM,
    data: base64(Uint8Array.from([1])),
    accounts: [
      meta(params.payer, true, true),
      meta(account, false, true),
      meta(params.owner),
      meta(params.mint),
      meta(FILLER),
      meta(TOKEN_PROGRAM),
    ],
  };
}

export async function testTransferInstruction(params: {
  wallet: string;
  to: string;
  mint: string;
  amount: bigint;
  decimals?: number;
}): Promise<SolanaInstruction> {
  const [source, destination] = await Promise.all([
    associatedTokenAccount(params.wallet, params.mint),
    associatedTokenAccount(params.to, params.mint),
  ]);
  return {
    program: TOKEN_PROGRAM,
    data: base64(
      Uint8Array.from([12, ...u64(params.amount), params.decimals ?? 6]),
    ),
    accounts: [
      meta(source, false, true),
      meta(params.mint),
      meta(destination, false, true),
      meta(params.wallet, true),
    ],
  };
}

export function testCreateLeagueInstruction(params: {
  wallet: string;
  mint: string;
}): SolanaInstruction {
  const data = [
    ...tag("create_league"),
    ...new Array(16).fill(7),
    ...u64(5_000_000n),
    ...u64(0n),
    ...u64(1_900_000_000n),
    ...new Array(32).fill(0),
    0,
    0,
    ...u64(1_900_000_000n),
  ];
  return {
    program: TEST_PROGRAM,
    data: base64(Uint8Array.from(data)),
    accounts: [
      meta(FILLER),
      meta(params.mint),
      meta(FILLER, false, true),
      meta(FILLER, false, true),
      meta(FILLER, false, true),
      meta(params.wallet, true),
      meta(FILLER),
      meta(ASSOCIATED_TOKEN_PROGRAM),
      meta(TOKEN_PROGRAM),
      meta(FILLER),
      meta(FILLER, false, true),
      meta(FILLER),
      meta(TEST_PROGRAM),
    ],
  };
}

/** `destination` is the wallet's associated token account for `mint`. */
export function testClaimInstruction(params: {
  wallet: string;
  destination: string;
  mint: string;
  index: number;
  amount: bigint;
  page?: string;
}): SolanaInstruction {
  const data = [
    ...tag("claim_settlement"),
    ...u64(BigInt(params.index)),
    ...u64(params.amount),
    1,
    0,
    0,
    0,
    ...new Array(32).fill(9),
  ];
  return {
    program: TEST_PROGRAM,
    data: base64(Uint8Array.from(data)),
    accounts: [
      meta(FILLER),
      meta(params.mint),
      meta(FILLER, false, true),
      meta(FILLER, false, true),
      meta(params.page ?? FILLER, false, true),
      meta(params.wallet),
      meta(params.destination, false, true),
      meta(TOKEN_PROGRAM),
      meta(FILLER),
      meta(FILLER, false, true),
      meta(FILLER),
      meta(TEST_PROGRAM),
    ],
  };
}
