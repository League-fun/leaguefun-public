import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  AnchorProvider,
  BN,
  type Idl,
  Program,
  Wallet,
} from "@anchor-lang/core";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createMint,
  createMintToInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";
import { waitUntilFinalized } from "./bounded-local-connection.ts";
import {
  parseLocalRpcUrl,
  parseUpgradeableProgramData,
  verifyProgramBytes,
} from "./deployment-guards.ts";

// Deploys the program to the local validator and initializes its Config. Each
// step reads the chain and does only what is missing, so a rerun on the same
// ledger changes nothing; dev/up.sh resets the ledger with the database.

const PROGRAM_ID = new PublicKey(
  "3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut",
);
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const CONFIG_ID = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const AUTHORITY_LAMPORTS = 10_000_000_000;
const INITIAL_TREASURY_SEED = 1_000_000_000n;
const INVENTORY_PATH = "deployments/local.json";
const ARTIFACT_PATH = "target/deploy/leaguefun_solana.so";
const IDL_PATH = "target/idl/leaguefun_solana.json";
const AUTHORITY_PATH = "tests/fixtures/local-authority.json";
const PROGRAM_KEY_PATH = "tests/fixtures/local-program-keypair.json";

type DynamicProgram = Omit<Program, "account"> & {
  account: Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
};

const rpcUrl = process.env.LF_SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
parseLocalRpcUrl(rpcUrl);
const authority = fixtureKeypair(AUTHORITY_PATH);
const mintKeypair = fixtureKeypair("tests/fixtures/local-mint-keypair.json");
const voucherSigner = fixtureKeypair(
  "tests/fixtures/local-voucher-signer.json",
);
const artifact = readFileSync(ARTIFACT_PATH);
const idlBytes = readFileSync(IDL_PATH);
const idl = JSON.parse(idlBytes.toString("utf8")) as Idl;
if (idl.address !== PROGRAM_ID.toBase58()) {
  throw new Error("the IDL address is not the local program");
}
// No overall deadline: each call waits only for the local validator. Each step
// confirms at "confirmed", and the script waits for finality once, before it
// writes the inventory (waitUntilFinalized).
const COMMITMENT = "confirmed";
const connection = new Connection(rpcUrl, COMMITMENT);
const provider = new AnchorProvider(connection, new Wallet(authority), {
  commitment: COMMITMENT,
});
const program = new Program(idl, provider) as unknown as DynamicProgram;
const mint = mintKeypair.publicKey;
const [config] = PublicKey.findProgramAddressSync(
  [Buffer.from("config"), CONFIG_ID],
  PROGRAM_ID,
);
const [programData] = PublicKey.findProgramAddressSync(
  [PROGRAM_ID.toBuffer()],
  LOADER,
);
const treasuryVault = getAssociatedTokenAddressSync(mint, config, true);
const genesisHash = await connection.getGenesisHash();

const balance = await connection.getBalance(authority.publicKey);
if (balance < AUTHORITY_LAMPORTS) {
  const signature = await connection.requestAirdrop(
    authority.publicKey,
    AUTHORITY_LAMPORTS - balance,
  );
  const latest = await connection.getLatestBlockhash(COMMITMENT);
  await connection.confirmTransaction({ ...latest, signature }, COMMITMENT);
}

if (!(await deployedBytesMatch())) {
  const deploy = spawnSync(
    "solana",
    [
      "program",
      "deploy",
      "--url",
      rpcUrl,
      "--commitment",
      COMMITMENT,
      "--keypair",
      AUTHORITY_PATH,
      "--upgrade-authority",
      AUTHORITY_PATH,
      "--program-id",
      PROGRAM_KEY_PATH,
      ARTIFACT_PATH,
    ],
    { stdio: "inherit", timeout: 180_000 },
  );
  if (deploy.status !== 0 || !(await deployedBytesMatch())) {
    throw new Error("the local program deploy did not land the built bytes");
  }
}

