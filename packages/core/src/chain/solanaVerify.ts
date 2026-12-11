import { sha256, stringToBytes } from "viem";
import type { SolanaInstruction } from "../host/HostAdapter.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  associatedTokenAccount,
  base64ToBytes,
  type SolanaTransactionWire,
  TOKEN_PROGRAM,
} from "./solana.ts";

/**
 * Checks a Solana transaction the API built before the wallet signs it. The
 * League.fun wallet signs with no prompt of its own, so this module is the
 * only check between the amount the player saw and the charge. Core decodes
 * here and nowhere else, and it never builds instruction data (DECISIONS
 * 2026-10-16). Account orders follow `apps/api/pkg/solanaprogram`.
 */

export class SolanaTransactionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolanaTransactionRefused";
  }
}

const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111";
const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
/** SetComputeUnitLimit and SetComputeUnitPrice. */
const COMPUTE_BUDGET_KINDS = new Set([2, 3]);
/** Create and create-idempotent; an empty body is the create. */
const ATA_CREATE_KINDS = new Set([0, 1]);
const TRANSFER_CHECKED = 12;

/** Anchor's instruction tag: the first 8 bytes of sha256("global:<name>"). */
function anchorTag(name: string): Uint8Array {
  return sha256(stringToBytes(`global:${name}`), "bytes").slice(0, 8);
}

const JOIN_LEAGUE_TAG = anchorTag("join_league");
const BUY_PRO_TAG = anchorTag("buy_pro");
const CREATE_LEAGUE_TAG = anchorTag("create_league");
const CLAIM_SETTLEMENT_TAG = anchorTag("claim_settlement");
/** Tag, UUID, entry fee, treasury seed, settlement time, referrer, referral bps, expiry. */
const CREATE_LEAGUE_BYTES = 8 + 16 + 8 + 8 + 8 + 32 + 2 + 8;
/** Tag, index, amount, proof length; 32 bytes per proof node follow. */
const CLAIM_SETTLEMENT_HEAD = 8 + 8 + 8 + 4;
/** Tag, amount, referrer, referral bps, expiry. */
const JOIN_LEAGUE_BYTES = 8 + 8 + 32 + 2 + 8;
const BUY_PRO_BYTES = 8 + 8;

function refuse(message: string): never {
  throw new SolanaTransactionRefused(message);
}

function readU64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i] ?? 0);
  }
  return value;
}

function readU32(bytes: Uint8Array, offset: number): number {
  let value = 0;
  for (let i = 3; i >= 0; i -= 1) {
    value = value * 256 + (bytes[offset + i] ?? 0);
  }
  return value;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return prefix.every((byte, i) => bytes[i] === byte);
}

function accountAt(instruction: SolanaInstruction, index: number): string {
  return instruction.accounts[index]?.pubkey ?? "";
}

function requireSigner(
  instruction: SolanaInstruction,
  index: number,
  wallet: string,
): void {
  const account = instruction.accounts[index];
  if (account?.pubkey !== wallet || !account.is_signer) {
    refuse("The transaction is not signed by this wallet.");
  }
}

function checkComputeBudget(instruction: SolanaInstruction): void {
  const data = base64ToBytes(instruction.data);
  if (
    instruction.accounts.length > 0 ||
    !COMPUTE_BUDGET_KINDS.has(data[0] ?? -1)
  ) {
    refuse("The transaction carries an unexpected compute budget step.");
  }
}

/** An associated token account create that only `payer` pays for. */
async function checkAccountCreate(
  instruction: SolanaInstruction,
  expected: { payer: string; owner: string; mint: string },
): Promise<void> {
  const data = base64ToBytes(instruction.data);
  const ata = await associatedTokenAccount(expected.owner, expected.mint);
  if (
    data.length > 1 ||
    (data.length === 1 && !ATA_CREATE_KINDS.has(data[0] ?? -1)) ||
    accountAt(instruction, 1) !== ata ||
    accountAt(instruction, 2) !== expected.owner ||
    accountAt(instruction, 3) !== expected.mint ||
    accountAt(instruction, 5) !== TOKEN_PROGRAM
  ) {
    refuse("The transaction creates an unexpected token account.");
  }
  requireSigner(instruction, 0, expected.payer);
}

function checkEnvelope(
  wire: SolanaTransactionWire,
  expected: { chain: string; wallet: string },
): void {
  if (wire.chain !== expected.chain || wire.from !== expected.wallet) {
    refuse("The transaction is for another chain or wallet.");
  }
}

/**
 * The program's own instruction must be the only one of its program, and
 * every other instruction must move no money.
 */
