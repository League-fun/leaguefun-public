import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
  AnchorProvider,
  BN,
  type Idl,
  Program,
  Wallet,
} from "@anchor-lang/core";
import {
  AddressLookupTableProgram,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";
import {
  createBoundedLocalConnection,
  waitUntilFinalized,
} from "./bounded-local-connection.ts";

// The local stack's run-time state on top of scripts/deploy-local.ts: the rent
// vault that pays create and claim rent (DECISIONS 2026-09-23 #8), the PRO
// price, SOL for the key that pays settlement and scheduled creates, and the
// fee recipient's token account. Each step reads the chain first, so a reboot
// repeats nothing that already holds.

const INVENTORY_PATH = "deployments/local.json";
const STACK_PATH = "deployments/local-stack.json";
// Clients outside the stack's build volume, the dual-chain suite among them,
// read the deployed interface here.
const IDL_COPY_PATH = "deployments/local-idl.json";
const IDL_PATH = "target/idl/leaguefun_solana.json";
const RENT_VAULT_FLOOR = 20_000_000_000n;
const AUTHORITY_FLOOR = 50_000_000_000n;
// Base's local PRO price (packages/contracts/script/DeployLocal.s.sol).
const PRO_PRICE = 100_000_000n;
// The browser's dev login signs as anvil accounts 1 to 9; each gets a Solana
// wallet with SOL for fees and local USDC-equivalent tokens.
const DEV_WALLETS = 9;
const DEV_LAMPORTS = 2_000_000_000;
const DEV_TOKENS = 1_000_000_000_000n;

type Inventory = {
  genesisHash: string;
  program: string;
  config: string;
  mint: string;
  treasuryVault: string;
  voucherSigner: string;
  deployedSlot: string;
  idlSha256: string;
  authorities: { admin: string; settlement: string };
};

type DynamicProgram = Omit<Program, "account"> & {
  account: Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
};

const rpcUrl = process.env.LF_SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
const inventory = JSON.parse(readFileSync(INVENTORY_PATH, "utf8")) as Inventory;
const authority = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(readFileSync("tests/fixtures/local-authority.json", "utf8")),
  ),
);
const connection = createBoundedLocalConnection(rpcUrl, {
  commitment: "confirmed",
  perCallTimeoutMs: 10_000,
  overallTimeoutMs: 120_000,
});
if ((await connection.getGenesisHash()) !== inventory.genesisHash) {
  throw new Error("the validator is not the ledger the inventory describes");
}
const provider = new AnchorProvider(connection, new Wallet(authority), {
  commitment: "confirmed",
});
const program = new Program(
  JSON.parse(readFileSync(IDL_PATH, "utf8")) as Idl,
  provider,
) as unknown as DynamicProgram;
const programId = new PublicKey(inventory.program);
const config = new PublicKey(inventory.config);
const mint = new PublicKey(inventory.mint);
const [rentVault] = PublicKey.findProgramAddressSync(
  [Buffer.from("rent_vault"), config.toBuffer()],
  programId,
);
const [referralVault] = PublicKey.findProgramAddressSync(
  [Buffer.from("referral_vault"), config.toBuffer()],
  programId,
);

const authorityLamports = BigInt(
  await connection.getBalance(authority.publicKey),
);
if (authorityLamports < AUTHORITY_FLOOR) {
  const signature = await connection.requestAirdrop(
    authority.publicKey,
    Number(AUTHORITY_FLOOR - authorityLamports),
  );
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction({ ...latest, signature }, "confirmed");
}

const rentLamports = BigInt(await connection.getBalance(rentVault));
if (rentLamports < RENT_VAULT_FLOOR) {
  await program.methods
    .fundRentVault(new BN((RENT_VAULT_FLOOR - rentLamports).toString()))
    .accounts({
      config,
      rentVault,
      authority: authority.publicKey,
      systemProgram: SystemProgram.programId,
    })
    .signers([authority])
    .rpc({ commitment: "confirmed" });
}

const state = (await program.account.config.fetch(config)) as {
  proPrice: BN;
  feeRecipient: PublicKey;
};
if (BigInt(state.proPrice.toString()) !== PRO_PRICE) {
  await program.methods
    .setProPrice(new BN(PRO_PRICE.toString()))
    .accounts({ config, authority: authority.publicKey })
    .signers([authority])
    .rpc({ commitment: "confirmed" });
}

// The program pays fees only into the recipient's associated token account.
const feeDestination = (
  await getOrCreateAssociatedTokenAccount(
    connection,
    authority,
    mint,
    state.feeRecipient,
    false,
    "confirmed",
    { commitment: "confirmed" },
  )
).address;
if (
  !feeDestination.equals(
    getAssociatedTokenAddressSync(mint, state.feeRecipient),
  )
) {
  throw new Error("fee destination is not the recipient's token account");
}

const fast = createBoundedLocalConnection(rpcUrl, {
  commitment: "confirmed",
  perCallTimeoutMs: 10_000,
  overallTimeoutMs: 120_000,
});
const lookupTable = await ensureLookupTable();
const devWallets = await Promise.all(
  Array.from({ length: DEV_WALLETS }, (_, i) => ensureDevWallet(i + 1)),
);

