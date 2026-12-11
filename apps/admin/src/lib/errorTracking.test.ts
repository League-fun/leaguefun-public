import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureException,
  initErrorTracking,
  isErrorTrackingConfigured,
  resetErrorTrackingForTests,
} from "./errorTracking";

/**
 * These tests run with VITE_SENTRY_DSN unset — the state of local dev, CI, and
 * any build nobody has explicitly opted in. That is exactly the state whose
 * behaviour matters most, so it is the state under test.
 *
 * The strong form of the dormancy claim ("the SDK is not in the first-paint
 * graph") is a property of the BUILD, not of the runtime, and cannot be
 * asserted from a unit test — `scripts/check-sentry-dormant.sh` proves that half
 * against real `vite build` output, and `pnpm check` runs it.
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
    // A dynamic import() of a real package is observable: if the guard were
    // missing, this would resolve @sentry/react and its side effects. Failing
    // to await would hide that, so the assertion is on a settled promise.
    await expect(initErrorTracking()).resolves.toBeUndefined();
  });

  it("captureException is a no-op that never rejects", async () => {
    await expect(
      captureException(new Error("nobody should see this")),
    ).resolves.toBeUndefined();
  });

  it("makes no network request", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    // jsdom implements no sendBeacon, so it is installed here purely to be
    // watched — Sentry's browser transport falls back to it on unload, and an
    // absent method would make that half of the assertion vacuous.
    const beacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { ...navigator, sendBeacon: beacon });

    await initErrorTracking();
    await captureException(new Error("still nothing"));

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

describe("errorTracking options (VITE_SENTRY_DSN configured)", () => {
  beforeEach(() => {
    // The suite above caches the real module; the mock needs a fresh import.
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("keeps the SDK's privacy floor", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "https://fake@example.invalid/1");
    const init = vi.fn();
    vi.doMock("@sentry/react", () => ({ init }));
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
});
