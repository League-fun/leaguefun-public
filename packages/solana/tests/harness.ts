import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AnchorProvider, BN, Program, setProvider } from "@anchor-lang/core";
import { keccak_256 } from "@noble/hashes/sha3";
import {
  Ed25519Program,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  sendAndConfirmTransaction,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { expect } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";

export const PROGRAM_ID = new PublicKey(
  "3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut",
);
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const AUTHORIZATION_TAG = Buffer.concat([
  Buffer.from("league.fun/authorization/v4", "utf8"),
  Buffer.alloc(5),
]);
const ZERO_KEY = PublicKey.default;
// One commitment for the blockhash, the preflight, and the confirmation, so
// the next transaction reads the state this one wrote.
export const CONFIRMED = {
  commitment: "confirmed",
  preflightCommitment: "confirmed",
} as const;
export const ENTRY_FEE = 10_000_000n;
// Account sizes, discriminators included; the program's unit tests pin them.
export const SPACE = {
  league: 236,
  claimPage: 1_074,
  referralBalance: 82,
  tokenAccount: 165,
};

type DynamicProgram = Omit<Program, "account"> & {
  account: Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
};

export type LeagueAccount = {
  state: Record<string, unknown>;
  settled: boolean;
  pool: BN;
  root: number[];
  total: BN;
  paid: BN;
};

function fixtureKeypair(name: string): Keypair {
  const bytes = JSON.parse(
    readFileSync(resolve("tests/fixtures", name), "utf8"),
  ) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

function u64(value: bigint | number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes;
}

function u16(value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

function word(value: bigint | number): Buffer {
  const bytes = Buffer.alloc(32);
  bytes.writeBigUInt64BE(BigInt(value), 24);
  return bytes;
}

export const sleep = (ms: number) =>
  new Promise((wait) => setTimeout(wait, ms));

/** OpenZeppelin standard leaf over (uint256 index, bytes32 account, uint256 amount). */
function leafHash(index: number, account: PublicKey, amount: bigint): Buffer {
  const inner = keccak_256(
    Buffer.concat([word(index), account.toBuffer(), word(amount)]),
  );
  return Buffer.from(keccak_256(inner));
}

function node(left: Buffer, right: Buffer): Buffer {
  const [low, high] =
    Buffer.compare(left, right) <= 0 ? [left, right] : [right, left];
  return Buffer.from(keccak_256(Buffer.concat([low, high])));
}

export type Entry = { account: PublicKey; amount: bigint };

/** A sorted-pair tree; an odd node moves up a level unchanged. */
export function merkleTree(entries: Entry[]) {
  const levels = [
    entries.map((entry, index) => leafHash(index, entry.account, entry.amount)),
  ];
  while (levels[levels.length - 1].length > 1) {
    const below = levels[levels.length - 1];
    const above: Buffer[] = [];
    for (let i = 0; i < below.length; i += 2) {
      above.push(
        i + 1 < below.length ? node(below[i], below[i + 1]) : below[i],
      );
    }
    levels.push(above);
  }
  const proof = (index: number): number[][] => {
    const siblings: number[][] = [];
    let position = index;
    for (const level of levels.slice(0, -1)) {
      const sibling = position ^ 1;
      if (sibling < level.length) siblings.push([...level[sibling]]);
      position >>= 1;
    }
    return siblings;
  };
  return {
    root: [...levels[levels.length - 1][0]],
    total: entries.reduce((sum, entry) => sum + entry.amount, 0n),
    proof,
  };
}

export async function expectProgramError(
  action: () => Promise<unknown>,
  expected: RegExp,
): Promise<void> {
  let failure: unknown;
  try {
    await action();
  } catch (error) {
    failure = error;
  }
  if (failure === undefined) {
    throw new Error("transaction unexpectedly succeeded");
  }
  const candidate = failure as { logs?: string[]; message?: string };
  const details = [candidate.message, ...(candidate.logs ?? [])]
    .filter(Boolean)
    .join("\n");
  const customCode = details.match(
    /"Custom":(\d+)|custom program error: 0x([0-9a-f]+)/i,
  );
  if (customCode !== null) {
    const code =
      customCode[1] !== undefined
        ? Number(customCode[1])
        : Number.parseInt(customCode[2], 16);
    const idlErrors = JSON.parse(
      readFileSync(resolve("target/idl/leaguefun_solana.json"), "utf8"),
    ).errors as Array<{ code: number; name: string; msg: string }>;
    const matching = idlErrors.find(({ name, msg }) =>
      expected.test(`${name} ${msg}`),
    );
    if (matching !== undefined) {
      expect(code).toBe(matching.code);
      return;
    }
  }
  expect(details).toMatch(expected);
}

export type Deployment = Awaited<ReturnType<typeof deploy>>;

/** Initializes a fresh Config with its own mint, treasury, and rent vault. */
export async function deploy(options: { rentVaultLamports?: number } = {}) {
  const provider = AnchorProvider.env();
  setProvider(provider);
  const connection = provider.connection;
  const idl = JSON.parse(
    readFileSync(resolve("target/idl/leaguefun_solana.json"), "utf8"),
  );
  const program = new Program(idl, provider) as unknown as DynamicProgram;
  const authority = fixtureKeypair("local-authority.json");
  while ((await connection.getSlot("finalized")) === 0) {
    await sleep(500);
  }
  const voucherSigner = Keypair.generate();
  const feeRecipient = Keypair.generate();
  const configId = [...Keypair.generate().publicKey.toBytes()];
  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), Buffer.from(configId)],
    PROGRAM_ID,
  );
  const [rentVault] = PublicKey.findProgramAddressSync(
    [Buffer.from("rent_vault"), config.toBuffer()],
    PROGRAM_ID,
  );
  const [referralVault] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_vault"), config.toBuffer()],
    PROGRAM_ID,
  );
  const [programData] = PublicKey.findProgramAddressSync(
    [PROGRAM_ID.toBuffer()],
    LOADER,
  );
  const genesisHash = [
    ...new PublicKey(await connection.getGenesisHash()).toBytes(),
  ];
  const mint = await createMint(
    connection,
    authority,
    authority.publicKey,
    null,
    6,
  );
  const treasuryVault = getAssociatedTokenAddressSync(mint, config, true);
  const feeDestination = await createAssociatedTokenAccount(
    connection,
    authority,
    mint,
    feeRecipient.publicKey,
  );
  await program.methods
    .initializeConfig({
      configId,
      networkGenesisHash: genesisHash,
      maintainer: authority.publicKey,
      settlementAuthority: authority.publicKey,
      voucherSigner: [...voucherSigner.publicKey.toBytes()],
      feeRecipient: feeRecipient.publicKey,
      protocolFeeBps: 500,
    })
    .accounts({
      config,
      treasuryVault,
      referralVault,
      paymentMint: mint,
      program: PROGRAM_ID,
      programData,
      authority: authority.publicKey,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .signers([authority])
    .rpc(CONFIRMED);
  await mintTo(
    connection,
    authority,
    mint,
    treasuryVault,
    authority,
    1_000_000_000,
  );
  const rentVaultLamports = options.rentVaultLamports ?? 10_000_000_000;
  if (rentVaultLamports > 0) {
    await program.methods
      .fundRentVault(new BN(rentVaultLamports))
      .accounts({
        config,
        rentVault,
        authority: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([authority])
      .rpc(CONFIRMED);
  }
  const { deploymentDomain } = (await program.account.config.fetch(config)) as {
    deploymentDomain: number[];
  };
  const d = {
    connection,
    program,
    authority,
    voucherSigner,
    feeRecipient,
    config,
    rentVault,
    referralVault,
    programData,
    genesisHash,
    mint,
    treasuryVault,
    feeDestination,
    deploymentDomain: Buffer.from(deploymentDomain),
  };
  return {
    ...d,
    send: (instructions: TransactionInstruction[], signers: Keypair[]) =>
      send(d.connection, instructions, signers),
  };
}

async function send(
  connection: AnchorProvider["connection"],
  instructions: TransactionInstruction[],
  signers: Keypair[],
): Promise<{ signature: string; bytes: number }> {
  const transaction = new Transaction().add(...instructions);
  transaction.feePayer = signers[0].publicKey;
  transaction.recentBlockhash = (
    await connection.getLatestBlockhash("confirmed")
  ).blockhash;
  transaction.sign(...signers);
  const bytes = transaction.serialize().length;
  const signature = await sendAndConfirmTransaction(
    connection,
    transaction,
    signers,
    {
      commitment: "confirmed",
    },
  );
  return { signature, bytes };
}

/** A wallet with a token account and `tokens` atomic units; SOL only when `sol`. */
export async function wallet(
  d: Deployment,
  tokens: bigint,
  options: { sol?: boolean } = {},
) {
  const keypair = Keypair.generate();
  if (options.sol ?? true) {
    await d.connection.confirmTransaction(
      await d.connection.requestAirdrop(keypair.publicKey, 2_000_000_000),
      "confirmed",
    );
  }
  const tokenAccount = await createAssociatedTokenAccount(
    d.connection,
    d.authority,
    d.mint,
    keypair.publicKey,
  );
  if (tokens > 0n) {
    await mintTo(
      d.connection,
      d.authority,
      d.mint,
      tokenAccount,
      d.authority,
      tokens,
    );
  }
  return { keypair, publicKey: keypair.publicKey, tokenAccount };
}

export type Wallet = Awaited<ReturnType<typeof wallet>>;

export const tokenBalance = async (d: Deployment, address: PublicKey) =>
  (await getAccount(d.connection, address)).amount;

export function leagueAddress(d: Deployment, uuid: number[]): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("league"), d.config.toBuffer(), Buffer.from(uuid)],
    PROGRAM_ID,
  )[0];
}

