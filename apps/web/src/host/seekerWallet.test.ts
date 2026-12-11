import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const mwa = vi.hoisted(() => ({
  registerMwa: vi.fn(),
  createDefaultAuthorizationCache: vi.fn(() => "cache"),
  createDefaultChainSelector: vi.fn(() => "selector"),
  createDefaultWalletNotFoundHandler: vi.fn(() => "not-found"),
}));
vi.mock("@solana-mobile/wallet-standard-mobile", () => mwa);

const capture = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../lib/errorTracking", () => ({ captureException: capture }));

import {
  MWA_ICON,
  mwaChainFor,
  registerSeekerWallet,
  resetSeekerWalletForTests,
  type SeekerWalletContext,
} from "./seekerWallet";

const SEEKER =
  "Mozilla/5.0 (Linux; Android 15; Seeker) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36";
const DESKTOP =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

function context(
  overrides: Partial<SeekerWalletContext> = {},
): SeekerWalletContext {
  return {
    cluster: "mainnet-beta",
    userAgent: SEEKER,
    origin: "https://league.fun",
    inMiniApp: false,
    ...overrides,
  };
}

afterEach(() => {
  resetSeekerWalletForTests();
  vi.clearAllMocks();
});

describe("which chain the Seeker wallet is asked for", () => {
  it("asks for mainnet on league.fun and devnet on the test box", () => {
    expect(mwaChainFor(context())).toBe("solana:mainnet");
    expect(mwaChainFor(context({ cluster: "devnet" }))).toBe("solana:devnet");
  });

  it("registers nothing on desktop, on iOS, locally, or in the mini app", () => {
    expect(mwaChainFor(context({ userAgent: DESKTOP }))).toBeNull();
    expect(mwaChainFor(context({ userAgent: IPHONE }))).toBeNull();
    expect(mwaChainFor(context({ cluster: null }))).toBeNull();
    expect(mwaChainFor(context({ inMiniApp: true }))).toBeNull();
  });
});

describe("registerSeekerWallet", () => {
  it("registers the phone wallet once, with League.fun's identity", async () => {
    await registerSeekerWallet(context({ cluster: "devnet" }));
    await registerSeekerWallet(context({ cluster: "devnet" }));

    expect(mwa.registerMwa).toHaveBeenCalledTimes(1);
    expect(mwa.registerMwa).toHaveBeenCalledWith({
      appIdentity: {
        name: "League.fun",
        uri: "https://league.fun",
        icon: MWA_ICON,
      },
      authorizationCache: "cache",
      chains: ["solana:devnet"],
      chainSelector: "selector",
      onWalletNotFound: "not-found",
    });
  });

  it("does not register a QR wallet for desktop", async () => {
    await registerSeekerWallet(context());
    const config = mwa.registerMwa.mock.calls[0]?.[0] as object;
    expect(config).not.toHaveProperty("remoteHostAuthority");
    expect(config).not.toHaveProperty("nostrRelay");
  });

  it("loads nothing off Android", async () => {
    await registerSeekerWallet(context({ userAgent: DESKTOP }));
    expect(mwa.registerMwa).not.toHaveBeenCalled();
  });

  it("keeps the login working when MWA fails, and tries again later", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mwa.registerMwa.mockImplementationOnce(() => {
      throw new Error("no wallet standard");
    });

    await expect(registerSeekerWallet(context())).resolves.toBeUndefined();
    expect(capture).toHaveBeenCalledTimes(1);

    await registerSeekerWallet(context());
    expect(mwa.registerMwa).toHaveBeenCalledTimes(2);
  });
});

describe("what the wallet and the bundle depend on", () => {
  // vitest runs from the package root.
  const root = process.cwd();

  it("points the wallet at an icon the site serves", () => {
    expect(existsSync(join(root, "public", MWA_ICON))).toBe(true);
  });

  it("keeps the MWA package behind one dynamic import", () => {
    // A static import would put lit, qrcode and a second @solana/kit on every
    // visitor's first paint, for a wallet that exists only on Android.
    const src = join(root, "src");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((entry) => {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) return files(path);
        return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)
          ? [path]
          : [];
      });
    const mentions = /["']@solana-mobile\/wallet-standard-mobile["']/;
    const importers = files(src)
      .filter((path) => mentions.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(src.length + 1));
    expect(importers).toEqual(["host/seekerWallet.ts"]);

    const module = readFileSync(join(src, "host", "seekerWallet.ts"), "utf8");
    expect(module).toContain('import("@solana-mobile/wallet-standard-mobile")');
    expect(module).not.toMatch(/from\s*["']@solana-mobile\//);
  });

  it("installs no React Native for the package's native-only peer", () => {
    const lock = readFileSync(join(root, "..", "..", "pnpm-lock.yaml"), "utf8");
    expect(lock).not.toMatch(/^ {2}'?react-native@/m);
    expect(lock).not.toMatch(/^ {2}'?@react-native-async-storage\//m);
  });
});