if ((await connection.getAccountInfo(mint)) === null) {
  await createMint(
    connection,
    authority,
    authority.publicKey,
    authority.publicKey,
    6,
    mintKeypair,
    { commitment: COMMITMENT },
  );
}
await getOrCreateAssociatedTokenAccount(
  connection,
  authority,
  mint,
  config,
  true,
  COMMITMENT,
  { commitment: COMMITMENT },
);

if ((await connection.getAccountInfo(config)) === null) {
  await program.methods
    .initializeConfig({
      configId: Array.from(CONFIG_ID),
      networkGenesisHash: Array.from(new PublicKey(genesisHash).toBytes()),
      maintainer: authority.publicKey,
      settlementAuthority: authority.publicKey,
      voucherSigner: Array.from(voucherSigner.publicKey.toBytes()),
      feeRecipient: authority.publicKey,
      protocolFeeBps: 500,
    })
    .accounts({
      config,
      treasuryVault,
      paymentMint: mint,
      program: PROGRAM_ID,
      programData,
      authority: authority.publicKey,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .signers([authority])
    .rpc({ commitment: COMMITMENT });
}

if ((await getAccount(connection, treasuryVault)).amount === 0n) {
  const source = await getOrCreateAssociatedTokenAccount(
    connection,
    authority,
    mint,
    authority.publicKey,
    false,
    COMMITMENT,
    { commitment: COMMITMENT },
  );
  const fund = await program.methods
    .fundTreasury(new BN(INITIAL_TREASURY_SEED.toString()))
    .accounts({
      config,
      paymentMint: mint,
      source: source.address,
      treasuryVault,
      funder: authority.publicKey,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  await provider.sendAndConfirm(
    new Transaction().add(
      createMintToInstruction(
        mint,
        source.address,
        authority.publicKey,
        INITIAL_TREASURY_SEED,
      ),
      fund,
    ),
    [authority],
    { commitment: COMMITMENT },
  );
}

await waitUntilFinalized(connection);
const state = (await program.account.config.fetch(config)) as {
  admin: PublicKey;
  maintainer: PublicKey;
  settlementAuthority: PublicKey;
  deploymentDomain: number[];
};
const programDataInfo = await connection.getAccountInfo(programData);
if (programDataInfo === null) {
  throw new Error("the program has no ProgramData account");
}
const inventory = {
  schemaVersion: 1,
  rpcUrl,
  genesisHash,
  loader: LOADER.toBase58(),
  program: PROGRAM_ID.toBase58(),
  programData: programData.toBase58(),
  deployedSlot: parseUpgradeableProgramData(
    programDataInfo.data,
  ).slot.toString(),
  authorities: {
    upgrade: authority.publicKey.toBase58(),
    admin: state.admin.toBase58(),
    maintainer: state.maintainer.toBase58(),
    settlement: state.settlementAuthority.toBase58(),
    voucher: voucherSigner.publicKey.toBase58(),
  },
  mint: mint.toBase58(),
  config: config.toBase58(),
  deploymentDomainHex: Buffer.from(state.deploymentDomain).toString("hex"),
  treasuryVault: treasuryVault.toBase58(),
  voucherSigner: voucherSigner.publicKey.toBase58(),
  programSha256: sha256(artifact),
  idlSha256: sha256(idlBytes),
};
writeFileSync(
  `${INVENTORY_PATH}.tmp`,
  `${JSON.stringify(inventory, null, 2)}\n`,
);
renameSync(`${INVENTORY_PATH}.tmp`, INVENTORY_PATH);
process.stdout.write(
  `local Solana program ${PROGRAM_ID.toBase58()} and Config ${config.toBase58()} are ready\n`,
);

async function deployedBytesMatch(): Promise<boolean> {
  const info = await connection.getAccountInfo(programData);
  if (info === null) return false;
  try {
    verifyProgramBytes(
      parseUpgradeableProgramData(info.data).programBytes,
      artifact,
      "the deployed program",
    );
    return true;
  } catch {
    return false;
  }
}

function fixtureKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))),
  );
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
