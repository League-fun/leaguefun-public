import type { PushSubscriptionPayload } from "@leaguefun/core";

/**
 * The browser half of Web Push: capability detection, the permission prompt,
 * and turning a `PushSubscription` into the shape the API stores.
 *
 * Everything here touches DOM globals, which is why it lives in apps/web
 * rather than in `@leaguefun/core`: core compiles without the DOM lib so it
 * can run under Expo, where push is `expo-notifications`. `useWebPush` holds
 * the policy; this holds the platform.
 *
 * Nothing here throws for an ordinary "no". An unsupported browser, a denied
 * permission and a dismissed prompt are normal states with different copy, so
 * they are return values rather than exceptions.
 */

/**
 * Whether this browser can do Web Push at all. All three checks are
 * load-bearing and none implies another:
 *
 *  - `serviceWorker` — Safari on iOS exposes it only to an installed
 *    home-screen app, so a user in mobile Safari cannot subscribe until they
 *    "Add to Home Screen". The commonest false in the wild.
 *  - `PushManager` — the subscription API.
 *  - `Notification` — the display API, present without the other two inside
 *    some in-app webviews, where a permission prompt leads nowhere.
 */
export function isPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** The browser's current answer, or "unsupported" when it cannot be asked. */
export type PushPermission = NotificationPermission | "unsupported";

export function pushPermission(): PushPermission {
  if (!isPushSupported()) return "unsupported";
  return Notification.permission;
}

/**
 * Ask for permission, if it has not already been decided.
 *
 * Must be called from a user gesture. Chrome silently and permanently
 * auto-denies a prompt raised from anything else, with no way to recover it
 * from inside the page, which is why nothing here calls it on mount.
 *
 * "denied" is final from the page's side: only browser settings can undo it,
 * so the UI must say so rather than offering a button that resolves instantly
 * and changes nothing.
 */
export async function requestPushPermission(): Promise<PushPermission> {
  if (!isPushSupported()) return "unsupported";
  if (Notification.permission !== "default") return Notification.permission;
  return Notification.requestPermission();
}

/**
 * Subscribe this browser and return the payload the API stores.
 *
 * Reuses an existing subscription when there is one. `pushManager.subscribe`
 * rejects outright when called with a different applicationServerKey than the
 * live subscription, which is what a VAPID rotation produces, so a
 * subscription whose key no longer matches is unsubscribed and replaced rather
 * than left to fail forever.
 *
 * Returns null when the browser cannot or will not subscribe. Callers treat
 * that as "not subscribed", never as an error to surface.
 */
export async function subscribeBrowserPush(
  vapidPublicKey: string,
): Promise<PushSubscriptionPayload | null> {
  if (!isPushSupported() || Notification.permission !== "granted") return null;
  if (vapidPublicKey.length === 0) return null;

  let applicationServerKey: Uint8Array;
  try {
    applicationServerKey = base64UrlToBytes(vapidPublicKey);
  } catch {
    // A malformed key is a server misconfiguration, and subscribing with it
    // throws a DOMException.
    return null;
  }

  // `ready` resolves once a worker is active. Without awaiting it, a first
  // visit races the registration and `pushManager` is not there yet.
  const registration = await navigator.serviceWorker.ready;

  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    if (sameApplicationServerKey(existing, applicationServerKey)) {
      // Already subscribed with the current key: hand back what the browser
      // has rather than churning it. Reached when a user re-enables from the
      // settings screen on a device whose subscription the server lost.
      return toPayload(existing);
    }
    // The key rotated, or the subscription predates one. Discard it, because
    // subscribing over the top would reject.
    await existing.unsubscribe().catch(() => undefined);
  }

  try {
    const subscription = await registration.pushManager.subscribe({
      // Required by every browser: the platform refuses to create a
      // subscription that could deliver a silent push.
      userVisibleOnly: true,
      applicationServerKey: toBufferSource(applicationServerKey),
    });
    return toPayload(subscription);
  } catch {
    // Push service unreachable, permission revoked between the check and the
    // call, or a browser that reports support and then refuses. All "not
    // subscribed".
    return null;
  }
}

/**
 * Retire this browser's subscription and return the endpoint that was retired,
 * so the caller can tell the server which row to drop. Unsubscribing locally
 * before telling the server is deliberate: the reverse order can leave the
 * browser subscribed to a row the server has forgotten, which nothing will
 * ever send to and nothing can clean up.
 */
export async function unsubscribeBrowserPush(): Promise<string | null> {
  if (!isPushSupported()) return null;

  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return null;

  const endpoint = subscription.endpoint;
  await subscription.unsubscribe().catch(() => undefined);
  return endpoint;
}

/** Bounds the push step of a sign-out, so a slow push service cannot hold it. */
export const RETIRE_PUSH_TIMEOUT_MS = 3_000;

/**
 * Retire this browser's subscription and drop its server row, at sign-out.
 * The row belongs to the departing account, so the next person on this
 * browser would otherwise see that account's notifications.
 *
 * `getRegistration`, not `ready`: `ready` never settles when no service worker
 * is registered, and sign-out must not wait on it. Best effort, and it never
 * throws.
 */
export async function retirePushAtSignOut(
  dropServerRow: (endpoint: string) => Promise<unknown>,
): Promise<void> {
  const retire = async () => {
    if (!isPushSupported()) return;
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return;
    await subscription.unsubscribe().catch(() => undefined);
    await dropServerRow(subscription.endpoint);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      retire(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RETIRE_PUSH_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // A row whose browser unsubscribed prunes itself: the next send gets 410.
  } finally {
    clearTimeout(timer);
  }
}

/** The endpoint this browser is currently subscribed with, if any. */
export async function currentPushEndpoint(): Promise<string | null> {
  if (!isPushSupported()) return null;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  return subscription?.endpoint ?? null;
}

/* --------------------------------- codecs --------------------------------- */

function toPayload(
  subscription: PushSubscription,
): PushSubscriptionPayload | null {
  // toJSON() is the canonical serialization and already produces the shape the
  // API accepts. Reshaping it by hand is how the keys get mis-encoded.
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!p256dh || !auth) return null;
  return { endpoint: subscription.endpoint, keys: { p256dh, auth } };
}

function sameApplicationServerKey(
  subscription: PushSubscription,
  key: Uint8Array,
): boolean {
  const current = subscription.options?.applicationServerKey;
  if (!current) {
    // A subscription created without a key, or a browser that does not report
    // `options`. Treat it as a mismatch: replacing it is cheap, while keeping
    // a subscription we cannot sign for is silent breakage.
    return false;
  }
  const currentBytes = new Uint8Array(current);
  if (currentBytes.length !== key.length) return false;
  return currentBytes.every((byte, index) => byte === key[index]);
}

/**
 * base64url → bytes.
 *
 * `applicationServerKey` must be the raw 65-byte P-256 point. The VAPID key
 * travels as unpadded base64url (`-`/`_`, no `=`), which `atob` does not
 * accept, so both the substitutions and the padding are required. Omitting
 * either throws, or silently produces the wrong key — which shows up only as
 * pushes that never arrive.
 */
function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.padEnd(
    value.length + ((4 - (value.length % 4)) % 4),
    "=",
  );
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Hand the Push API a plain ArrayBuffer. A Uint8Array view is accepted in
 * practice, but its `.buffer` can be larger than the view when it comes from a
 * pool, so slice to the view's own bytes.
 */
function toBufferSource(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}