async function programInstruction(
  wire: SolanaTransactionWire,
  expected: { program: string; wallet: string; mint: string },
): Promise<SolanaInstruction> {
  const own = wire.instructions.filter((i) => i.program === expected.program);
  const [only] = own;
  if (!only || own.length !== 1) {
    refuse("The transaction does not hold exactly one League.fun step.");
  }
  for (const instruction of wire.instructions) {
    if (instruction.program === expected.program) continue;
    if (instruction.program === ED25519_PROGRAM) {
      if (instruction.accounts.length > 0) {
        refuse("The transaction carries an unexpected signature check.");
      }
    } else if (instruction.program === COMPUTE_BUDGET_PROGRAM) {
      checkComputeBudget(instruction);
    } else if (instruction.program === ASSOCIATED_TOKEN_PROGRAM) {
      await checkAccountCreate(instruction, {
        payer: expected.wallet,
        owner: expected.wallet,
        mint: expected.mint,
      });
    } else {
      refuse("The transaction calls a program this app does not expect.");
    }
  }
  return only;
}

/** Accounts 1, 4, 6 and 8 of `join_league`: mint, payer's account, payer, token program. */
export async function verifySolanaJoin(
  wire: SolanaTransactionWire,
  expected: {
    chain: string;
    program: string;
    mint: string;
    wallet: string;
    amount: bigint;
  },
): Promise<void> {
  checkEnvelope(wire, expected);
  const join = await programInstruction(wire, expected);
  const data = base64ToBytes(join.data);
  if (data.length !== JOIN_LEAGUE_BYTES || !startsWith(data, JOIN_LEAGUE_TAG)) {
    refuse("The transaction is not a league join.");
  }
  if (readU64(data, 8) !== expected.amount) {
    refuse("The transaction charges another amount than the entry fee.");
  }
  const source = await associatedTokenAccount(expected.wallet, expected.mint);
  if (
    accountAt(join, 1) !== expected.mint ||
    accountAt(join, 4) !== source ||
    accountAt(join, 8) !== TOKEN_PROGRAM
  ) {
    refuse("The transaction pays from another token account.");
  }
  requireSigner(join, 6, expected.wallet);
}

/** Accounts 1, 2, 4 and 5 of `buy_pro`: mint, buyer's account, buyer, token program. */
export async function verifySolanaBuyPro(
  wire: SolanaTransactionWire,
  expected: {
    chain: string;
    program: string;
    mint: string;
    wallet: string;
    amount: bigint;
  },
): Promise<void> {
  checkEnvelope(wire, expected);
  const buy = await programInstruction(wire, expected);
  const data = base64ToBytes(buy.data);
  if (data.length !== BUY_PRO_BYTES || !startsWith(data, BUY_PRO_TAG)) {
    refuse("The transaction is not a PRO purchase.");
  }
  if (readU64(data, 8) !== expected.amount) {
    refuse("The transaction charges another amount than the PRO price.");
  }
  const source = await associatedTokenAccount(expected.wallet, expected.mint);
  if (
    accountAt(buy, 1) !== expected.mint ||
    accountAt(buy, 2) !== source ||
    accountAt(buy, 5) !== TOKEN_PROGRAM
  ) {
    refuse("The transaction pays from another token account.");
  }
  requireSigner(buy, 4, expected.wallet);
}

/**
 * A withdraw: one `TransferChecked` [12, u64 amount, u8 decimals] over source,
 * mint, destination, owner. No account create: the gas sponsor pays its rent,
 * and a recipient that closes the account keeps it (docs/DECISIONS.md,
 * 2026-11-09).
 */
export async function verifySolanaWithdraw(
  wire: SolanaTransactionWire,
  expected: {
    chain: string;
    mint: string;
    decimals: number;
    wallet: string;
    to: string;
    amount: bigint;
  },
): Promise<void> {
  checkEnvelope(wire, expected);
  const transfers: SolanaInstruction[] = [];
  for (const instruction of wire.instructions) {
    if (instruction.program === TOKEN_PROGRAM) {
      transfers.push(instruction);
    } else if (instruction.program === COMPUTE_BUDGET_PROGRAM) {
      checkComputeBudget(instruction);
    } else {
      refuse("The transaction calls a program this app does not expect.");
    }
  }
  await checkSingleTransfer(transfers, expected);
}