export function claimPageAddress(league: PublicKey, index: number): PublicKey {
  const page = Buffer.alloc(8);
  page.writeBigUInt64LE(BigInt(Math.floor(index / 8192)));
  return PublicKey.findProgramAddressSync(
    [Buffer.from("claims"), league.toBuffer(), page],
    PROGRAM_ID,
  )[0];
}

export function referralBalanceAddress(d: Deployment, referrer: PublicKey) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("referral"), d.config.toBuffer(), referrer.toBuffer()],
    PROGRAM_ID,
  )[0];
}

export async function fetchLeague(
  d: Deployment,
  league: PublicKey,
): Promise<LeagueAccount> {
  return (await d.program.account.league.fetch(league)) as LeagueAccount;
}

function commonVoucher(
  d: Deployment,
  operation: number,
  signer: PublicKey,
  expiresAt: bigint,
  referrer: PublicKey,
  referralBps: number,
): Buffer[] {
  return [
    AUTHORIZATION_TAG,
    Buffer.from([4, operation]),
    d.deploymentDomain,
    PROGRAM_ID.toBuffer(),
    d.config.toBuffer(),
    signer.toBuffer(),
    d.mint.toBuffer(),
    u64(expiresAt),
    referrer.toBuffer(),
    u16(referralBps),
  ];
}

