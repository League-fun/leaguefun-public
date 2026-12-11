import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureException,
  countMetric,
  initErrorTracking,
  isErrorTrackingConfigured,
  resetErrorTrackingForTests,
} from "./errorTracking";

/**
 * These run with VITE_SENTRY_DSN unset: local dev, CI, and any build nobody
 * has opted in.
 *
 * The strong form of the dormancy claim — the SDK is not in the first-paint
 * graph — is a property of the build, not the runtime, so it cannot be
 * asserted here. `scripts/check-sentry-dormant.sh` proves that half against
 * real `vite build` output, and `pnpm check` runs it.
 */
describe("errorTracking dormancy (no VITE_SENTRY_DSN)", () => {
  afterEach(() => {
    resetErrorTrackingForTests();
    vi.restoreAllMocks();
  });

  it("reports itself as unconfigured", () => {
    expect(import.meta.env.VITE_SENTRY_DSN).toBeFalsy();
    expect(isErrorTrackingConfigured()).toBe(false);
  });

  it("initErrorTracking resolves without loading the SDK", async () => {
    // Without the guard this would resolve the SDK and its side effects.
    // Asserting on a settled promise is what makes that observable.
    await expect(initErrorTracking()).resolves.toBeUndefined();
  });

  it("captureException is a no-op that never rejects", async () => {
    await expect(
      captureException(new Error("nobody should see this")),
    ).resolves.toBeUndefined();
  });

  it("countMetric is a no-op that never rejects", async () => {
    await expect(countMetric("draft.team_completed")).resolves.toBeUndefined();
  });

  it("makes no network request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    // jsdom has no sendBeacon, so it is installed purely to be watched:
    // Sentry's browser transport falls back to it on unload, and an absent
    // method would make that half of the assertion vacuous.
    const beacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { ...navigator, sendBeacon: beacon });

    await initErrorTracking();
    await captureException(new Error("still nothing"));
    await countMetric("draft.team_emptied_by_hand", { removals: 5 });

    // Dormant means dormant — not "buffered and dropped".
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("stays a no-op across repeated calls", async () => {
    await initErrorTracking();
    await initErrorTracking();
    await captureException(new Error("x"));
    expect(isErrorTrackingConfigured()).toBe(false);
  });
});

/**
 * `ignoreErrors` is a list of regexes matched against production Sentry
 * events with no in-app frames — a wallet extension probing for a library
 * this app does not depend on, and a container-registry race inside Privy's
 * bundled `@headlessui/react` iOS scroll-lock handler. Each pattern is
 * checked against the exact message Sentry recorded, so a future edit to the
 * list cannot silently stop matching either.
 */
