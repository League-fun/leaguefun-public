import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AnchorProvider,
  type BN,
  type Idl,
  Program,
  Wallet,
} from "@anchor-lang/core";
import {
  type AddressLookupTableAccount,
  AddressLookupTableProgram,
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccount,
  getAccount,
  getAssociatedTokenAddressSync,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";
import { env, paths, sleep, until } from "./harness.ts";

// The local validator and the program solana-deploy deployed, read from the
// inventory it wrote (deployments/local-stack.json and local-idl.json).

type Stack = {
  genesisHash: string;
  program: string;
  config: string;
  paymentMint: string;
  treasuryVault: string;
  feeDestination: string;
  rentVault: string;
  referralVault: string;
};
type DynamicProgram = Omit<Program, "account"> & {
  account: Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
};

const stack = JSON.parse(readFileSync(paths.solanaStack, "utf8")) as Stack;
export const chainKey = `solana:${stack.genesisHash.slice(0, 32)}`;
const programId = new PublicKey(stack.program);
const config = new PublicKey(stack.config);
const mint = new PublicKey(stack.paymentMint);
const feeDestination = new PublicKey(stack.feeDestination);
const rentVault = new PublicKey(stack.rentVault);
const referralVault = new PublicKey(stack.referralVault);
const authority = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(
      readFileSync(
        resolve(paths.solanaFixtures, "local-authority.json"),
        "utf8",
      ),
    ),
  ),
);

const connection = new Connection(env.solanaRpc, {
  commitment: "confirmed",
  disableRetryOnRateLimit: true,
});
const program = new Program(
  JSON.parse(readFileSync(paths.solanaIdl, "utf8")) as Idl,
  new AnchorProvider(connection, new Wallet(authority), {
    commitment: "confirmed",
  }),
) as unknown as DynamicProgram;

const pda = (...seeds: Buffer[]) =>
  PublicKey.findProgramAddressSync(seeds, programId)[0];
const tokenAccountOf = (owner: PublicKey) =>
  getAssociatedTokenAddressSync(mint, owner);

let lookupTable: Promise<AddressLookupTableAccount> | undefined;

/** One table of the addresses every join shares, so a join fits one packet. */
function sharedLookupTable(): Promise<AddressLookupTableAccount> {
  lookupTable ??= (async () => {
    const recentSlot = Math.max(0, (await connection.getSlot("finalized")) - 1);
    const [create, address] = AddressLookupTableProgram.createLookupTable({
      authority: authority.publicKey,
      payer: authority.publicKey,
      recentSlot,
    });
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
    const extend = AddressLookupTableProgram.extendLookupTable({
      lookupTable: address,
      authority: authority.publicKey,
      payer: authority.publicKey,
      addresses,
    });
    await send([create, extend], [authority], authority, false);
    return until(
      "the lookup table to activate",
      async () => {
        const table = (
          await connection.getAddressLookupTable(address, {
            commitment: "confirmed",
          })
        ).value;
        return table !== null &&
          table.state.addresses.length === addresses.length &&
          (await connection.getSlot("confirmed")) > table.state.lastExtendedSlot
          ? table
          : undefined;
      },
      30_000,
      200,
    );
  })();
  return lookupTable;
}

/** Signs and sends one v0 transaction and waits until it is confirmed. */
export async function send(
  instructions: TransactionInstruction[],
  signers: Keypair[],
  payer: Keypair = signers[0],
  useTable = true,
): Promise<string> {
  const tables = useTable ? [await sharedLookupTable()] : [];
  const latest = await connection.getLatestBlockhash("confirmed");
  const transaction = new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: latest.blockhash,
      instructions,
    }).compileToV0Message(tables),
  );
  transaction.sign([...new Set([payer, ...signers])]);
  const signature = await connection.sendTransaction(transaction);
  const result = await connection.confirmTransaction(
    { ...latest, signature },
    "confirmed",
  );
  if (result.value.err !== null) {
    throw new Error(
      `transaction ${signature} failed: ${JSON.stringify(result.value.err)}`,
    );
  }
  return signature;
}

export function newWallet(): Keypair {
  return Keypair.generate();
}

/** SOL for fees and local USDC-equivalent tokens from the mint authority. */
export async function fund(wallet: Keypair, atomic: bigint): Promise<void> {
  const signature = await connection.requestAirdrop(
    wallet.publicKey,
    2_000_000_000,
  );
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction({ ...latest, signature }, "confirmed");
  const account = await createAssociatedTokenAccount(
    connection,
    authority,
    mint,
    wallet.publicKey,
    { commitment: "confirmed" },
  );
  if (atomic > 0n) {
    await mintTo(connection, authority, mint, account, authority, atomic, [], {
      commitment: "confirmed",
    });
  }
}

export async function balance(owner: PublicKey): Promise<bigint> {
  return (await getAccount(connection, tokenAccountOf(owner), "confirmed"))
    .amount;
}

/** The wire form of an instruction the API returns. */
export type ApiInstruction = {
  program: string;
  data: string;
  accounts: { pubkey: string; is_signer: boolean; is_writable: boolean }[];
};

export function fromApi(instruction: ApiInstruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(instruction.program),
    data: Buffer.from(instruction.data, "base64"),
    keys: instruction.accounts.map((meta) => ({
      pubkey: new PublicKey(meta.pubkey),
      isSigner: meta.is_signer,
      isWritable: meta.is_writable,
    })),
  });
}

export async function referralClaimable(referrer: PublicKey): Promise<bigint> {
  const address = pda(
    Buffer.from("referral"),
    config.toBuffer(),
    referrer.toBuffer(),
  );
  const info = await connection.getAccountInfo(address, "confirmed");
  if (info === null) return 0n;
  const stored = (await program.account.referralBalance.fetch(address)) as {
    claimable: BN;
  };
  return BigInt(stored.claimable.toString());
}

/** Whether the validator answers at all. */
export async function reachable(): Promise<boolean> {
  try {
    await Promise.race([
      connection.getSlot("confirmed"),
      sleep(3_000).then(() => {
        throw new Error("timeout");
      }),
    ]);
    return true;
  } catch {
    return false;
  }
}