export type CreateOptions = {
  entryFee?: bigint;
  treasurySeed?: bigint;
  eligibleIn?: number;
  expiresAt?: bigint;
  referrer?: PublicKey;
  referralBps?: number;
  uuid?: number[];
  payer?: Keypair;
  voucherSigner?: Keypair;
};

export async function createLeagueInstructions(
  d: Deployment,
  creator: PublicKey,
  options: CreateOptions = {},
) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const uuid = options.uuid ?? [
    ...Keypair.generate().publicKey.toBytes().slice(0, 16),
  ];
  const league = leagueAddress(d, uuid);
  const leagueVault = getAssociatedTokenAddressSync(d.mint, league, true);
  const args = {
    uuid,
    entryFee: new BN((options.entryFee ?? ENTRY_FEE).toString()),
    treasurySeed: new BN((options.treasurySeed ?? 0n).toString()),
    settlementEligibleAt: new BN(
      (now + BigInt(options.eligibleIn ?? 600)).toString(),
    ),
    referrer: options.referrer ?? ZERO_KEY,
    referralBps: options.referralBps ?? 0,
    expiresAt: new BN((options.expiresAt ?? now + 600n).toString()),
  };
  const message = Buffer.concat([
    ...commonVoucher(
      d,
      1,
      creator,
      BigInt(args.expiresAt.toString()),
      args.referrer,
      args.referralBps,
    ),
    Buffer.from(uuid),
    u64(BigInt(args.entryFee.toString())),
    u64(BigInt(args.treasurySeed.toString())),
    u64(BigInt(args.settlementEligibleAt.toString())),
  ]);
  const instruction = await d.program.methods
    .createLeague(args)
    .accounts({
      config: d.config,
      paymentMint: d.mint,
      league,
      treasuryVault: d.treasuryVault,
      leagueVault,
      creator,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rentVault: d.rentVault,
    })
    .instruction();
  const verification = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: (options.voucherSigner ?? d.voucherSigner).secretKey,
    message,
  });
  return {
    league,
    leagueVault,
    eligibleAt: Number(args.settlementEligibleAt.toString()),
    message,
    instructions: [verification, instruction],
  };
}

export async function createLeague(
  d: Deployment,
  creator: Keypair,
  options: CreateOptions = {},
) {
  const built = await createLeagueInstructions(d, creator.publicKey, options);
  const signers = options.payer ? [options.payer, creator] : [creator];
  const sent = await d.send(built.instructions, signers);
  return { ...built, bytes: sent.bytes };
}

export type JoinOptions = {
  referrer?: PublicKey;
  referralBps?: number;
  amount?: bigint;
  expiresAt?: bigint;
  payer?: Keypair;
  voucherSigner?: Keypair;
};

