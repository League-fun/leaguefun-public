import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "vitest";
import { getAssociatedTokenAddressSync } from "../lib/token-client.ts";
import {
  assertAssociatedFeeDestination,
  assertCluster,
  assertClusterInputs,
  assertRentVaultLevels,
  CLUSTERS,
  clusterProfile,
  parseArguments,
  parseLocalRpcUrl,
  parseUpgradeableProgram,
  parseUpgradeableProgramData,
  planRoleHandover,
  untilPresent,
  validateValidatorPortIsolation,
  verifyProgramBytes,
} from "../scripts/deployment-guards.ts";

describe("local deployment guards", () => {
  test("requires the fee recipient's associated token account", () => {
    const mint = Keypair.generate().publicKey;
    const owner = Keypair.generate().publicKey;
    const associated = getAssociatedTokenAddressSync(mint, owner);
    expect(() =>
      assertAssociatedFeeDestination(mint, associated, owner),
    ).not.toThrow();
    expect(() =>
      assertAssociatedFeeDestination(mint, Keypair.generate().publicKey, owner),
    ).toThrow(/associated token account/i);
  });

  test("accepts an off-curve fee recipient, as a Squads vault is", () => {
    const mint = Keypair.generate().publicKey;
    const [vault] = PublicKey.findProgramAddressSync(
      [Buffer.from("vault")],
      Keypair.generate().publicKey,
    );
    expect(PublicKey.isOnCurve(vault.toBytes())).toBe(false);
    const associated = getAssociatedTokenAddressSync(mint, vault, true);
    expect(() =>
      assertAssociatedFeeDestination(mint, associated, vault),
    ).not.toThrow();
    expect(() =>
      assertAssociatedFeeDestination(mint, Keypair.generate().publicKey, vault),
    ).toThrow(/associated token account/i);
  });

  test("parses options with and without the separator pnpm forwards", () => {
    const options = ["--cluster", "mainnet", "--apply", "--max-len", "8"];
    for (const args of [options, ["--", ...options]]) {
      const parsed = parseArguments(args);
      expect(parsed.get("--cluster")).toBe("mainnet");
      expect(parsed.get("--apply")).toBe("true");
      expect(parsed.get("--max-len")).toBe("8");
    }
    expect(() => parseArguments(["mainnet"])).toThrow(/invalid argument/);
    expect(() => parseArguments(["--cluster"])).toThrow(/invalid argument/);
  });

  test("rereads an account that a lagging RPC reports as missing", async () => {
    let reads = 0;
    const lagging = async () => (++reads < 3 ? null : "landed");
    expect(await untilPresent(lagging, 5, 0)).toBe("landed");
    expect(reads).toBe(3);
    let missing = 0;
    const absent = async () => {
      missing += 1;
      return null;
    };
    expect(await untilPresent(absent, 4, 0)).toBeNull();
    expect(missing).toBe(4);
  });

  test("keeps the rent alert below the funding target", () => {
    expect(() =>
      assertRentVaultLevels(2_000_000_000n, 500_000_000n),
    ).not.toThrow();
    expect(() => assertRentVaultLevels(2_000_000_000n, 2_000_000_000n)).toThrow(
      /below the funding target/i,
    );
  });

  test("accepts only the full genesis hash of each cluster", () => {
    const devnetGenesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
    const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    const { devnet, mainnet } = CLUSTERS;
    expect(() => assertCluster(devnet, devnetGenesis)).not.toThrow();
    expect(() => assertCluster(mainnet, mainnetGenesis)).not.toThrow();
    expect(() => assertCluster(devnet, mainnetGenesis)).toThrow(/devnet/i);
    expect(() => assertCluster(mainnet, devnetGenesis)).toThrow(/mainnet/i);
    // getGenesisHash() returns the full hash; the 32-character chain key is not one.
    expect(() => assertCluster(devnet, devnetGenesis.slice(0, 32))).toThrow(
      /devnet/i,
    );
    expect(() => assertCluster(mainnet, mainnetGenesis.slice(0, 32))).toThrow(
      /mainnet/i,
    );
    expect(() => clusterProfile("testnet")).toThrow(/devnet or mainnet/);
  });

  test("mainnet takes only native USDC and a separate admin", () => {
    const usdc = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const deployer = Keypair.generate().publicKey;
    const squads = Keypair.generate().publicKey;
    const { devnet, mainnet } = CLUSTERS;
    expect(() =>
      assertClusterInputs(mainnet, {
        paymentMint: usdc,
        deployer,
        admin: squads,
      }),
    ).not.toThrow();
    expect(() =>
      assertClusterInputs(mainnet, {
        paymentMint: Keypair.generate().publicKey,
        deployer,
        admin: squads,
      }),
    ).toThrow(/payment mint/);
    expect(() =>
      assertClusterInputs(mainnet, {
        paymentMint: usdc,
        deployer,
        admin: deployer,
      }),
    ).toThrow(/--admin/);
    expect(() =>
      assertClusterInputs(devnet, {
        paymentMint: Keypair.generate().publicKey,
        deployer,
        admin: deployer,
      }),
    ).not.toThrow();
    // Git never holds the mainnet program keypair.
    expect(mainnet.programKeypair).toBeNull();
  });

  test("each cluster's program ID agrees in lib.rs, Anchor.toml and the profile", () => {
    const lib = readFileSync(
      new URL("../programs/leaguefun-solana/src/lib.rs", import.meta.url),
      "utf8",
    );
    const anchor = readFileSync(
      new URL("../Anchor.toml", import.meta.url),
      "utf8",
    );
    const cargo = readFileSync(
      new URL("../programs/leaguefun-solana/Cargo.toml", import.meta.url),
      "utf8",
    );
    const gates = {
      devnet: '#[cfg(all(feature = "devnet", not(feature = "mainnet")))]',
      mainnet: '#[cfg(feature = "mainnet")]',
    };
    expect(lib.match(/declare_id!/g)).toHaveLength(3);
    for (const profile of Object.values(CLUSTERS)) {
      const listed = new RegExp(
        `\\[programs\\.${profile.name}\\]\\nleaguefun_solana = "(\\w+)"`,
      ).exec(anchor);
      expect(lib, `${profile.name} declare_id!`).toContain(
        `${gates[profile.name]}\ndeclare_id!("${profile.program}");`,
      );
      expect(listed?.[1], `${profile.name} Anchor.toml`).toBe(profile.program);
      expect(cargo).toMatch(new RegExp(`^${profile.name} = \\[\\]$`, "m"));
      expect(PublicKey.isOnCurve(new PublicKey(profile.program))).toBe(true);
    }
    const local = /\[programs\.localnet\]\nleaguefun_solana = "(\w+)"/.exec(
      anchor,
    )?.[1];
    expect(lib).toContain(
      `#[cfg(not(any(feature = "devnet", feature = "mainnet")))]\ndeclare_id!("${local}");`,
    );
  });

  describe("role handover", () => {
    const deployer = Keypair.generate().publicKey;
    const admin = Keypair.generate().publicKey;
    const stranger = Keypair.generate().publicKey;

    test("a fresh deploy hands the admin roles over after setup", () => {
      expect(
        planRoleHandover({
          deployer,
          admin,
          upgradeAuthority: null,
          configAdmin: null,
          configMaintainer: null,
        }),
      ).toEqual({
        handConfigAdmin: true,
        handUpgradeAuthority: true,
        deployerUpgrades: true,
      });
    });

    test("a finished handover asks for nothing and leaves upgrades to the admin", () => {
      expect(
        planRoleHandover({
          deployer,
          admin,
          upgradeAuthority: admin,
          configAdmin: admin,
          configMaintainer: deployer,
        }),
      ).toEqual({
        handConfigAdmin: false,
        handUpgradeAuthority: false,
        deployerUpgrades: false,
      });
    });

    test("a half-finished handover resumes where it stopped", () => {
      expect(
        planRoleHandover({
          deployer,
          admin,
          upgradeAuthority: deployer,
          configAdmin: admin,
          configMaintainer: deployer,
        }),
      ).toEqual({
        handConfigAdmin: false,
        handUpgradeAuthority: true,
        deployerUpgrades: true,
      });
    });

    test("no --admin keeps every role on the deployer", () => {
      expect(
        planRoleHandover({
          deployer,
          admin: deployer,
          upgradeAuthority: deployer,
          configAdmin: deployer,
          configMaintainer: deployer,
        }),
      ).toEqual({
        handConfigAdmin: false,
        handUpgradeAuthority: false,
        deployerUpgrades: true,
      });
    });

    test("a role held by any other key stops the script", () => {
      const holders = {
        deployer,
        admin,
        upgradeAuthority: deployer,
        configAdmin: deployer,
        configMaintainer: deployer,
      };
      expect(() =>
        planRoleHandover({ ...holders, upgradeAuthority: stranger }),
      ).toThrow(/upgrade authority/);
      expect(() =>
        planRoleHandover({ ...holders, configAdmin: stranger }),
      ).toThrow(/Config admin/);
      expect(() =>
        planRoleHandover({ ...holders, configMaintainer: admin }),
      ).toThrow(/maintainer/);
    });
  });

  test("accepts only explicit local RPC endpoints", () => {
    expect(parseLocalRpcUrl("http://127.0.0.1:8899").hostname).toBe(
      "127.0.0.1",
    );
    expect(parseLocalRpcUrl("http://solana:8899").hostname).toBe("solana");
    for (const rejected of [
      "https://127.0.0.1:8899",
      "http://rpc.example:8899",
      "http://localhost:8899/path",
      "http://user@localhost:8899",
      "http://solana:9999",
    ]) {
      expect(() => parseLocalRpcUrl(rejected)).toThrow(/local validator/i);
    }
  });

  test("parses linked upgradeable-loader state and rejects authority removal", () => {
    const programData = Keypair.generate().publicKey;
    const programBytes = Buffer.alloc(36);
    programBytes.writeUInt32LE(2, 0);
    programData.toBuffer().copy(programBytes, 4);
    expect(parseUpgradeableProgram(programBytes).equals(programData)).toBe(
      true,
    );

    const validProgramData = Buffer.alloc(48);
    validProgramData.writeUInt32LE(3, 0);
    validProgramData.writeBigUInt64LE(7n, 4);
    validProgramData[12] = 1;
    programData.toBuffer().copy(validProgramData, 13);
    validProgramData.set([1, 2, 3], 45);
    const parsed = parseUpgradeableProgramData(validProgramData);
    expect(parsed.slot).toBe(7n);
    expect(parsed.upgradeAuthority.equals(programData)).toBe(true);
    expect([...parsed.programBytes]).toEqual([1, 2, 3]);

    const removedAuthority = Buffer.alloc(45);
    removedAuthority.writeUInt32LE(3, 0);
    removedAuthority.writeBigUInt64LE(7n, 4);
    removedAuthority[12] = 0;
    expect(() => parseUpgradeableProgramData(removedAuthority)).toThrow(
      /upgrade authority/i,
    );
  });

  test("requires exact deployed bytes and zero-only allocation padding", () => {
    const artifact = Uint8Array.from([1, 2, 3]);
    expect(() =>
      verifyProgramBytes(Uint8Array.from([1, 2, 3, 0]), artifact, "test"),
    ).not.toThrow();
    expect(() =>
      verifyProgramBytes(Uint8Array.from([1, 2, 4]), artifact, "test"),
    ).toThrow(/differs/i);
    expect(() =>
      verifyProgramBytes(Uint8Array.from([1, 2, 3, 1]), artifact, "test"),
    ).toThrow(/nonzero tail/i);
  });

  test("keeps pinned validator port ranges large enough and isolated", () => {
    const anchor = readFileSync(
      new URL("../Anchor.toml", import.meta.url),
      "utf8",
    );
    const validator = readFileSync(
      new URL("../scripts/local-validator.sh", import.meta.url),
      "utf8",
    );
    expect(validator).toContain("--bind-address 127.0.0.1");
    expect(validator).not.toContain("--rpc-bind-address");
    // The event reader replays finalized history; the default limit purges it.
    expect(
      Number(validator.match(/--limit-ledger-size (\d+)/)?.[1]),
    ).toBeGreaterThanOrEqual(50_000_000);
    const testRpc = Number(anchor.match(/rpc_port = (\d+)/)?.[1]);
    const testRange = anchor.match(/dynamic_port_range = "(\d+)-(\d+)"/);
    const stackRpc = Number(validator.match(/--rpc-port (\d+)/)?.[1]);
    const stackRange = validator.match(/--dynamic-port-range (\d+)-(\d+)/);
    expect(testRange).not.toBeNull();
    expect(stackRange).not.toBeNull();

    expect(() =>
      validateValidatorPortIsolation(
        {
          rpc: stackRpc,
          websocket: stackRpc + 1,
          dynamicMin: Number(stackRange?.[1]),
          dynamicMax: Number(stackRange?.[2]),
        },
        {
          rpc: testRpc,
          websocket: testRpc + 1,
          dynamicMin: Number(testRange?.[1]),
          dynamicMax: Number(testRange?.[2]),
        },
      ),
    ).not.toThrow();

    expect(() =>
      validateValidatorPortIsolation(
        { rpc: 8899, websocket: 8900, dynamicMin: 8901, dynamicMax: 8920 },
        { rpc: 18999, websocket: 19000, dynamicMin: 19001, dynamicMax: 19027 },
      ),
    ).toThrow(/27 dynamic ports/i);
  });

  test("keeps cluster artifacts outside the local validator paths", () => {
    const build = readFileSync(
      new URL("../scripts/build-cluster.sh", import.meta.url),
      "utf8",
    );
    for (const profile of Object.values(CLUSTERS)) {
      expect(profile.artifact).toBe(
        `target/${profile.name}/deploy/leaguefun_solana.so`,
      );
      expect(profile.idl).toBe(
        `target/${profile.name}/idl/leaguefun_solana.json`,
      );
    }
    expect(build).toContain('out="target/$cluster"');
    expect(build).toContain("trap restore_local EXIT");
  });

  test("creates the lock file before it opens the descriptor it locks", () => {
    // The behavioral test below cannot fail on ext4 or WSL2, where flock is
    // always enforced, so the order is pinned here.
    const script = readFileSync(
      new URL("../scripts/deploy-local.sh", import.meta.url),
      "utf8",
    );
    const create = script.indexOf(": >>deployments/local-deploy.lock");
    const open = script.indexOf("exec 9>>deployments/local-deploy.lock");
    expect(create).toBeGreaterThan(-1);
    expect(open).toBeGreaterThan(create);
    expect(script).not.toContain("exec 9>deployments/local-deploy.lock");
  });

  test("serializes local deployment from a fresh lock file", async () => {
    // A scratch package on the real package's mount, so the lock file is new:
    // Docker Desktop on macOS fails only that case. `deployments/` is ignored,
    // so a crashed run cannot dirty the tree. Both runs are the real script; a
    // stub stands in for the deploy it hands over to.
    ensureDeploymentLockDirectory(process.cwd());
    const scratch = mkdtempSync(join(process.cwd(), "deployments", "lock-"));
    mkdirSync(join(scratch, "scripts"));
    copyFileSync(
      "scripts/deploy-local.sh",
      join(scratch, "scripts/deploy-local.sh"),
    );
    writeFileSync(
      join(scratch, "scripts/deploy-local.ts"),
      'console.log("ready"); setTimeout(() => {}, 30_000);\n',
    );
    const blocker = spawn("setsid", ["sh", "scripts/deploy-local.sh"], {
      cwd: scratch,
      stdio: ["ignore", "pipe", "inherit"],
    });
    // Attached now: the blocker can exit before cleanup runs.
    const closed = new Promise<number | null>((resolve) =>
      blocker.once("close", resolve),
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("timed out acquiring deployment lock")),
          3_000,
        );
        blocker.once("error", reject);
        void closed.then((code) =>
          reject(new Error(`blocker exited with ${code} before the lock`)),
        );
        blocker.stdout.once("data", (chunk) => {
          clearTimeout(timeout);
          expect(String(chunk)).toContain("ready");
          resolve();
        });
      });
      const concurrent = spawnSync("sh", ["scripts/deploy-local.sh"], {
        cwd: scratch,
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(concurrent.status).not.toBe(0);
      expect(`${concurrent.stdout}\n${concurrent.stderr}`).toMatch(
        /another local Solana deployment owns/i,
      );
    } finally {
      killGroup(blocker.pid);
      await closed;
      rmSync(scratch, { force: true, recursive: true });
    }
  });

  test("creates the deployment lock parent in a fresh package directory", () => {
    const freshPackage = mkdtempSync(join(tmpdir(), "leaguefun-solana-lock-"));
    try {
      ensureDeploymentLockDirectory(freshPackage);
      const result = spawnSync(
        "sh",
        ["-c", "exec 9>deployments/local-deploy.lock; flock -n 9"],
        { cwd: freshPackage, encoding: "utf8" },
      );
      expect(result.status).toBe(0);
    } finally {
      rmSync(freshPackage, { force: true, recursive: true });
    }
  });
});

/** Stops a process group that may already have exited. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function ensureDeploymentLockDirectory(packageDirectory: string): void {
  mkdirSync(join(packageDirectory, "deployments"), { recursive: true });
}
