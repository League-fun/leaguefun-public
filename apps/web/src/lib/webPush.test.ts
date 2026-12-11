import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentPushEndpoint,
  isPushSupported,
  pushPermission,
  requestPushPermission,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
} from "./webPush";

/**
 * The browser half of Web Push.
 *
 * The properties worth testing here are all about NOT lying to the caller:
 * an unsupported browser, a denied permission and an unreachable push service
 * are ordinary answers with different remedies, so none of them may throw and
 * none may be reported as success.
 *
 * The one piece of real logic is the base64url decode. It is the single point
 * where a mistake is completely silent — a wrong applicationServerKey produces
 * a perfectly valid subscription that the server can never sign for, and the
 * only symptom is notifications that never arrive.
 */

/* --------------------------- a fake Push API ------------------------------ */

class FakePushSubscription {
  unsubscribed = false;

  constructor(
    readonly endpoint: string,
    readonly options: { applicationServerKey: ArrayBuffer | null },
    private readonly keys: { p256dh: string; auth: string } | null = {
      p256dh: "BKey",
      auth: "BAuth",
    },
  ) {}

  toJSON() {
    return { endpoint: this.endpoint, keys: this.keys ?? undefined };
  }

  async unsubscribe() {
    this.unsubscribed = true;
    return true;
  }
}

const pushManager = {
  existing: null as FakePushSubscription | null,
  subscribeImpl: null as
    | ((options: {
        applicationServerKey: ArrayBuffer;
      }) => Promise<FakePushSubscription>)
    | null,
  async getSubscription() {
    return pushManager.existing;
  },
  async subscribe(options: {
    userVisibleOnly: boolean;
    applicationServerKey: ArrayBuffer;
  }) {
    if (!options.userVisibleOnly) {
      // Every browser rejects a subscription that could deliver a silent push.
      throw new Error("userVisibleOnly is required");
    }
    if (pushManager.subscribeImpl) return pushManager.subscribeImpl(options);
    const created = new FakePushSubscription("https://push.example/new", {
      applicationServerKey: options.applicationServerKey,
    });
    pushManager.existing = created;
    return created;
  },
};

/** The VAPID public key in the unpadded base64url every generator emits. */
const VAPID_KEY =
  "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";

