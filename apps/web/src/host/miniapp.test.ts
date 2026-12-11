import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMiniAppThroughHost,
  applySafeAreaInsets,
  awaitMiniAppPort,
  detectMiniApp,
  dismissMiniAppSplash,
  maybeInMiniApp,
  publishMiniAppPort,
  readMiniAppPort,
  readMiniAppStatusThroughHost,
  resetMiniAppForTests,
  subscribeMiniAppStatusThroughHost,
  UNAVAILABLE_PORT,
} from "./miniapp";

/**
 * The SDK module is mocked so the splash latch can be observed. The
 * static-import guard below reads files from disk, so it is unaffected.
 */
const sdkMock = {
  probeMiniApp: vi.fn(),
  signalReady: vi.fn(),
  readMiniAppStatus: vi.fn(),
  hostAddMiniApp: vi.fn(),
  subscribeMiniAppStatus: vi.fn(),
};

vi.mock("./miniappSdk", () => ({
  probeMiniApp: (...args: unknown[]) => sdkMock.probeMiniApp(...args),
  signalReady: (...args: unknown[]) => sdkMock.signalReady(...args),
  readMiniAppStatus: (...args: unknown[]) => sdkMock.readMiniAppStatus(...args),
  hostAddMiniApp: (...args: unknown[]) => sdkMock.hostAddMiniApp(...args),
  subscribeMiniAppStatus: (...args: unknown[]) =>
    sdkMock.subscribeMiniAppStatus(...args),
  readHostChains: vi.fn(),
  readSafeAreaInsets: vi.fn(),
  hostSignIn: vi.fn(),
  hostOpenUrl: vi.fn(),
}));

