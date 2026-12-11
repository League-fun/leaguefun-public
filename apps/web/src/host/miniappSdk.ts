import { sdk } from "@farcaster/miniapp-sdk";
import { resolveHostChains } from "@leaguefun/core";

/**
 * The only module in the app that imports the Farcaster SDK, reached
 * exclusively through a dynamic import (see `./miniapp.ts`).
 * `src/host/miniapp.test.ts` fails the build if that stops being true.
 *
 * A static import on the entry's path would put the SDK and its
 * WebSocket/JSON-RPC closure into the first-paint waterfall for every visitor
 * of the public dashboard.
 *
 * Every wrapper here is typed and never throws. The host is a different
 * process behind postMessage, so any call can hang or reject because the
 * client is older than the method. Callers get `null` or `false`.
 */

/** What the host reports about the chrome it draws around us, in CSS px. */
export interface SafeAreaInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

const ZERO_INSETS: SafeAreaInsets = {
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
};

/**
 * Ask the host whether this page is really inside a mini app.
 *
 * The SDK's own short-circuit (`!window.ReactNativeWebView && window ===
 * window.parent`) makes this instant outside an embed, and it races a 1s
 * timeout inside one, so the boot path can await it without a hang.
 * `./miniapp.ts` caches the promise; never call this twice.
 */
export function probeMiniApp(): Promise<boolean> {
  return sdk.isInMiniApp().catch(() => false);
}

/**
 * Dismiss the host's splash screen. Without this the mini app hangs on the
 * splash forever. The caller (`./miniapp.ts`) enforces idempotence.
 */
export function signalReady(): Promise<void> {
  return sdk.actions.ready().catch((error: unknown) => {
    console.error("[miniapp] sdk.actions.ready() failed", error);
  });
}

/**
 * The chain ids the host wallet can sign on, as numbers.
 *
 * A host with no `getChains()` is an older client, not an unknown one, so
 * `resolveHostChains` substitutes Base mainnet: every Farcaster client wallet
 * signs there and none on a testnet. An unparsable answer yields an empty
 * list, which reads as no chains and disables signing.
 */
export function readHostChains(): Promise<number[]> {
  return sdk.getChains().then(
    (chains) => resolveHostChains(chains as string[]),
    () => resolveHostChains(null),
  );
}

/** Safe-area insets from the host, or zeros when it does not report them. */
export async function readSafeAreaInsets(): Promise<SafeAreaInsets> {
  try {
    const context = (await sdk.context) as
      | { client?: { safeAreaInsets?: Partial<SafeAreaInsets> } }
      | undefined;
    const insets = context?.client?.safeAreaInsets;
    if (!insets) return ZERO_INSETS;
    return {
      top: finite(insets.top),
      bottom: finite(insets.bottom),
      left: finite(insets.left),
      right: finite(insets.right),
    };
  } catch (error) {
    console.warn("[miniapp] could not read sdk.context", error);
    return ZERO_INSETS;
  }
}

/**
 * The host's Sign In With Farcaster handshake. The nonce comes from Privy, so
 * the signature is exchangeable for a Privy session, which is how the mini app
 * lands on the player's existing DID rather than a new one.
 */
export function hostSignIn(
  nonce: string,
): Promise<{ message: string; signature: string }> {
  return sdk.actions.signIn({ nonce });
}

/**
 * Whether the player has this mini app in their client, and whether that
 * client may notify them.
 *
 * The two are independent. Adding the app mints a notification token; the
 * player can then turn notifications off without removing the app, and the
 * client reports that by dropping `notificationDetails` while `added` stays
 * true. One boolean would tell a muted player to add an app they already have.
 */
export interface MiniAppStatus {
  added: boolean;
  notificationsEnabled: boolean;
}

/**
 * How a host that will not answer is treated. `false` both ways costs at worst
 * a wasted tap on "Get notified"; the reverse silently removes the only
 * re-engagement channel there is.
 */
const UNKNOWN_STATUS: MiniAppStatus = {
  added: false,
  notificationsEnabled: false,
};

