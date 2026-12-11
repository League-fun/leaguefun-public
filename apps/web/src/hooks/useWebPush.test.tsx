import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebPush } from "./useWebPush";

/**
 * The hook keeps four independent facts apart. These cover the two no component
 * test can reach, because both are decided BEFORE any request goes out: the
 * SURFACE gate (a Farcaster host owns notifications) and the BROWSER gate (no
 * Push API here at all). Each must suppress the request itself, not only the
 * UI: asking the server about push on a surface that can never use it is a
 * round trip for an answer nobody can act on.
 */

const auth = { hostKind: "web" as "web" | "farcaster", isAuthenticated: true };

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    isAuthenticated: auth.isAuthenticated,
    host: { kind: auth.hostKind },
  }),
}));

const getPushStatus = vi.fn();

vi.mock("../lib/api", () => ({
  apiClient: {
    getPushStatus: () => getPushStatus(),
  },
}));

/** null = this browser holds no subscription. */
let localEndpoint: string | null = null;

function installPushApi(permission: NotificationPermission = "default") {
  vi.stubGlobal("Notification", {
    permission,
    requestPermission: vi.fn(),
  });
  Object.defineProperty(window, "PushManager", {
    value: class {},
    configurable: true,
    writable: true,
  });
  Object.defineProperty(navigator, "serviceWorker", {
    value: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () =>
            localEndpoint ? { endpoint: localEndpoint } : null,
        },
      }),
    },
    configurable: true,
    writable: true,
  });
}

function removePushApi() {
  vi.unstubAllGlobals();
  // biome-ignore lint/performance/noDelete: restoring the absence is the point.
  delete (window as unknown as Record<string, unknown>).PushManager;
  // biome-ignore lint/performance/noDelete: same.
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  auth.hostKind = "web";
  auth.isAuthenticated = true;
  localEndpoint = null;
  installPushApi();
  getPushStatus.mockReset().mockResolvedValue({
    ok: true,
    data: {
      supported: true,
      vapid_public_key: "BKey",
      devices: 1,
      preferences: [{ type: "match_won", push_enabled: true }],
    },
  });
});

afterEach(() => {
  removePushApi();
  vi.restoreAllMocks();
});

describe("useWebPush", () => {
  it("is available on the web surface once the server has a key", async () => {
    const { result } = renderHook(() => useWebPush(), { wrapper });
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(result.current.preferences).toEqual([
      { type: "match_won", pushEnabled: true },
    ]);
  });

  /**
   * Inside a Farcaster client the host owns notifications
   * (`useMiniAppNotifications`), so the browser channel reports unavailable and
   * never asks the server. Two switches both labeled "notify me", one of which
   * does nothing, is worse than one that works.
   */
  it("is off inside a Farcaster host, and asks the server nothing", async () => {
    auth.hostKind = "farcaster";
    const { result } = renderHook(() => useWebPush(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.available).toBe(false);
    expect(getPushStatus).not.toHaveBeenCalled();
  });

  it("is off on a browser with no Push API, and asks the server nothing", async () => {
    removePushApi();
    const { result } = renderHook(() => useWebPush(), { wrapper });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.available).toBe(false);
    expect(result.current.permission).toBe("unsupported");
    expect(getPushStatus).not.toHaveBeenCalled();
  });

  // Signed out there is no account to attach a subscription to, and the
  // endpoint 401s.
  it("asks the server nothing while signed out", async () => {
    auth.isAuthenticated = false;
    renderHook(() => useWebPush(), { wrapper });
    await waitFor(() => expect(getPushStatus).not.toHaveBeenCalled());
  });

  // The server's own answer is the fourth gate: a deployment with no VAPID key
  // cannot send anything, however capable the browser is.
  it("is off when the deployment has no VAPID key", async () => {
    getPushStatus.mockResolvedValue({
      ok: true,
      data: {
        supported: false,
        vapid_public_key: "",
        devices: 0,
        preferences: [],
      },
    });
    const { result } = renderHook(() => useWebPush(), { wrapper });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.available).toBe(false);
  });

  /**
   * "Is this device on?" is a question only this device can answer. Derived
   * from the account's device count instead, someone with push on their phone
   * opening their laptop is told "notifications are on for this device" and
   * offered a Turn off button that retires nothing.
   */
  describe("per-device subscription state", () => {
    function serverSays(devices: number) {
      getPushStatus.mockResolvedValue({
        ok: true,
        data: {
          supported: true,
          vapid_public_key: "BKey",
          devices,
          preferences: [],
        },
      });
    }

    it("is unsubscribed on a browser with no local subscription, however many other devices exist", async () => {
      serverSays(3);
      localEndpoint = null;
      installPushApi("granted");

      const { result } = renderHook(() => useWebPush(), { wrapper });
      await waitFor(() => expect(result.current.loading).toBe(false));

      expect(result.current.subscribed).toBe(false);
      // All three belong to another browser, so all three are "other".
      expect(result.current.otherDevices).toBe(3);
    });

    it("is subscribed when this browser holds a subscription", async () => {
      serverSays(2);
      localEndpoint = "https://push.example/this-browser";
      installPushApi("granted");

      const { result } = renderHook(() => useWebPush(), { wrapper });
      await waitFor(() => expect(result.current.subscribed).toBe(true));
      // This browser is one of the two the server counts.
      expect(result.current.otherDevices).toBe(1);
    });

    // Permission can be revoked from browser settings while a subscription
    // object lingers. Nothing would be delivered, so nothing may claim it is.
    it("is unsubscribed without permission, even with a local subscription", async () => {
      serverSays(1);
      localEndpoint = "https://push.example/this-browser";
      installPushApi("denied");

      const { result } = renderHook(() => useWebPush(), { wrapper });
      await waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.subscribed).toBe(false);
      expect(result.current.blocked).toBe(true);
    });

    // The counts come from two places, so they can disagree: a row pruned
    // server-side after a 410 leaves devices=0 with a live local subscription.
    // "-1 other devices" must never reach the copy.
    it("never reports a negative number of other devices", async () => {
      serverSays(0);
      localEndpoint = "https://push.example/this-browser";
      installPushApi("granted");

      const { result } = renderHook(() => useWebPush(), { wrapper });
      await waitFor(() => expect(result.current.subscribed).toBe(true));
      expect(result.current.otherDevices).toBe(0);
    });
  });

  // The permission prompt runs before any request. A `busy` that tracks only
  // the request leaves "Turn on" unchanged while the prompt is open.
  it("is busy while the permission prompt is open", async () => {
    let answer: (permission: NotificationPermission) => void = () => {};
    vi.stubGlobal("Notification", {
      permission: "default",
      requestPermission: () =>
        new Promise<NotificationPermission>((resolve) => {
          answer = resolve;
        }),
    });
    const { result } = renderHook(() => useWebPush(), { wrapper });
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(result.current.busy).toBe(false);

    let enabled: Promise<boolean> = Promise.resolve(false);
    act(() => {
      enabled = result.current.enable();
    });
    await waitFor(() => expect(result.current.busy).toBe(true));

    await act(async () => {
      answer("default");
      await enabled;
    });
    expect(result.current.busy).toBe(false);
  });
});
