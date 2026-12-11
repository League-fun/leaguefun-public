import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  AnchorProvider,
  BN,
  type Idl,
  Program,
  Wallet,
} from "@anchor-lang/core";
import {
  AddressLookupTableProgram,
  Connection,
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
  getMint,
  getOrCreateAssociatedTokenAccount,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";
import {
  assertAssociatedFeeDestination,
  assertCluster,
  assertClusterInputs,
  assertRentVaultLevels,
  clusterProfile,
  parseArguments,
  parseUpgradeableProgram,
  parseUpgradeableProgramData,
  planRoleHandover,
  untilPresent,
  verifyProgramBytes,
} from "./deployment-guards.ts";

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const CONFIG_SEED = Buffer.from("config");
const RENT_SEED = Buffer.from("rent_vault");
const REFERRAL_SEED = Buffer.from("referral_vault");

type DynamicProgram = Omit<Program, "account"> & {
  account: Record<string, { fetch(address: PublicKey): Promise<unknown> }>;
};

type ConfigState = {
  admin: PublicKey;
  maintainer: PublicKey;
  settlementAuthority: PublicKey;
  voucherSigner: number[];
  paymentMint: PublicKey;
  feeRecipient: PublicKey;
  protocolFeeBps: number;
  deploymentDomain: number[];
};

type Inventory = {
  genesisHash: string;
  program: string;
  config: string;
  startSlot: number;
  lookupTable: string;
};

if (process.argv.includes("--help")) {
  process.stdout.write(`Usage: pnpm deploy:cluster -- [options]

Required:
  --rpc-url URL
  --upgrade-authority KEYPAIR_PATH   the deployer; it stays the Config maintainer
  --payment-mint ADDRESS
  --fee-destination TOKEN_ACCOUNT
  --voucher-signer ADDRESS
  --settlement-authority ADDRESS     may be the voucher signer
  --protocol-fee-bps NUMBER
  --treasury-seed TOKEN_AMOUNT

Optional:
  --cluster devnet|mainnet   default devnet
  --admin ADDRESS   receives the Config admin and the upgrade authority last;
                    required on mainnet
  --program-keypair PATH     required on mainnet
  --max-len BYTES   program data size of the first deploy, for later upgrades
  --lookup-table ADDRESS
  --rent-vault-lamports NUMBER
  --rent-vault-alert-lamports NUMBER
  --key NAME
  --artifact PATH
  --idl PATH
  --inventory PATH
  --apply
`);
  process.exit(0);
}

const values = parseArguments(process.argv.slice(2));
const cluster = clusterProfile(values.get("--cluster") ?? "devnet");
const PROGRAM = new PublicKey(cluster.program);
const apply = values.has("--apply");
const rpcUrl = required(values, "--rpc-url");
const authorityPath = required(values, "--upgrade-authority");
const programKeyPath =
  values.get("--program-keypair") ??
  cluster.programKeypair ??
  required(values, "--program-keypair");
const artifactPath = values.get("--artifact") ?? cluster.artifact;
const idlPath = values.get("--idl") ?? cluster.idl;
const inventoryPath = values.get("--inventory") ?? cluster.inventory;
const key = values.get("--key") ?? cluster.name;
const maxLength = values.has("--max-len")
  ? unsigned(values, "--max-len")
  : null;
const requestedLookupTable = optionalPublicKey(values, "--lookup-table");
const paymentMint = publicKey(values, "--payment-mint");
const feeDestination = publicKey(values, "--fee-destination");
const voucherSigner = publicKey(values, "--voucher-signer");
const settlementAuthority = publicKey(values, "--settlement-authority");
const protocolFeeBps = integer(values, "--protocol-fee-bps", 0, 10_000);
const treasurySeed = unsigned(values, "--treasury-seed");
const rentVaultLamports = unsigned(
  values,
  "--rent-vault-lamports",
  2_000_000_000n,
);
const rentVaultAlertLamports = unsigned(
  values,
  "--rent-vault-alert-lamports",
  rentVaultLamports / 4n,
);
assertRentVaultLevels(rentVaultLamports, rentVaultAlertLamports);

for (const path of [authorityPath, programKeyPath, artifactPath, idlPath]) {
  if (!existsSync(path)) throw new Error(`${path} does not exist`);
}
const authority = readKeypair(authorityPath);
const admin = optionalPublicKey(values, "--admin") ?? authority.publicKey;
assertClusterInputs(cluster, {
  paymentMint,
  deployer: authority.publicKey,
  admin,
});
const programKey = readKeypair(programKeyPath);
if (!programKey.publicKey.equals(PROGRAM)) {
  throw new Error(`the program keypair must be ${PROGRAM.toBase58()}`);
}
const artifact = readFileSync(artifactPath);
const idlBytes = readFileSync(idlPath);
const idl = JSON.parse(idlBytes.toString("utf8")) as Idl;
if (idl.address !== PROGRAM.toBase58()) {
  throw new Error(
    `build the ${cluster.name} IDL with pnpm build:${cluster.name} first`,
  );
}
if (maxLength !== null && maxLength < BigInt(artifact.length)) {
  throw new Error("--max-len is smaller than the built program");
}

const connection = new Connection(rpcUrl, "finalized");
const provider = new AnchorProvider(connection, new Wallet(authority), {
  commitment: "finalized",
});
const program = new Program(idl, provider) as unknown as DynamicProgram;
const genesisHash = await connection.getGenesisHash();
assertCluster(cluster, genesisHash);
const genesisBytes = new PublicKey(genesisHash).toBytes();
const configId = createHash("sha256")
  .update("leaguefun-solana-config-v1")
  .update(genesisBytes)
  .update(PROGRAM.toBytes())
  .digest();
const [config] = PublicKey.findProgramAddressSync(
  [CONFIG_SEED, configId],
  PROGRAM,
);
const [expectedProgramData] = PublicKey.findProgramAddressSync(
  [PROGRAM.toBuffer()],
  LOADER,
);
const [rentVault] = PublicKey.findProgramAddressSync(
  [RENT_SEED, config.toBuffer()],
  PROGRAM,
);
const [referralVault] = PublicKey.findProgramAddressSync(
  [REFERRAL_SEED, config.toBuffer()],
  PROGRAM,
);
const treasuryVault = getAssociatedTokenAddressSync(paymentMint, config, true);
const feeAccount = await getAccount(connection, feeDestination, "finalized");
if (!feeAccount.mint.equals(paymentMint)) {
  throw new Error("fee destination uses another payment mint");
}
assertAssociatedFeeDestination(paymentMint, feeDestination, feeAccount.owner);
const mint = await getMint(connection, paymentMint, "finalized");
if (mint.decimals !== 6)
  throw new Error("the payment mint must have 6 decimals");

const actions: string[] = [];
let programDataSlot = 0;
let upgradeAuthority: PublicKey | null = null;
let programInfo = await connection.getAccountInfo(PROGRAM, "finalized");
if (programInfo === null) {
  actions.push("deploy program");
} else {
  const actualProgramData = parseUpgradeableProgram(programInfo.data);
  if (!actualProgramData.equals(expectedProgramData)) {
    throw new Error(
      "the program account points at an unexpected ProgramData account",
    );
  }
  const info = await connection.getAccountInfo(
    expectedProgramData,
    "finalized",
  );
  if (info === null)
    throw new Error("the deployed program has no ProgramData account");
  const state = parseUpgradeableProgramData(info.data);
  programDataSlot = Number(state.slot);
  upgradeAuthority = state.upgradeAuthority;
  try {
    verifyProgramBytes(state.programBytes, artifact, "the deployed program");
  } catch {
    actions.push("upgrade program");
  }
}

const configBefore = (await connection.getAccountInfo(config, "finalized"))
  ? ((await program.account.config.fetch(config)) as ConfigState)
  : null;
const roles = planRoleHandover({
  deployer: authority.publicKey,
  admin,
  upgradeAuthority,
  configAdmin: configBefore?.admin ?? null,
  configMaintainer: configBefore?.maintainer ?? null,
});
if (actions.includes("upgrade program") && !roles.deployerUpgrades) {
  // After the handover the admin approves upgrades, as approveUpgrade does on Base.
  throw new Error(
    "the program differs from this build; upgrade it through a buffer the admin approves (docs/releases/testnet-dual-chain.md)",
  );
}

if (actions.includes("deploy program") || actions.includes("upgrade program")) {
  if (apply) {
    const deployed = spawnSync(
      "solana",
      [
        "program",
        "deploy",
        "--url",
        rpcUrl,
        "--commitment",
        "finalized",
        "--keypair",
        authorityPath,
        "--upgrade-authority",
        authorityPath,
        "--program-id",
        programKeyPath,
        // The loader sizes program data only on the first deploy.
        ...(maxLength !== null && programInfo === null
          ? ["--max-len", maxLength.toString()]
          : []),
        artifactPath,
      ],
      { stdio: "inherit", timeout: 300_000 },
    );
    if (deployed.status !== 0) throw new Error("the program deployment failed");
    programInfo = await untilPresent(() =>
      connection.getAccountInfo(PROGRAM, "finalized"),
    );
    if (programInfo === null)
      throw new Error("the program deployment did not land");
    const info = await untilPresent(() =>
      connection.getAccountInfo(expectedProgramData, "finalized"),
    );
    if (info === null)
      throw new Error("the deployed program has no ProgramData account");
    const state = parseUpgradeableProgramData(info.data);
    verifyProgramBytes(state.programBytes, artifact, "the deployed program");
    programDataSlot = Number(state.slot);
  }
}

let configInfo = await connection.getAccountInfo(config, "finalized");
if (configInfo === null) {
  actions.push("initialize Config and treasury accounts");
  if (apply) {
    await program.methods
      .initializeConfig({
        configId: Array.from(configId),
        networkGenesisHash: Array.from(genesisBytes),
        maintainer: authority.publicKey,
        settlementAuthority,
        voucherSigner: Array.from(voucherSigner.toBytes()),
        feeRecipient: feeAccount.owner,
        protocolFeeBps,
      })
      .accounts({
        config,
        treasuryVault,
        referralVault,
        paymentMint,
        program: PROGRAM,
        programData: expectedProgramData,
        authority: authority.publicKey,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([authority])
      .rpc({ commitment: "finalized" });
    configInfo = await untilPresent(() =>
      connection.getAccountInfo(config, "finalized"),
    );
    if (configInfo === null)
      throw new Error("Config initialization did not land");
  }
} else if (configBefore !== null) {
  assertConfig(configBefore);
}

if (treasurySeed > 0n) {
  const treasury = await maybeTokenBalance(treasuryVault);
  if (treasury < treasurySeed) {
    actions.push(`fund treasury by ${treasurySeed - treasury}`);
    if (apply) {
      const source = await getOrCreateAssociatedTokenAccount(
        connection,
        authority,
        paymentMint,
        authority.publicKey,
        false,
        "finalized",
        { commitment: "finalized" },
      );
      await program.methods
        .fundTreasury(new BN((treasurySeed - treasury).toString()))
        .accounts({
          config,
          paymentMint,
          source: source.address,
          treasuryVault,
          funder: authority.publicKey,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([authority])
        .rpc({ commitment: "finalized" });
    }
  }
}

const rentBalance = BigInt(await connection.getBalance(rentVault, "finalized"));
if (rentBalance < rentVaultLamports) {
  actions.push(`fund rent vault by ${rentVaultLamports - rentBalance}`);
  if (apply) {
    await program.methods
      .fundRentVault(new BN((rentVaultLamports - rentBalance).toString()))
      .accounts({
        config,
        rentVault,
        authority: authority.publicKey,
        systemProgram: SystemProgram.programId,
      })
      .signers([authority])
      .rpc({ commitment: "finalized" });
  }
}

const sharedAddresses = [
  config,
  paymentMint,
  feeDestination,
  treasuryVault,
  referralVault,
  rentVault,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SystemProgram.programId,
  PROGRAM,
  new PublicKey("Ed25519SigVerify111111111111111111111111111"),
];
let lookupTable = await findLookupTable(
  sharedAddresses,
  inventoryPath,
  requestedLookupTable,
);
if (lookupTable === null) {
  actions.push("create address lookup table");
  if (apply) {
    lookupTable = await createLookupTable(sharedAddresses);
    writeInventory(inventoryPath, {
      genesisHash,
      program: PROGRAM.toBase58(),
      config: config.toBase58(),
      startSlot: 0,
      lookupTable: lookupTable.toBase58(),
    });
  }
}

if (roles.handConfigAdmin) {
  actions.push(`hand the Config admin to ${admin.toBase58()}`);
}
if (roles.handUpgradeAuthority) {
  actions.push(`hand the upgrade authority to ${admin.toBase58()}`);
}

if (!apply) {
  process.stdout.write(
    `${JSON.stringify({ mode: "preview", program: PROGRAM.toBase58(), config: config.toBase58(), admin: admin.toBase58(), maintainer: authority.publicKey.toBase58(), actions }, null, 2)}\n`,
  );
  process.exit(0);
}
if (lookupTable === null) throw new Error("the lookup table was not created");
await handOverRoles();
const state = (await program.account.config.fetch(config)) as ConfigState;
assertConfig(state);
if (
  !state.admin.equals(admin) ||
  !state.maintainer.equals(authority.publicKey)
) {
  throw new Error("the Config roles did not reach admin and maintainer");
}
const startSlot = await deploymentStartSlot(programDataSlot, inventoryPath);
const deployment = {
  key,
  genesis_hash: genesisHash,
  program: PROGRAM.toBase58(),
  config: config.toBase58(),
  payment_mint: paymentMint.toBase58(),
  token_program: TOKEN_PROGRAM_ID.toBase58(),
  treasury_vault: treasuryVault.toBase58(),
  fee_destination: feeDestination.toBase58(),
  voucher_signer: voucherSigner.toBase58(),
  protocol_fee_bps: protocolFeeBps,
  start_slot: startSlot,
  lookup_tables: [lookupTable.toBase58()],
  rent_vault_alert_lamports: Number(rentVaultAlertLamports),
};
writeInventory(inventoryPath, {
  genesisHash,
  program: PROGRAM.toBase58(),
  config: config.toBase58(),
  startSlot,
  lookupTable: lookupTable.toBase58(),
});
process.stdout.write(`${settlementYaml(deployment)}\n`);
process.stdout.write(`${cluster.variable}=${JSON.stringify(deployment)}\n`);

function required(args: Map<string, string>, name: string): string {
  const value = args.get(name)?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function publicKey(args: Map<string, string>, name: string): PublicKey {
  return new PublicKey(required(args, name));
}

function optionalPublicKey(
  args: Map<string, string>,
  name: string,
): PublicKey | undefined {
  const value = args.get(name)?.trim();
  return value ? new PublicKey(value) : undefined;
}

function unsigned(
  args: Map<string, string>,
  name: string,
  fallback?: bigint,
): bigint {
  const raw = args.get(name);
  if (raw === undefined && fallback !== undefined) return fallback;
  if (raw === undefined || !/^[0-9]+$/.test(raw)) {
    throw new Error(`${name} must be an unsigned integer`);
  }
  return BigInt(raw);
}

function integer(
  args: Map<string, string>,
  name: string,
  minimum: number,
  maximum: number,
): number {
  const value = Number(unsigned(args, name));
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function readKeypair(path: string): Keypair {
  return Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]),
  );
}

/**
 * The handover runs after every other step, and the upgrade authority moves
 * last: from then on this script cannot upgrade the program.
 */
async function handOverRoles(): Promise<void> {
  const programData = await connection.getAccountInfo(
    expectedProgramData,
    "finalized",
  );
  if (programData === null) {
    throw new Error("the deployed program has no ProgramData account");
  }
  const current = (await program.account.config.fetch(config)) as ConfigState;
  const plan = planRoleHandover({
    deployer: authority.publicKey,
    admin,
    upgradeAuthority: parseUpgradeableProgramData(programData.data)
      .upgradeAuthority,
    configAdmin: current.admin,
    configMaintainer: current.maintainer,
  });
  if (plan.handConfigAdmin) {
    await program.methods
      .setRoles({
        admin,
        maintainer: authority.publicKey,
        settlementAuthority,
        voucherSigner: Array.from(voucherSigner.toBytes()),
      })
      .accounts({ config, authority: authority.publicKey })
      .signers([authority])
      .rpc({ commitment: "finalized" });
  }
  if (plan.handUpgradeAuthority) {
    // The admin may be a Squads vault, which cannot co-sign this command.
    const handed = spawnSync(
      "solana",
      [
        "program",
        "set-upgrade-authority",
        PROGRAM.toBase58(),
        "--new-upgrade-authority",
        admin.toBase58(),
        "--skip-new-upgrade-authority-signer-check",
        "--upgrade-authority",
        authorityPath,
        "--keypair",
        authorityPath,
        "--url",
        rpcUrl,
        "--commitment",
        "finalized",
      ],
      { stdio: "inherit", timeout: 120_000 },
    );
    if (handed.status !== 0) {
      throw new Error("handing over the upgrade authority failed");
    }
    const after = await connection.getAccountInfo(
      expectedProgramData,
      "finalized",
    );
    if (
      after === null ||
      !parseUpgradeableProgramData(after.data).upgradeAuthority.equals(admin)
    ) {
      throw new Error("the upgrade authority did not move to the admin");
    }
  }
}

/** Admin and maintainer are checked by planRoleHandover. */
function assertConfig(state: ConfigState): void {
  const voucher = new PublicKey(Uint8Array.from(state.voucherSigner));
  const expected: [string, PublicKey, PublicKey][] = [
    ["settlement authority", state.settlementAuthority, settlementAuthority],
    ["voucher signer", voucher, voucherSigner],
    ["payment mint", state.paymentMint, paymentMint],
    ["fee recipient", state.feeRecipient, feeAccount.owner],
  ];
  for (const [name, actual, want] of expected) {
    if (!actual.equals(want)) throw new Error(`Config ${name} does not match`);
  }
  if (state.protocolFeeBps !== protocolFeeBps) {
    throw new Error("Config protocol fee does not match");
  }
}

async function maybeTokenBalance(address: PublicKey): Promise<bigint> {
  if ((await connection.getAccountInfo(address, "finalized")) === null)
    return 0n;
  return (await getAccount(connection, address, "finalized")).amount;
}

async function findLookupTable(
  addresses: PublicKey[],
  path: string,
  requested: PublicKey | undefined,
): Promise<PublicKey | null> {
  if (requested !== undefined) {
    if (!(await lookupTableHolds(requested, addresses))) {
      throw new Error(
        "the requested lookup table is missing required addresses",
      );
    }
    return requested;
  }
  let previous: Inventory;
  try {
    previous = JSON.parse(readFileSync(path, "utf8")) as Inventory;
  } catch {
    return null;
  }
  if (
    previous.genesisHash !== genesisHash ||
    previous.program !== PROGRAM.toBase58() ||
    previous.config !== config.toBase58()
  ) {
    return null;
  }
  const address = new PublicKey(previous.lookupTable);
  return (await lookupTableHolds(address, addresses)) ? address : null;
}

async function lookupTableHolds(
  address: PublicKey,
  addresses: PublicKey[],
): Promise<boolean> {
  const table = (
    await connection.getAddressLookupTable(address, { commitment: "finalized" })
  ).value;
  if (table === null || !table.state.authority?.equals(authority.publicKey)) {
    return false;
  }
  const held = new Set(table.state.addresses.map((entry) => entry.toBase58()));
  return addresses.every((entry) => held.has(entry.toBase58()));
}

async function createLookupTable(addresses: PublicKey[]): Promise<PublicKey> {
  const recentSlot = Math.max(0, (await connection.getSlot("finalized")) - 1);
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
  const latest = await connection.getLatestBlockhash("finalized");
  const transaction = new VersionedTransaction(
    new TransactionMessage({
      payerKey: authority.publicKey,
      recentBlockhash: latest.blockhash,
      instructions: [create, extend],
    }).compileToLegacyMessage(),
  );
  transaction.sign([authority]);
  const signature = await connection.sendTransaction(transaction);
  const result = await connection.confirmTransaction(
    { ...latest, signature },
    "finalized",
  );
  if (result.value.err !== null)
    throw new Error(`lookup table ${signature} failed`);
  return address;
}

async function deploymentStartSlot(
  fallback: number,
  path: string,
): Promise<number> {
  try {
    const previous = JSON.parse(readFileSync(path, "utf8")) as Inventory;
    if (
      previous.genesisHash === genesisHash &&
      previous.program === PROGRAM.toBase58() &&
      previous.config === config.toBase58()
    ) {
      if (previous.startSlot > 0) return previous.startSlot;
    }
  } catch {
    // The first successful apply has no inventory yet.
  }
  let earliest = fallback;
  let before: string | undefined;
  for (;;) {
    const page = await connection.getSignaturesForAddress(
      config,
      { before, limit: 1_000 },
      "finalized",
    );
    for (const signature of page)
      earliest = Math.min(earliest || signature.slot, signature.slot);
    if (page.length < 1_000) break;
    before = page.at(-1)?.signature;
  }
  if (earliest <= 0)
    throw new Error("could not determine the deployment start slot");
  return earliest;
}

function writeInventory(path: string, inventory: Inventory): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(inventory, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, path);
}

function settlementYaml(deployment: Record<string, unknown>): string {
  const quote = (value: unknown) => JSON.stringify(value);
  return [
    "settlement:",
    "  solana:",
    `    - key: ${quote(deployment.key)}`,
    `      genesis_hash: ${quote(deployment.genesis_hash)}`,
    `      program: ${quote(deployment.program)}`,
    `      config: ${quote(deployment.config)}`,
    `      payment_mint: ${quote(deployment.payment_mint)}`,
    `      token_program: ${quote(deployment.token_program)}`,
    `      treasury_vault: ${quote(deployment.treasury_vault)}`,
    `      fee_destination: ${quote(deployment.fee_destination)}`,
    `      voucher_signer: ${quote(deployment.voucher_signer)}`,
    `      protocol_fee_bps: ${deployment.protocol_fee_bps}`,
    `      start_slot: ${deployment.start_slot}`,
    "      lookup_tables:",
    ...((deployment.lookup_tables as string[]) ?? []).map(
      (table) => `        - ${quote(table)}`,
    ),
    `      rent_vault_alert_lamports: ${deployment.rent_vault_alert_lamports}`,
  ].join("\n");
}