// The API's Solana reader starts its finalized cursor from this inventory.
await waitUntilFinalized(fast);
const stack = {
  schemaVersion: 1,
  rpcUrl,
  genesisHash: inventory.genesisHash,
  program: inventory.program,
  config: inventory.config,
  paymentMint: inventory.mint,
  tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
  treasuryVault: inventory.treasuryVault,
  feeDestination: feeDestination.toBase58(),
  voucherSigner: inventory.voucherSigner,
  settlementAuthority: inventory.authorities.settlement,
  admin: inventory.authorities.admin,
  rentVault: rentVault.toBase58(),
  referralVault: referralVault.toBase58(),
  proPrice: PRO_PRICE.toString(),
  protocolFeeBps: 500,
  startSlot: inventory.deployedSlot,
  lookupTable: lookupTable.toBase58(),
  devWallets,
};
const idl = readFileSync(IDL_PATH);
if (createHash("sha256").update(idl).digest("hex") !== inventory.idlSha256) {
  throw new Error("the built IDL is not the one the inventory records");
}
writeAtomic(IDL_COPY_PATH, idl);
writeAtomic(STACK_PATH, `${JSON.stringify(stack, null, 2)}\n`);
process.stdout.write(
  `${JSON.stringify({ status: "prepared", rentVault: rentVault.toBase58(), proPrice: PRO_PRICE.toString() })}\n`,
);

function writeAtomic(path: string, data: string | Buffer): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * The deployment's shared accounts in one address lookup table, so a join with
 * its voucher fits one packet. A table from an earlier run on this ledger is
 * kept when it still holds every address.
 */
async function ensureLookupTable(): Promise<PublicKey> {
  const addresses = [
    config,
    mint,
    feeDestination,
    referralVault,
    rentVault,
    SYSVAR_INSTRUCTIONS_PUBKEY,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    SystemProgram.programId,
    programId,
    new PublicKey("Ed25519SigVerify111111111111111111111111111"),
  ];
  const previous = previousLookupTable();
  if (previous !== null && (await lookupTableHolds(previous, addresses))) {
    return previous;
  }
  const recentSlot = Math.max(0, (await fast.getSlot("finalized")) - 1);
  const [create, address] = AddressLookupTableProgram.createLookupTable({
    authority: authority.publicKey,
    payer: authority.publicKey,
    recentSlot,
  });
  const extend = AddressLookupTableProgram.extendLookupTable({
    lookupTable: address,
    authority: authority.publicKey,
    payer: authority.publicKey,
    addresses,
  });
  const latest = await fast.getLatestBlockhash("confirmed");
  const transaction = new VersionedTransaction(
    new TransactionMessage({
      payerKey: authority.publicKey,
      recentBlockhash: latest.blockhash,
      instructions: [create, extend],
    }).compileToLegacyMessage(),
  );
  transaction.sign([authority]);
  const signature = await fast.sendTransaction(transaction);
  const result = await fast.confirmTransaction(
    { ...latest, signature },
    "confirmed",
  );
  if (result.value.err !== null) {
    throw new Error(`lookup table ${signature} failed`);
  }
  for (;;) {
    if (await lookupTableHolds(address, addresses)) return address;
    await new Promise((done) => setTimeout(done, 400));
  }
}

function previousLookupTable(): PublicKey | null {
  try {
    const previous = JSON.parse(readFileSync(STACK_PATH, "utf8")) as {
      genesisHash?: string;
      lookupTable?: string;
    };
    return previous.genesisHash === inventory.genesisHash &&
      previous.lookupTable
      ? new PublicKey(previous.lookupTable)
      : null;
  } catch {
    return null;
  }
}

/** Active means extended in a slot the cluster has already passed. */
async function lookupTableHolds(
  address: PublicKey,
  addresses: PublicKey[],
): Promise<boolean> {
  const table = (
    await fast.getAddressLookupTable(address, { commitment: "confirmed" })
  ).value;
  if (table === null) return false;
  const held = new Set(table.state.addresses.map((key) => key.toBase58()));
  return (
    addresses.every((key) => held.has(key.toBase58())) &&
    (await fast.getSlot("confirmed")) > table.state.lastExtendedSlot
  );
}

/**
 * A deterministic dev wallet, so dev-login.json names the same Solana wallet
 * for an anvil account on every boot.
 */
async function ensureDevWallet(
  index: number,
): Promise<{ index: number; address: string; secretKey: string }> {
  const seed = createHash("sha256")
    .update(`leaguefun-local-solana-dev-${index}`)
    .digest();
  const wallet = Keypair.fromSeed(seed);
  if ((await fast.getBalance(wallet.publicKey)) < DEV_LAMPORTS / 2) {
    const signature = await fast.requestAirdrop(wallet.publicKey, DEV_LAMPORTS);
    const latest = await fast.getLatestBlockhash("confirmed");
    await fast.confirmTransaction({ ...latest, signature }, "confirmed");
  }
  const account = await getOrCreateAssociatedTokenAccount(
    fast,
    authority,
    mint,
    wallet.publicKey,
    false,
    "confirmed",
    { commitment: "confirmed" },
  );
  const held = (await getAccount(fast, account.address, "confirmed")).amount;
  if (held < DEV_TOKENS) {
    await mintTo(
      fast,
      authority,
      mint,
      account.address,
      authority,
      DEV_TOKENS - held,
      [],
      { commitment: "confirmed" },
    );
  }
  return {
    index,
    address: wallet.publicKey.toBase58(),
    secretKey: Buffer.from(wallet.secretKey).toString("base64"),
  };
}