export async function readMiniAppStatus(): Promise<MiniAppStatus> {
  try {
    const context = (await sdk.context) as
      | { client?: { added?: boolean; notificationDetails?: unknown } }
      | undefined;
    const client = context?.client;
    if (!client) return UNKNOWN_STATUS;
    return {
      added: client.added === true,
      // The token is the host's business. Its presence is the whole signal.
      notificationsEnabled: Boolean(client.notificationDetails),
    };
  } catch (error) {
    console.warn("[miniapp] could not read add/notification state", error);
    return UNKNOWN_STATUS;
  }
}

/**
 * The outcome of asking the host to add this app. Four cases, because the UI
 * must say something different about each.
 *
 *  - `added` — a token is minted and the webhook has fired.
 *  - `rejected` — the player said no. Never ask again unprompted.
 *  - `invalid_manifest` — this domain's `accountAssociation` is missing or
 *    signed for a different host. A deployment bug, so log it loudly.
 *  - `unavailable` — an older client with no `addMiniApp`, or a transport
 *    failure. Not the player's problem; show nothing.
 */
export type AddMiniAppOutcome =
  | "added"
  | "rejected"
  | "invalid_manifest"
  | "unavailable";

export async function hostAddMiniApp(): Promise<AddMiniAppOutcome> {
  try {
    await sdk.actions.addMiniApp();
    return "added";
  } catch (error) {
    // The SDK's error classes set `name`. Match on it, not on message prose,
    // which changes between SDK releases.
    const name = error instanceof Error ? error.name : "";
    if (name === "AddMiniApp.RejectedByUser") return "rejected";
    if (name === "AddMiniApp.InvalidDomainManifest") {
      console.error(
        "[miniapp] the host refused to add League.fun: this domain's farcaster.json " +
          "accountAssociation is missing or signed for a different domain.",
        error,
      );
      return "invalid_manifest";
    }
    console.warn("[miniapp] addMiniApp is unavailable on this client", error);
    return "unavailable";
  }
}

/** A change the host reports after the initial `sdk.context` read. */
export type MiniAppStatusEvent =
  | { kind: "added"; notificationsEnabled: boolean }
  | { kind: "removed" }
  | { kind: "notifications"; enabled: boolean };

/**
 * Subscribe to the host's add and notification events.
 *
 * `sdk.context` resolves once per page load and never updates, so without this
 * the app keeps offering "Get notified" for the rest of a session in which the
 * player just enabled it. Only the client can know.
 *
 * Each event is a delta rather than a whole status, because that is what the
 * host sends: `notificationsDisabled` says nothing about whether the app is
 * still added, and inventing an answer would be a second, wrong copy of state
 * the caller already holds.
 */
export function subscribeMiniAppStatus(
  listener: (event: MiniAppStatusEvent) => void,
): () => void {
  const onAdded = (payload: { notificationDetails?: unknown }) =>
    listener({
      kind: "added",
      notificationsEnabled: Boolean(payload?.notificationDetails),
    });
  const onRemoved = () => listener({ kind: "removed" });
  const onEnabled = () => listener({ kind: "notifications", enabled: true });
  const onDisabled = () => listener({ kind: "notifications", enabled: false });

  try {
    sdk.on("miniAppAdded", onAdded);
    sdk.on("miniAppRemoved", onRemoved);
    sdk.on("notificationsEnabled", onEnabled);
    sdk.on("notificationsDisabled", onDisabled);
  } catch (error) {
    // An older client with no emitter. The initial context read is still
    // correct; it will not change during this session.
    console.warn("[miniapp] host does not emit add/notification events", error);
    return () => {};
  }

  return () => {
    try {
      sdk.off("miniAppAdded", onAdded);
      sdk.off("miniAppRemoved", onRemoved);
      sdk.off("notificationsEnabled", onEnabled);
      sdk.off("notificationsDisabled", onDisabled);
    } catch {
      // Nothing useful to do; the listeners die with the page.
    }
  };
}

/**
 * `window.open` and new tabs are unreliable inside mini app WebViews, so the
 * host has to do the opening. Rejects when the host refuses, so a caller that
 * depends on the page opening can say so.
 */
export function hostOpenUrl(url: string): Promise<void> {
  return sdk.actions.openUrl(url);
}

function finite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}