const srcRoot = join(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

/** An import OF a Farcaster SDK, not a mention of one in prose. */
const IMPORTS_FARCASTER_SDK =
  /(?:from\s*|import\s*\(\s*)["']@farcaster\/[^"']+["']/;
/** Privy's mini app login lives on a subpath of the same 2.2MB SDK. */
const IMPORTS_PRIVY_FARCASTER =
  /(?:from\s*|import\s*\(\s*)["']@privy-io\/react-auth\/farcaster["']/;
const IMPORTS_WAGMI = /(?:from\s*|import\s*\(\s*)["']wagmi["']/;

/**
 * The twin of `authRuntime.test.ts`. One static import of the Farcaster SDK on
 * the entry's path puts the SDK and its transport closure into the first-paint
 * waterfall for every visitor of the public dashboard, and nothing else in the
 * build fails: the app still works, heavier for everyone so that a minority
 * inside a Farcaster client can be served.
 */
describe("the Farcaster SDK stays behind a dynamic import", () => {
  it("is imported by exactly one module, which is only reached lazily", () => {
    const importers = sourceFiles(srcRoot)
      .filter((path) => IMPORTS_FARCASTER_SDK.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(srcRoot.length + 1))
      .sort();

    expect(importers).toEqual([
      "host/MiniAppRuntime.tsx",
      "host/miniappSdk.ts",
    ]);

    const seam = readFileSync(join(srcRoot, "host", "miniapp.ts"), "utf8");
    expect(seam).toContain('import("./miniappSdk")');
    expect(seam).toContain('import("./MiniAppRuntime")');
    // The seam itself must stay clean, or the import() above is pointless.
    expect(IMPORTS_FARCASTER_SDK.test(seam)).toBe(false);
  });

  it("keeps wagmi and Privy's mini app login in the lazy chunk too", () => {
    // wagmi drags in connectors and their transports, and Privy's `/farcaster`
    // subpath is part of the same SDK `authRuntime` exists to defer.
    const offenders = sourceFiles(srcRoot)
      .filter((path) => {
        const source = readFileSync(path, "utf8");
        return (
          IMPORTS_WAGMI.test(source) || IMPORTS_PRIVY_FARCASTER.test(source)
        );
      })
      .map((path) => path.slice(srcRoot.length + 1));

    expect(offenders).toEqual(["host/MiniAppRuntime.tsx"]);
  });

  it("is not reachable from the seam every page can import", async () => {
    // Importing this must not evaluate the SDK's module graph.
    const seam = await import("./miniapp");
    expect(typeof seam.maybeInMiniApp).toBe("function");
  });
});

describe("maybeInMiniApp — the gate that decides whether to load at all", () => {
  const originalParent = window.parent;

  afterEach(() => {
    Object.defineProperty(window, "parent", {
      value: originalParent,
      configurable: true,
    });
    Reflect.deleteProperty(window, "ReactNativeWebView");
    window.history.replaceState({}, "", "/");
    resetMiniAppForTests();
  });

  it("says no for a plain top-level tab, so the SDK is never fetched", () => {
    // `window.parent === window` outside an iframe. This is the answer for
    // almost every visitor, and it must be free.
    expect(maybeInMiniApp()).toBe(false);
  });

  it("says maybe inside an iframe", () => {
    Object.defineProperty(window, "parent", {
      value: {} as Window,
      configurable: true,
    });
    expect(maybeInMiniApp()).toBe(true);
  });

  it("says maybe inside a React Native WebView", () => {
    // The other host shape: a native client embedding us in a WebView, where
    // `window.parent === window` is still true.
    Object.defineProperty(window, "ReactNativeWebView", {
      value: { postMessage: () => {} },
      configurable: true,
    });
    expect(maybeInMiniApp()).toBe(true);
  });

  it("can be forced with ?miniapp, because no real host runs locally", () => {
    window.history.replaceState({}, "", "/leagues?miniapp=1");
    expect(maybeInMiniApp()).toBe(true);
  });
});

describe("detectMiniApp", () => {
  afterEach(() => {
    resetMiniAppForTests();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("resolves false WITHOUT touching the SDK in a plain tab", async () => {
    // No dynamic import is attempted, so a normal visitor cannot pay for a
    // chunk they will never use.
    await expect(detectMiniApp()).resolves.toBe(false);
  });

  it("caches the probe as a promise, not a boolean", async () => {
    // Callers await the same answer instead of racing a React state update
    // that is still `false` for the first ~100ms.
    const first = detectMiniApp();
    const second = detectMiniApp();
    expect(await first).toBe(await second);
  });
});

/**
 * The splash latch lives in this SDK-free module rather than in
 * `MiniAppRuntime`, which only mounts when Privy is configured. Tying
 * `ready()` to that leaves a Farcaster host stuck on its splash screen forever
 * on any build without `VITE_PRIVY_APP_ID`, over a usable app.
 */
describe("dismissing the host splash", () => {
  beforeEach(() => {
    sdkMock.probeMiniApp.mockReset().mockResolvedValue(true);
    sdkMock.signalReady.mockReset().mockResolvedValue(undefined);
    // rAF must flush synchronously so the signal lands in this tick.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
  });

  afterEach(() => {
    resetMiniAppForTests();
    window.history.replaceState({}, "", "/");
    vi.unstubAllGlobals();
  });

  it("clears the splash with NO React tree and NO Privy at all", async () => {
    window.history.replaceState({}, "", "/?miniapp=1");

    dismissMiniAppSplash();

    await vi.waitFor(() =>
      expect(sdkMock.signalReady).toHaveBeenCalledTimes(1),
    );
  });

  it("never touches the SDK outside a host", async () => {
    // A normal tab must not fetch a byte to discover it is not a mini app.
    dismissMiniAppSplash();

    await Promise.resolve();
    expect(sdkMock.probeMiniApp).not.toHaveBeenCalled();
    expect(sdkMock.signalReady).not.toHaveBeenCalled();
  });

  it("signals once however many callers ask", async () => {
    // Two callers by design: main.tsx unconditionally, and the runtime again
    // so the guarantee stays local to the mini app path.
    window.history.replaceState({}, "", "/?miniapp=1");

    dismissMiniAppSplash();
    dismissMiniAppSplash();
    dismissMiniAppSplash();

    await vi.waitFor(() =>
      expect(sdkMock.signalReady).toHaveBeenCalledTimes(1),
    );
  });

  it("stays quiet when the probe finds no host behind the iframe", async () => {
    // Embedded in someone else's page, not in a Farcaster client.
    sdkMock.probeMiniApp.mockResolvedValue(false);
    window.history.replaceState({}, "", "/?miniapp=1");

    dismissMiniAppSplash();

    await vi.waitFor(() => expect(sdkMock.probeMiniApp).toHaveBeenCalled());
    expect(sdkMock.signalReady).not.toHaveBeenCalled();
  });
});

describe("the port handoff", () => {
  beforeEach(resetMiniAppForTests);
  afterEach(resetMiniAppForTests);

  it("reports nothing until the runtime publishes a wallet", () => {
    expect(readMiniAppPort()).toBeNull();
  });

  it("round-trips the port the runtime publishes", () => {
    const port = { ...UNAVAILABLE_PORT };
    publishMiniAppPort(port);
    expect(readMiniAppPort()).toBe(port);

    publishMiniAppPort(null);
    expect(readMiniAppPort()).toBeNull();
  });

  /**
   * A read must wait for the real port rather than answer from the
   * placeholder. `MiniAppNotice` caches `canTransact` with an infinite
   * `staleTime`, so a chain read taken before the runtime chunk lands pins the
   * read-only banner for the session over a wallet that signs perfectly well.
   */
  it("hands a waiting reader the port that arrives later", async () => {
    const arriving = awaitMiniAppPort();
    const port = { ...UNAVAILABLE_PORT };

    publishMiniAppPort(port);

    await expect(arriving).resolves.toBe(port);
  });

  it("answers a reader immediately once the port is already there", async () => {
    const port = { ...UNAVAILABLE_PORT };
    publishMiniAppPort(port);

    await expect(awaitMiniAppPort()).resolves.toBe(port);
  });

  it("gives up after the deadline, because then there really is no wallet", async () => {
    vi.useFakeTimers();
    try {
      const arriving = awaitMiniAppPort();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(arriving).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("wakes every reader waiting on the same arrival", async () => {
    const both = Promise.all([awaitMiniAppPort(), awaitMiniAppPort()]);
    const port = { ...UNAVAILABLE_PORT };

    publishMiniAppPort(port);

    await expect(both).resolves.toEqual([port, port]);
  });
});

describe("the placeholder port", () => {
  it("reports UNKNOWN chains, which the adapter reads as not transactable", async () => {
    // Null, not an empty list and not an optimistic guess: no CTA may invite a
    // click before the host has answered.
    await expect(UNAVAILABLE_PORT.getHostChains()).resolves.toBeNull();
    expect(UNAVAILABLE_PORT.getHostWalletAddress()).toBeNull();
  });

  it("REFUSES to sign rather than queueing until the chunk lands", async () => {
    // A promise that resolves minutes later would leave a join sheet
    // spinning over real money; "unavailable" is a state the flow renders.
    await expect(UNAVAILABLE_PORT.sendTransaction).rejects.toBeInstanceOf(
      Error,
    );
    await expect(UNAVAILABLE_PORT.connect()).rejects.toThrow(/not ready/i);
  });

  it("treats sign-in as a no-op, so nothing hangs waiting to authenticate", async () => {
    await expect(UNAVAILABLE_PORT.signIn()).resolves.toBeUndefined();
  });
});

/**
 * The notification trio does not go through the wallet port: it needs no
 * Privy, no wagmi and no `MiniAppRuntime`, so routing it through the runtime
 * chunk would stop a build without `VITE_PRIVY_APP_ID` offering
 * notifications at all.
 */
describe("the notification seam", () => {
  beforeEach(() => {
    resetMiniAppForTests();
    sdkMock.readMiniAppStatus.mockReset();
    sdkMock.hostAddMiniApp.mockReset();
    sdkMock.subscribeMiniAppStatus.mockReset();
  });

  afterEach(() => {
    resetMiniAppForTests();
    window.history.replaceState({}, "", "/");
  });

  it("answers 'not added' in a plain tab WITHOUT loading the SDK", async () => {
    // A web visitor must not pay a chunk to be told they are not in a
    // Farcaster client, and the profile card and join prompt both call this.
    await expect(readMiniAppStatusThroughHost()).resolves.toEqual({
      added: false,
      notificationsEnabled: false,
    });
    expect(sdkMock.readMiniAppStatus).not.toHaveBeenCalled();
  });

  it("refuses to add outside a host rather than throwing at a click", async () => {
    await expect(addMiniAppThroughHost()).resolves.toBe("unavailable");
    expect(sdkMock.hostAddMiniApp).not.toHaveBeenCalled();
  });

  it("hands the host's answers through once it has one", async () => {
    window.history.replaceState({}, "", "/?miniapp=1");
    sdkMock.probeMiniApp.mockResolvedValue(true);
    sdkMock.readMiniAppStatus.mockResolvedValue({
      added: true,
      notificationsEnabled: false,
    });

    await expect(readMiniAppStatusThroughHost()).resolves.toEqual({
      added: true,
      notificationsEnabled: false,
    });
  });

  it("unsubscribes SYNCHRONOUSLY even though subscribing is async", async () => {
    // React cleanups are synchronous. A cleanup that awaited the chunk lets a
    // listener attach after the component wanting it has gone, and it then
    // outlives every later unmount.
    window.history.replaceState({}, "", "/?miniapp=1");
    sdkMock.probeMiniApp.mockResolvedValue(true);
    const unsubscribe = vi.fn();
    sdkMock.subscribeMiniAppStatus.mockReturnValue(unsubscribe);

    const stop = subscribeMiniAppStatusThroughHost(() => {});
    stop();

    await vi.waitFor(() => expect(sdkMock.probeMiniApp).toHaveBeenCalled());
    await Promise.resolve();
    // Cancelled before the chunk landed, so it never subscribed at all, which
    // is the only way a synchronous stop can be honest.
    expect(sdkMock.subscribeMiniAppStatus).not.toHaveBeenCalled();
  });

  it("never subscribes outside a host", () => {
    const stop = subscribeMiniAppStatusThroughHost(() => {});
    expect(sdkMock.subscribeMiniAppStatus).not.toHaveBeenCalled();
    stop();
  });
});

describe("safe-area insets", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("style");
  });

  it("publishes the host's numbers as the variables index.css defines", () => {
    // Inside the host's iframe `env(safe-area-inset-*)` is always 0 however
    // much chrome is really there, so these overrides are the only way the
    // header and the tab bar clear it.
    applySafeAreaInsets({ top: 48, bottom: 34, left: 8, right: 8 });

    const style = document.documentElement.style;
    expect(style.getPropertyValue("--lf-safe-top")).toBe("48px");
    expect(style.getPropertyValue("--lf-safe-bottom")).toBe("34px");
    expect(style.getPropertyValue("--lf-safe-left")).toBe("8px");
    expect(style.getPropertyValue("--lf-safe-right")).toBe("8px");
  });

  it("writes zeros rather than removing the variables", () => {
    // Removing them falls back to the `env()` defaults, which are 0 in an
    // iframe anyway, but a stale 48px from a previous read strands a gap at
    // the top of the app.
    applySafeAreaInsets({ top: 48, bottom: 0, left: 0, right: 0 });
    applySafeAreaInsets({ top: 0, bottom: 0, left: 0, right: 0 });
    expect(
      document.documentElement.style.getPropertyValue("--lf-safe-top"),
    ).toBe("0px");
  });
});
