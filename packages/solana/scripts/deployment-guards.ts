import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "../lib/token-client.ts";

const PROGRAM_VARIANT = 2;
const PROGRAM_DATA_VARIANT = 3;
const PROGRAM_DATA_METADATA_LENGTH_WITH_AUTHORITY = 45;
const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

export type ProgramDataState = {
  slot: bigint;
  upgradeAuthority: PublicKey;
  programBytes: Uint8Array;
};

export type ValidatorPorts = {
  rpc: number;
  websocket: number;
  dynamicMin: number;
  dynamicMax: number;
};

/**
 * The program accepts fees only through the recipient's associated account.
 * The owner may be off curve: the mainnet fee recipient is a Squads vault.
 */
export function assertAssociatedFeeDestination(
  mint: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
): void {
  const expected = getAssociatedTokenAddressSync(mint, owner, true);
  if (!destination.equals(expected)) {
    throw new Error(
      "fee destination must be the recipient's associated token account",
    );
  }
}

/**
 * Rereads until the value exists. A mainnet RPC answered null for an account
 * whose creating transaction it had just reported finalized (2026-11-05).
 */
export async function untilPresent<T>(
  read: () => Promise<T | null>,
  attempts = 20,
  delayMs = 1_500,
): Promise<T | null> {
  for (let attempt = 1; ; attempt += 1) {
    const value = await read();
    if (value !== null || attempt >= attempts) return value;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/** Each option takes one value, except `--apply`. pnpm forwards a bare `--`. */
export function parseArguments(args: string[]): Map<string, string> {
  const parsed = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    if (name === "--") continue;
    if (name === "--apply") {
      parsed.set(name, "true");
      continue;
    }
    if (!name.startsWith("--") || index + 1 >= args.length) {
      throw new Error(`invalid argument ${name}`);
    }
    parsed.set(name, args[index + 1]);
    index += 1;
  }
  return parsed;
}

/** The alert must leave time to refill the vault before it reaches zero. */
export function assertRentVaultLevels(
  fundingTarget: bigint,
  alertThreshold: bigint,
): void {
  if (alertThreshold >= fundingTarget) {
    throw new Error("rent vault alert must stay below the funding target");
  }
}

export type ClusterProfile = {
  name: "devnet" | "mainnet";
  /** The full genesis hash, as getGenesisHash() returns it. */
  genesisHash: string;
  /** The program ID that the cluster's cargo feature declares. */
  program: string;
  /** Null: the operator passes --program-keypair, and Git holds no copy. */
  programKeypair: string | null;
  artifact: string;
  idl: string;
  inventory: string;
  /** Null accepts any 6-decimal mint, such as a devnet test mint. */
  paymentMint: string | null;
  /** Production keeps a Squads admin apart from the deployer (DECISIONS 2026-09-23 #7). */
  requiresSeparateAdmin: boolean;
  /** The repository variable that takes the printed deployment JSON. */
  variable: string;
};

export const CLUSTERS: Record<ClusterProfile["name"], ClusterProfile> = {
  devnet: {
    name: "devnet",
    genesisHash: DEVNET_GENESIS_HASH,
    program: "14aKXLZPBrERsSfodNeXaotiYgTsjh8zC2PFDVkJ5FCV",
    programKeypair: "deployments/devnet-program-keypair.json",
    artifact: "target/devnet/deploy/leaguefun_solana.so",
    idl: "target/devnet/idl/leaguefun_solana.json",
    inventory: "deployments/devnet-cluster.json",
    paymentMint: null,
    requiresSeparateAdmin: false,
    variable: "TEST_SOLANA_DEPLOYMENT_JSON",
  },
  mainnet: {
    name: "mainnet",
    genesisHash: MAINNET_GENESIS_HASH,
    program: "LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd",
    programKeypair: null,
    artifact: "target/mainnet/deploy/leaguefun_solana.so",
    idl: "target/mainnet/idl/leaguefun_solana.json",
    inventory: "deployments/mainnet-cluster.json",
    paymentMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    requiresSeparateAdmin: true,
    variable: "PROD_SOLANA_DEPLOYMENT_JSON",
  },
};

export function clusterProfile(name: string): ClusterProfile {
  if (name !== "devnet" && name !== "mainnet") {
    throw new Error("--cluster must be devnet or mainnet");
  }
  return CLUSTERS[name];
}

/** A cluster's artifacts deploy only to that cluster. */
export function assertCluster(
  profile: ClusterProfile,
  genesisHash: string,
): void {
  if (genesisHash !== profile.genesisHash) {
    throw new Error(
      `the ${profile.name} build can deploy only to Solana ${profile.name}`,
    );
  }
}

/** The inputs a cluster fixes, checked before the script reads the chain. */
export function assertClusterInputs(
  profile: ClusterProfile,
  inputs: { paymentMint: PublicKey; deployer: PublicKey; admin: PublicKey },
): void {
  if (
    profile.paymentMint !== null &&
    inputs.paymentMint.toBase58() !== profile.paymentMint
  ) {
    throw new Error(
      `the ${profile.name} payment mint must be ${profile.paymentMint}`,
    );
  }
  if (profile.requiresSeparateAdmin && inputs.admin.equals(inputs.deployer)) {
    throw new Error(
      `${profile.name} needs --admin, a Squads vault apart from the deployer`,
    );
  }
}

export type RoleHolders = {
  /** The deploying key: it stays the Config maintainer. */
  deployer: PublicKey;
  /** The key that ends up as Config admin and program upgrade authority. */
  admin: PublicKey;
  /** Null before the program is deployed. */
  upgradeAuthority: PublicKey | null;
  /** Null before the Config is initialized. */
  configAdmin: PublicKey | null;
  configMaintainer: PublicKey | null;
};

export type RoleHandover = {
  handConfigAdmin: boolean;
  handUpgradeAuthority: boolean;
  /** Only the deployer upgrades from this script; the admin approves a buffer. */
  deployerUpgrades: boolean;
};

/**
 * The roles mirror the Base Gateway (DECISIONS 2026-10-02): the deployer is
 * the maintainer, and the admin holds the Config admin and the upgrade
 * authority. A role held by any other key stops the script.
 */
export function planRoleHandover(holders: RoleHolders): RoleHandover {
  const { deployer, admin, upgradeAuthority, configAdmin, configMaintainer } =
    holders;
  const known = (key: PublicKey) => key.equals(deployer) || key.equals(admin);
  if (upgradeAuthority !== null && !known(upgradeAuthority)) {
    throw new Error(
      "the program upgrade authority is neither deployer nor admin",
    );
  }
  if (configAdmin !== null && !known(configAdmin)) {
    throw new Error("the Config admin is neither deployer nor admin");
  }
  if (configMaintainer !== null && !configMaintainer.equals(deployer)) {
    throw new Error("the Config maintainer is not the deployer");
  }
  const handing = !admin.equals(deployer);
  return {
    handConfigAdmin:
      handing && (configAdmin === null || configAdmin.equals(deployer)),
    handUpgradeAuthority:
      handing &&
      (upgradeAuthority === null || upgradeAuthority.equals(deployer)),
    deployerUpgrades:
      upgradeAuthority === null || upgradeAuthority.equals(deployer),
  };
}

export function validateValidatorPortIsolation(
  persistent: ValidatorPorts,
  test: ValidatorPorts,
): void {
  const occupied = (ports: ValidatorPorts): Set<number> => {
    if (ports.websocket !== ports.rpc + 1) {
      throw new Error("validator websocket port must immediately follow RPC");
    }
    if (ports.dynamicMax - ports.dynamicMin + 1 < 27) {
      throw new Error("Agave 4.1.2 requires at least 27 dynamic ports");
    }
    if (ports.dynamicMin <= ports.websocket) {
      throw new Error("validator dynamic ports must follow RPC and websocket");
    }
    return new Set([
      ports.rpc,
      ports.websocket,
      ...Array.from(
        { length: ports.dynamicMax - ports.dynamicMin + 1 },
        (_, index) => ports.dynamicMin + index,
      ),
    ]);
  };

  const persistentPorts = occupied(persistent);
  for (const port of occupied(test)) {
    if (persistentPorts.has(port)) {
      throw new Error("persistent and test validator ports must be disjoint");
    }
  }
}

export function parseLocalRpcUrl(value: string): URL {
  const url = new URL(value);
  const localHost =
    ["127.0.0.1", "localhost"].includes(url.hostname) && url.port !== "";
  const composeHost = url.hostname === "solana" && url.port === "8899";
  if (
    url.protocol !== "http:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    (!localHost && !composeHost)
  ) {
    throw new Error("LF_SOLANA_RPC_URL must name the local validator");
  }
  return url;
}

export function parseUpgradeableProgram(data: Uint8Array): PublicKey {
  if (data.length !== 36 || readU32(data, 0) !== PROGRAM_VARIANT) {
    throw new Error(
      "program account does not contain an upgradeable-loader Program state",
    );
  }
  return new PublicKey(data.slice(4, 36));
}

export function parseUpgradeableProgramData(
  data: Uint8Array,
): ProgramDataState {
  if (
    data.length < PROGRAM_DATA_METADATA_LENGTH_WITH_AUTHORITY ||
    readU32(data, 0) !== PROGRAM_DATA_VARIANT
  ) {
    throw new Error(
      "program data account has an invalid upgradeable-loader state",
    );
  }
  if (data[12] !== 1) {
    throw new Error(
      "program data must retain the expected local upgrade authority",
    );
  }
  return {
    slot: readU64(data, 4),
    upgradeAuthority: new PublicKey(data.slice(13, 45)),
    programBytes: data.slice(PROGRAM_DATA_METADATA_LENGTH_WITH_AUTHORITY),
  };
}

export function verifyProgramBytes(
  deployed: Uint8Array,
  artifact: Uint8Array,
  source: string,
): void {
  if (deployed.length < artifact.length) {
    throw new Error(`${source} is shorter than the built program artifact`);
  }
  for (let index = 0; index < artifact.length; index += 1) {
    if (deployed[index] !== artifact[index]) {
      throw new Error(`${source} differs from the built program artifact`);
    }
  }
  for (let index = artifact.length; index < deployed.length; index += 1) {
    if (deployed[index] !== 0) {
      throw new Error(
        `${source} has a nonzero tail after the built program artifact`,
      );
    }
  }
}

function readU32(data: Uint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(
    offset,
    true,
  );
}

function readU64(data: Uint8Array, offset: number): bigint {
  return new DataView(
    data.buffer,
    data.byteOffset,
    data.byteLength,
  ).getBigUint64(offset, true);
}