/** The one `TransferChecked` of `amount` from `wallet`'s account to `to`'s. */
async function checkSingleTransfer(
  transfers: readonly SolanaInstruction[],
  expected: {
    mint: string;
    decimals: number;
    wallet: string;
    to: string;
    amount: bigint;
  },
): Promise<void> {
  const [transfer] = transfers;
  if (!transfer || transfers.length !== 1) {
    refuse("The transaction does not hold exactly one transfer.");
  }
  const data = base64ToBytes(transfer.data);
  if (
    data.length !== 10 ||
    data[0] !== TRANSFER_CHECKED ||
    readU64(data, 1) !== expected.amount ||
    data[9] !== expected.decimals
  ) {
    refuse("The transfer moves another amount than the one you entered.");
  }
  const [source, destination] = await Promise.all([
    associatedTokenAccount(expected.wallet, expected.mint),
    associatedTokenAccount(expected.to, expected.mint),
  ]);
  if (
    accountAt(transfer, 0) !== source ||
    accountAt(transfer, 1) !== expected.mint ||
    accountAt(transfer, 2) !== destination
  ) {
    refuse("The transfer goes to another account than the one you entered.");
  }
  requireSigner(transfer, 3, expected.wallet);
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_CREATE_IDEMPOTENT = 1;

/**
 * "Pay from your wallet" on Solana: one `TransferChecked` from the brought
 * wallet (`wallet`) to the League.fun wallet (`to`). The API may put one
 * create-idempotent of `to`'s token account before it, which the brought
 * wallet pays for. Only the idempotent create: a plain create fails when the
 * account appears between the build and the send.
 */
export async function verifySolanaDeposit(
  wire: SolanaTransactionWire,
  expected: {
    chain: string;
    mint: string;
    decimals: number;
    wallet: string;
    to: string;
    amount: bigint;
  },
): Promise<{ createsAccount: boolean }> {
  checkEnvelope(wire, expected);
  const transfers: SolanaInstruction[] = [];
  let creates = 0;
  // No compute budget: the brought wallet pays its fee, and core counts only
  // the signature fee (DECISIONS 2026-12-08, Solana "Pay from your wallet",
  // #4). The API adds none to a deposit.
  for (const instruction of wire.instructions) {
    if (instruction.program === TOKEN_PROGRAM) {
      transfers.push(instruction);
    } else if (instruction.program === ASSOCIATED_TOKEN_PROGRAM) {
      creates += 1;
      if (creates > 1 || transfers.length > 0) {
        refuse("The transaction creates an unexpected token account.");
      }
      const data = base64ToBytes(instruction.data);
      if (
        data.length !== 1 ||
        data[0] !== ATA_CREATE_IDEMPOTENT ||
        accountAt(instruction, 4) !== SYSTEM_PROGRAM
      ) {
        refuse("The transaction creates an unexpected token account.");
      }
      await checkAccountCreate(instruction, {
        payer: expected.wallet,
        owner: expected.to,
        mint: expected.mint,
      });
    } else {
      refuse("The transaction calls a program this app does not expect.");
    }
  }
  await checkSingleTransfer(transfers, expected);
  return { createsAccount: creates === 1 };
}

/**
 * Accounts 1, 5 and 8 of `create_league`: mint, creator, token program. A
 * create moves none of the creator's USDC: the treasury vault seeds the
 * league and the rent vault pays rent (DECISIONS 2026-09-23 #8). So the
 * creator's token account must not appear at all.
 */
export async function verifySolanaCreate(
  wire: SolanaTransactionWire,
  expected: { chain: string; program: string; mint: string; wallet: string },
): Promise<void> {
  checkEnvelope(wire, expected);
  const create = await programInstruction(wire, expected);
  const data = base64ToBytes(create.data);
  if (
    data.length !== CREATE_LEAGUE_BYTES ||
    !startsWith(data, CREATE_LEAGUE_TAG)
  ) {
    refuse("The transaction is not a league create.");
  }
  const own = await associatedTokenAccount(expected.wallet, expected.mint);
  if (
    accountAt(create, 1) !== expected.mint ||
    accountAt(create, 8) !== TOKEN_PROGRAM ||
    create.accounts.some((account) => account.pubkey === own)
  ) {
    refuse("The transaction touches a token account a create does not use.");
  }
  requireSigner(create, 5, expected.wallet);
}

/**
 * Each instruction is one `claim_settlement` of the deployment that pays one
 * listed leaf to the wallet's token account. Accounts 1, 5, 6 and 7: mint,
 * account, destination, token program. No account may sign: a claim needs no
 * signature beyond the fee payer's, so a signer is authority it does not need.
 */
export async function verifySolanaClaim(
  instructions: readonly SolanaInstruction[],
  expected: {
    program: string;
    mint: string;
    wallet: string;
    leaves: readonly { index: number; amount: bigint }[];
  },
): Promise<void> {
  if (instructions.length !== expected.leaves.length) {
    refuse("The transaction does not match the prizes on this card.");
  }
  const destination = await associatedTokenAccount(
    expected.wallet,
    expected.mint,
  );
  instructions.forEach((claim, i) => {
    const leaf = expected.leaves[i];
    const data = base64ToBytes(claim.data);
    if (
      !leaf ||
      claim.program !== expected.program ||
      !startsWith(data, CLAIM_SETTLEMENT_TAG) ||
      data.length !== CLAIM_SETTLEMENT_HEAD + 32 * readU32(data, 24)
    ) {
      refuse("The transaction is not a prize claim.");
    }
    if (
      readU64(data, 8) !== BigInt(leaf.index) ||
      readU64(data, 16) !== leaf.amount
    ) {
      refuse("The claim pays another amount than the card shows.");
    }
    if (
      accountAt(claim, 1) !== expected.mint ||
      accountAt(claim, 5) !== expected.wallet ||
      accountAt(claim, 6) !== destination ||
      accountAt(claim, 7) !== TOKEN_PROGRAM
    ) {
      refuse("The claim pays another account than this wallet.");
    }
    if (claim.accounts.some((account) => account.is_signer)) {
      refuse("The claim asks for a signature it does not need.");
    }
  });
}