export async function joinLeagueInstructions(
  d: Deployment,
  league: PublicKey,
  player: Wallet,
  options: JoinOptions = {},
) {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const referrer = options.referrer ?? ZERO_KEY;
  const args = {
    amount: new BN((options.amount ?? ENTRY_FEE).toString()),
    referrer,
    referralBps: options.referralBps ?? 0,
    expiresAt: new BN((options.expiresAt ?? now + 600n).toString()),
  };
  const message = Buffer.concat([
    ...commonVoucher(
      d,
      2,
      player.publicKey,
      BigInt(args.expiresAt.toString()),
      referrer,
      args.referralBps,
    ),
    league.toBuffer(),
    u64(BigInt(args.amount.toString())),
  ]);
  const instruction = await d.program.methods
    .joinLeague(args)
    .accounts({
      config: d.config,
      paymentMint: d.mint,
      league,
      leagueVault: getAssociatedTokenAddressSync(d.mint, league, true),
      source: player.tokenAccount,
      feeDestination: d.feeDestination,
      wallet: player.publicKey,
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      referralVault: d.referralVault,
      rentVault: d.rentVault,
      systemProgram: SystemProgram.programId,
      // Anchor reads the program ID as an absent optional account.
      referralBalance: referrer.equals(ZERO_KEY)
        ? PROGRAM_ID
        : referralBalanceAddress(d, referrer),
    })
    .instruction();
  const verification = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: (options.voucherSigner ?? d.voucherSigner).secretKey,
    message,
  });
  return [verification, instruction];
}

export async function joinLeague(
  d: Deployment,
  league: PublicKey,
  player: Wallet,
  options: JoinOptions = {},
) {
  const instructions = await joinLeagueInstructions(d, league, player, options);
  const signers = options.payer
    ? [options.payer, player.keypair]
    : [player.keypair];
  return d.send(instructions, signers);
}

export async function sponsorLeague(
  d: Deployment,
  league: PublicKey,
  sponsor: Wallet,
  amount: bigint,
) {
  const instruction = await d.program.methods
    .sponsorLeague(new BN(amount.toString()))
    .accounts({
      config: d.config,
      paymentMint: d.mint,
      league,
      leagueVault: getAssociatedTokenAddressSync(d.mint, league, true),
      source: sponsor.tokenAccount,
      sponsor: sponsor.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return d.send([instruction], [sponsor.keypair]);
}

export async function cancelLeague(
  d: Deployment,
  league: PublicKey,
  authority: Keypair = d.authority,
) {
  const instruction = await d.program.methods
    .cancelLeague()
    .accounts({ config: d.config, league, authority: authority.publicKey })
    .instruction();
  return d.send([instruction], [authority]);
}

export async function publishSettlement(
  d: Deployment,
  league: PublicKey,
  tree: { root: number[]; total: bigint },
  authority: Keypair = d.authority,
  refund = false,
) {
  const instruction = await d.program.methods
    .publishSettlement({
      refund,
      root: tree.root,
      total: new BN(tree.total.toString()),
      listHash: [...keccak_256(Buffer.from(JSON.stringify(tree.root)))],
    })
    .accounts({
      config: d.config,
      paymentMint: d.mint,
      league,
      leagueVault: getAssociatedTokenAddressSync(d.mint, league, true),
      treasuryVault: d.treasuryVault,
      authority: authority.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return d.send([instruction], [authority]);
}

export const EMPTY_LIST = { root: Array(32).fill(0) as number[], total: 0n };

export async function claimSettlement(
  d: Deployment,
  league: PublicKey,
  claim: {
    index: number;
    account: PublicKey;
    amount: bigint;
    proof: number[][];
    destination: PublicKey;
  },
  payer: Keypair = d.authority,
) {
  const instruction = await d.program.methods
    .claimSettlement({
      index: new BN(claim.index),
      amount: new BN(claim.amount.toString()),
      proof: claim.proof,
    })
    .accounts({
      config: d.config,
      paymentMint: d.mint,
      league,
      leagueVault: getAssociatedTokenAddressSync(d.mint, league, true),
      claimPage: claimPageAddress(league, claim.index),
      account: claim.account,
      destination: claim.destination,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
      rentVault: d.rentVault,
    })
    .instruction();
  return d.send([instruction], [payer]);
}

/** Waits until the validator clock reaches `unix`, so eligibility checks pass. */
export async function waitForChainTime(d: Deployment, unix: number) {
  for (;;) {
    const slot = await d.connection.getSlot("confirmed");
    const time = await d.connection.getBlockTime(slot);
    if (time !== null && time > unix) return;
    await sleep(400);
  }
}
