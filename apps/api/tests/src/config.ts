/**
 * config.ts — suite-facing constants. URLs and stack discovery live in
 * env.ts (which reads the dev stack's generated state); this file keeps the
 * names the test files have always imported, plus the well-known anvil dev
 * account keys.
 */

import * as env from "./env.ts";

const REMOTE = "api.league.fun";

/** Pass REMOTE on the CLI to point the read-only tests at production. */
export const BASE_URL = Deno.args.includes("REMOTE") ? `https://${REMOTE}` : env.API_BASE_URL;

/**
 * Scheduler dev API (mock snapshots / matchmake / leaderboard / sync inject).
 * dev/up.sh runs it on :8081 — it is a SEPARATE process from the api (:8080).
 */
export const MOCK_BASE_URL = env.SCHED_DEV_API_URL;

/** Re-exported so test files can read the scheduler cadence they must mirror. */
export const MATCHMAKING_INTERVAL_HOURS = env.MATCHMAKING_INTERVAL_HOURS;

// ─── Anvil chain config ───────────────────────────────────────────────────────
// anvil (dev/up.sh) uses the standard "test test … junk" mnemonic, so these are
// the well-known accounts. Accounts #0-#9 are
// ETH-funded by anvil and USDC-funded by DeployLocal.s.sol; #10-#13 start with
// NOTHING on anvil (chain.ts ensureEthBalance funds #10 for the tests that
// need an ETH-only wallet).

/** Anvil account #0: deployer / ADMIN+MAINTAINER+SIGNER roles, feeRecipient */
export const WALLET_0_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
/** Anvil account #1: player wallet */
export const WALLET_1_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
/** Anvil account #2: player wallet */
export const WALLET_2_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
/** Anvil account #3: player wallet */
export const WALLET_3_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
/** Anvil account #4: spare test wallet (USDC pre-funded by DeployLocal) */
export const WALLET_4_KEY = "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a";
/** Anvil account #5: spare test wallet (USDC pre-funded by DeployLocal) */
export const WALLET_5_KEY = "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba";
/** Anvil account #6: spare test wallet (USDC pre-funded by DeployLocal) */
export const WALLET_6_KEY = "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e";
/** Anvil account #7: spare test wallet (USDC pre-funded by DeployLocal) */
export const WALLET_7_KEY = "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356";
/** Anvil account #8: spare test wallet (USDC pre-funded by DeployLocal) */
export const WALLET_8_KEY = "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97";
/** Anvil account #9: spare test wallet (USDC pre-funded by DeployLocal) */
export const WALLET_9_KEY = "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6";
/** Anvil account #10: ETH-only wallet (funded on demand via ensureEthBalance) */
export const WALLET_10_KEY = "0xf214f2b2cd398c806f84e317254e0f0b801d0643303237d97a22a48e01628897";
/** Anvil account #11: unfunded (used only for zero-balance scenarios) */
export const WALLET_11_KEY = "0x701b615bbdfb9de65240bc28bd21bbc0d996645a3dd57e7b12bc2bdf6f192c82";
/** Anvil account #12: unfunded (used only for zero-balance scenarios) */
export const WALLET_12_KEY = "0xa267530f49f8280200edf313ee7af6b827f2a8bce2897751d06a843f644967b1";
/** Anvil account #13: unfunded (used only for zero-balance scenarios) */
export const WALLET_13_KEY = "0x47c99abed3324a2707c28affff1267e45918ec8c3f20b8aa892e8b065d2942dd";
