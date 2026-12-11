import type { HostAdapter } from "@leaguefun/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "../lib/api";
import { RETIRE_PUSH_TIMEOUT_MS } from "../lib/webPush";
import { signOut } from "./signOut";

/**
 * A push subscription belongs to the account that made it. Sign-out retires
 * it while the token is valid, and never fails or hangs because of it.
 */

const ENDPOINT = "https://push.example/sub-1";
const order: string[] = [];

function host(): HostAdapter {
  return {
    logout: vi.fn(() => {
      order.push("host.logout");
      return Promise.resolve();
    }),
  } as unknown as HostAdapter;
}

function stubPush(getRegistration: () => Promise<unknown>) {
  vi.stubGlobal("PushManager", function PushManager() {});
  vi.stubGlobal("Notification", function Notification() {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration },
  });
}

function registration() {
  return Promise.resolve({
    pushManager: {
      getSubscription: () =>
        Promise.resolve({
          endpoint: ENDPOINT,
          unsubscribe: () => {
            order.push("browser.unsubscribe");
            return Promise.resolve(true);
          },
        }),
    },
  });
}

beforeEach(() => {
  order.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

describe("signOut", () => {
  it("retires the browser subscription and its server row before the host signs out", async () => {
    stubPush(registration);
    const drop = vi
      .spyOn(apiClient, "unsubscribePush")
      .mockImplementation(() => {
        order.push("api.unsubscribePush");
        return Promise.resolve({ ok: true, data: null });
      });
    const adapter = host();

    await signOut("did:privy:a", adapter);

    expect(drop).toHaveBeenCalledWith(ENDPOINT);
    expect(order).toEqual([
      "browser.unsubscribe",
      "api.unsubscribePush",
      "host.logout",
    ]);
  });

  it("still signs out when retiring the subscription fails", async () => {
    stubPush(() => Promise.reject(new Error("SecurityError")));
    const adapter = host();

    await signOut("did:privy:a", adapter);

    expect(adapter.logout).toHaveBeenCalledOnce();
  });

  it("still signs out when the push step never answers", async () => {
    vi.useFakeTimers();
    stubPush(() => new Promise(() => {}));
    const adapter = host();

    const done = signOut("did:privy:a", adapter);
    await vi.advanceTimersByTimeAsync(RETIRE_PUSH_TIMEOUT_MS);
    await done;

    expect(adapter.logout).toHaveBeenCalledOnce();
  });
});