describe("errorTracking ignoreErrors (VITE_SENTRY_DSN configured)", () => {
  const knownNoise = [
    "not found rainbowkit",
    "undefined is not an object (evaluating 'n().containers')",
    "Cannot read properties of undefined (reading 'containers')",
    "Proposal expired",
    "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received",
    "Could not establish connection. Receiving end does not exist.",
  ];

  beforeEach(() => {
    // The dormancy suite above statically imports "./errorTracking" and
    // caches it before this suite's vi.doMock ever runs; without a reset here
    // that cached instance — not the mocked one — answers the dynamic import
    // below.
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("blocks marked elements from session replay", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const replayIntegration = vi.fn(() => ({ name: "Replay" }));
    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({
      init,
      browserTracingIntegration: vi.fn(() => ({ name: "BrowserTracing" })),
      browserProfilingIntegration: vi.fn(() => ({ name: "BrowserProfiling" })),
      replayIntegration,
    }));
    const mod = await import("./errorTracking");
    await mod.initErrorTracking();
    const options = init.mock.calls[0]?.[0] as {
      integrations: (defaults: unknown[]) => unknown[];
    };
    options.integrations([]);
    expect(replayIntegration).toHaveBeenCalledWith(
      expect.objectContaining({ block: [mod.REPLAY_BLOCK_SELECTOR] }),
    );
  });

  it("scrubs replay frames and replay event URLs", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const replayIntegration = vi.fn(() => ({ name: "Replay" }));
    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({
      init,
      browserTracingIntegration: vi.fn(() => ({ name: "BrowserTracing" })),
      browserProfilingIntegration: vi.fn(() => ({ name: "BrowserProfiling" })),
      replayIntegration,
    }));
    const mod = await import("./errorTracking");
    await mod.initErrorTracking();
    const scrub = await import("./errorScrub");
    const options = init.mock.calls[0]?.[0] as {
      integrations: (
        defaults: unknown[],
      ) => { name: string; processEvent?: unknown }[];
    };
    const integrations = options.integrations([]);
    expect(replayIntegration).toHaveBeenCalledWith(
      expect.objectContaining({
        beforeAddRecordingEvent: scrub.scrubRecordingEvent,
      }),
    );
    expect(
      integrations.find((integration) => integration.name === "ReplayUrlScrub")
        ?.processEvent,
    ).toBe(scrub.scrubReplayEvent);
  });

  it("records request detail for the Privy API hosts only, with no headers", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const replayIntegration = vi.fn(() => ({ name: "Replay" }));
    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({
      init,
      browserTracingIntegration: vi.fn(() => ({ name: "BrowserTracing" })),
      browserProfilingIntegration: vi.fn(() => ({ name: "BrowserProfiling" })),
      replayIntegration,
    }));
    const mod = await import("./errorTracking");
    await mod.initErrorTracking();
    const scrub = await import("./errorScrub");
    const options = init.mock.calls[0]?.[0] as {
      integrations: (defaults: unknown[]) => unknown[];
    };
    options.integrations([]);
    expect(replayIntegration).toHaveBeenCalledWith(
      expect.objectContaining({
        networkDetailAllowUrls: [...scrub.PRIVY_NETWORK_DETAIL_URLS],
        networkRequestHeaders: [],
        networkResponseHeaders: [],
      }),
    );
  });

  it("reports a Privy error with only its flow and code", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const captureException = vi.fn();
    vi.doMock("@sentry/react", () => ({ captureException }));
    const mod = await import("./errorTracking");

    await mod.capturePrivyError("login", "invalid_data");
    await mod.capturePrivyError("login", "exited_auth_flow");

    expect(captureException).toHaveBeenCalledOnce();
    const [error, hint] = captureException.mock.calls[0] ?? [];
    expect((error as Error).message).toBe("Privy login failed: invalid_data");
    expect(hint).toEqual({
      tags: { privy_flow: "login", privy_code: "invalid_data" },
      fingerprint: ["privy", "login", "invalid_data"],
    });
  });

  it("keeps the SDK's privacy floor", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({
      init,
      browserTracingIntegration: vi.fn(() => ({ name: "BrowserTracing" })),
      browserProfilingIntegration: vi.fn(() => ({ name: "BrowserProfiling" })),
      replayIntegration: vi.fn(() => ({ name: "Replay" })),
    }));
    const mod = await import("./errorTracking");
    await mod.initErrorTracking();
    const options = init.mock.calls[0]?.[0] as {
      dataCollection: {
        userInfo: boolean;
        cookies: boolean;
        stackFrameVariables: boolean;
        urlQueryParams: unknown;
        mcp: { inputs: boolean; outputs: boolean };
      };
      traceLifecycle: string;
      beforeSendTransaction: unknown;
      integrations: (defaults: { name: string }[]) => { name: string }[];
    };
    const scrub = await import("./errorScrub");

    // An unset dataCollection collects user info and cookies.
    expect(options.dataCollection.userInfo).toBe(false);
    expect(options.dataCollection.cookies).toBe(false);
    expect(options.dataCollection.stackFrameVariables).toBe(false);
    expect(options.dataCollection.urlQueryParams).toBe(false);
    expect(options.dataCollection.mcp).toEqual({
      inputs: false,
      outputs: false,
    });
    // Streamed spans skip beforeSendTransaction and its scrubber.
    expect(options.traceLifecycle).toBe("static");
    expect(options.beforeSendTransaction).toBe(scrub.scrubEvent);
    const names = options
      .integrations([{ name: "Console" }, { name: "Breadcrumbs" }])
      .map((integration) => integration.name);
    expect(names).not.toContain("Console");
    expect(names).toContain("Breadcrumbs");
  });

  it("matches every known-noise message with at least one ignoreErrors pattern", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");

    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({
      init,
      browserTracingIntegration: vi.fn(() => ({ name: "BrowserTracing" })),
      browserProfilingIntegration: vi.fn(() => ({ name: "BrowserProfiling" })),
      replayIntegration: vi.fn(() => ({ name: "Replay" })),
    }));

    const mod = await import("./errorTracking");
    await mod.initErrorTracking();

    expect(init).toHaveBeenCalledTimes(1);
    const call = init.mock.calls[0];
    if (!call) throw new Error("Sentry.init was not called");
    const options = call[0] as { ignoreErrors: RegExp[] };

    for (const message of knownNoise) {
      const matched = options.ignoreErrors.some((pattern) =>
        pattern.test(message),
      );
      expect(matched, `expected a pattern to match: ${message}`).toBe(true);
    }
  });
});

describe("errorTracking metrics (VITE_SENTRY_DSN configured)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  function mockSentry() {
    const count = vi.fn();
    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({
      init,
      metrics: { count },
      browserTracingIntegration: vi.fn(() => ({ name: "BrowserTracing" })),
      browserProfilingIntegration: vi.fn(() => ({ name: "BrowserProfiling" })),
      replayIntegration: vi.fn(() => ({ name: "Replay" })),
    }));
    return { count, init };
  }

  it("counts one event with its attributes", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const { count } = mockSentry();

    const mod = await import("./errorTracking");
    await mod.countMetric("draft.team_emptied_by_hand", { removals: 5 });

    expect(count).toHaveBeenCalledWith("draft.team_emptied_by_hand", 1, {
      attributes: { removals: 5 },
    });
  });

  it("routes every metric through the scrubber", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const { init } = mockSentry();

    const mod = await import("./errorTracking");
    await mod.initErrorTracking();

    const call = init.mock.calls[0];
    if (!call) throw new Error("Sentry.init was not called");
    const options = call[0] as { beforeSendMetric: unknown };
    const scrub = await import("./errorScrub");
    expect(options.beforeSendMetric).toBe(scrub.scrubMetric);
  });

  it("never rejects when the SDK fails to load", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    vi.doMock("@sentry/react", () => {
      throw new Error("chunk 404");
    });

    const mod = await import("./errorTracking");
    await expect(
      mod.countMetric("draft.team_completed"),
    ).resolves.toBeUndefined();
  });
});