function installPushApi(permission: NotificationPermission = "granted") {
  vi.stubGlobal("Notification", {
    permission,
    requestPermission: vi.fn(async () => permission),
  });
  Object.defineProperty(window, "PushManager", {
    value: class {},
    configurable: true,
    writable: true,
  });
  Object.defineProperty(navigator, "serviceWorker", {
    value: { ready: Promise.resolve({ pushManager }) },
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

beforeEach(() => {
  pushManager.existing = null;
  pushManager.subscribeImpl = null;
});

afterEach(() => {
  removePushApi();
  vi.restoreAllMocks();
});

/* --------------------------------- tests ---------------------------------- */

describe("capability detection", () => {
  // All three checks matter and none implies another. Missing PushManager is
  // the common one: mobile Safari exposes it only to an INSTALLED home-screen
  // app, so this is the state a large share of real users are in.
  it("reports unsupported when any of the three APIs is missing", () => {
    removePushApi();
    expect(isPushSupported()).toBe(false);
    expect(pushPermission()).toBe("unsupported");
  });

  it("reports supported once all three are present", () => {
    installPushApi("default");
    expect(isPushSupported()).toBe(true);
    expect(pushPermission()).toBe("default");
  });

  it("never throws asking permission on an unsupported browser", async () => {
    removePushApi();
    await expect(requestPushPermission()).resolves.toBe("unsupported");
  });

  // Re-prompting an already-decided origin is at best a no-op and at worst
  // counted against us by the browser's abuse heuristics.
  it("does not re-prompt when permission is already decided", async () => {
    installPushApi("denied");
    await expect(requestPushPermission()).resolves.toBe("denied");
    expect(Notification.requestPermission).not.toHaveBeenCalled();
  });
});

describe("subscribeBrowserPush", () => {
  it("returns the exact shape the API stores", async () => {
    installPushApi("granted");
    const payload = await subscribeBrowserPush(VAPID_KEY);
    expect(payload).toEqual({
      endpoint: "https://push.example/new",
      keys: { p256dh: "BKey", auth: "BAuth" },
    });
  });

  /**
   * The decode is the silent-failure point: the VAPID key is UNPADDED
   * base64url, which `atob` rejects outright, and the `-`/`_` characters
   * decode to different bytes under standard base64. Getting either wrong
   * yields a subscription the server can never sign for.
   */
  it("passes the VAPID key through as its raw 65 bytes", async () => {
    installPushApi("granted");
    let seen: ArrayBuffer | null = null;
    pushManager.subscribeImpl = async (options) => {
      seen = options.applicationServerKey;
      return new FakePushSubscription("https://push.example/new", {
        applicationServerKey: options.applicationServerKey,
      });
    };

    await subscribeBrowserPush(VAPID_KEY);

    expect(seen).not.toBeNull();
    const bytes = new Uint8Array(seen as unknown as ArrayBuffer);
    // An uncompressed P-256 point: 0x04 followed by X and Y.
    expect(bytes.length).toBe(65);
    expect(bytes[0]).toBe(0x04);
  });

  it("reuses an existing subscription created with the same key", async () => {
    installPushApi("granted");
    const key = await keyBytes();
    pushManager.existing = new FakePushSubscription(
      "https://push.example/existing",
      { applicationServerKey: key },
    );
    pushManager.subscribeImpl = async () => {
      throw new Error("must not re-subscribe");
    };

    const payload = await subscribeBrowserPush(VAPID_KEY);
    expect(payload?.endpoint).toBe("https://push.example/existing");
  });

  /**
   * The rotation case. `pushManager.subscribe` REJECTS when called with a
   * different applicationServerKey than the live subscription, so without
   * replacing it the browser would be permanently stuck on a key the server
   * has retired.
   */
  it("replaces a subscription whose key no longer matches", async () => {
    installPushApi("granted");
    const stale = new FakePushSubscription("https://push.example/stale", {
      applicationServerKey: new Uint8Array([9, 9, 9]).buffer,
    });
    pushManager.existing = stale;

    const payload = await subscribeBrowserPush(VAPID_KEY);
    expect(stale.unsubscribed).toBe(true);
    expect(payload?.endpoint).toBe("https://push.example/new");
  });

  it("returns null rather than throwing when the push service refuses", async () => {
    installPushApi("granted");
    pushManager.subscribeImpl = async () => {
      throw new Error("push service unreachable");
    };
    await expect(subscribeBrowserPush(VAPID_KEY)).resolves.toBeNull();
  });

  it("returns null without permission, an empty key, or a malformed key", async () => {
    installPushApi("default");
    await expect(subscribeBrowserPush(VAPID_KEY)).resolves.toBeNull();

    installPushApi("granted");
    await expect(subscribeBrowserPush("")).resolves.toBeNull();
    await expect(
      subscribeBrowserPush("!!! not base64 !!!"),
    ).resolves.toBeNull();
  });

  // A subscription whose keys the browser withheld cannot be encrypted to, so
  // storing it would create a row that fails on every future send.
  it("returns null when the browser withholds the subscription keys", async () => {
    installPushApi("granted");
    pushManager.subscribeImpl = async (options) =>
      new FakePushSubscription(
        "https://push.example/new",
        { applicationServerKey: options.applicationServerKey },
        null,
      );
    await expect(subscribeBrowserPush(VAPID_KEY)).resolves.toBeNull();
  });
});

describe("unsubscribeBrowserPush", () => {
  it("retires the subscription and reports which endpoint went", async () => {
    installPushApi("granted");
    const live = new FakePushSubscription("https://push.example/live", {
      applicationServerKey: null,
    });
    pushManager.existing = live;

    await expect(unsubscribeBrowserPush()).resolves.toBe(
      "https://push.example/live",
    );
    expect(live.unsubscribed).toBe(true);
  });

  it("reports null when there was nothing to retire", async () => {
    installPushApi("granted");
    await expect(unsubscribeBrowserPush()).resolves.toBeNull();
    removePushApi();
    await expect(unsubscribeBrowserPush()).resolves.toBeNull();
  });
});

describe("currentPushEndpoint", () => {
  it("reports the live endpoint, or null", async () => {
    installPushApi("granted");
    await expect(currentPushEndpoint()).resolves.toBeNull();

    pushManager.existing = new FakePushSubscription(
      "https://push.example/live",
      { applicationServerKey: null },
    );
    await expect(currentPushEndpoint()).resolves.toBe(
      "https://push.example/live",
    );
  });
});

/** Decode VAPID_KEY the way the module does, for the reuse test's fixture. */
async function keyBytes(): Promise<ArrayBuffer> {
  installPushApi("granted");
  let captured: ArrayBuffer | null = null;
  pushManager.subscribeImpl = async (options) => {
    captured = options.applicationServerKey;
    return new FakePushSubscription("https://push.example/probe", {
      applicationServerKey: options.applicationServerKey,
    });
  };
  await subscribeBrowserPush(VAPID_KEY);
  pushManager.subscribeImpl = null;
  pushManager.existing = null;
  if (!captured) throw new Error("failed to capture the decoded key");
  return captured;
}
