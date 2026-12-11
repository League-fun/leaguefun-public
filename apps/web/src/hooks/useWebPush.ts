import {
  type NotificationType,
  pushStatusQuery,
  setNotificationPreferenceMutation,
  subscribePushMutation,
  unsubscribePushMutation,
} from "@leaguefun/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import {
  currentPushEndpoint,
  isPushSupported,
  type PushPermission,
  pushPermission,
  requestPushPermission,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
} from "../lib/webPush";

/**
 * Web Push, as one hook.
 *
 * Whether a user can be notified is FOUR independent facts, and each has a
 * different remedy:
 *
 *  1. Does the deployment have a VAPID key? (server — `status.supported`)
 *  2. Can this browser do push at all? (`isPushSupported`; false in mobile
 *     Safari until the app is installed to the home screen)
 *  3. Has the user granted permission? (`granted` / `denied` / `default`)
 *  4. Is THIS browser registered with the server? (`status.devices`, plus the
 *     local subscription)
 *
 * One switch for all four tells someone to "enable notifications" when they
 * need to install the app, or offers a button that resolves instantly and
 * changes nothing because permission is permanently denied. So they stay
 * separate all the way to the component, which chooses the copy.
 *
 * Separate from `useMiniAppNotifications`, which manages permission inside a
 * Farcaster host where the client mints the token. This is the browser's own
 * Push API, and each surface has to be turned on where it lives.
 */

export interface WebPushState {
  /** The deployment has a VAPID key AND this browser implements Push. */
  available: boolean;
  /** True while the server's answer is still outstanding. */
  loading: boolean;
  permission: PushPermission;
  /**
   * Permission is `denied`. Split out because the page cannot fix it: only
   * browser settings undo it, so the UI must say so rather than offer a button.
   */
  blocked: boolean;
  /**
   * THIS browser holds a live push subscription. Never derived from the
   * account's device count: someone with push on their phone opening their
   * laptop would be told "notifications are on for this device" and offered a
   * Turn off button that retires nothing.
   */
  subscribed: boolean;
  /** How many browsers this ACCOUNT has registered, this one included. */
  devices: number;
  /** Registered browsers OTHER than this one — for the "and N others" copy. */
  otherDevices: number;
  /** Every type, with the user's setting resolved against the default. */
  preferences: { type: NotificationType; pushEnabled: boolean }[];
  /**
   * `enable` or `disable` is running, from the permission prompt to the
   * refetch that updates `subscribed`.
   */
  busy: boolean;
  /** Set when the last enable attempt failed for a reason worth showing. */
  error: string | null;
  /** Prompt (if needed) and register. MUST be called from a user gesture. */
  enable: () => Promise<boolean>;
  /** Retire this browser. */
  disable: () => Promise<void>;
  setPreference: (type: NotificationType, pushEnabled: boolean) => void;
}

/**
 * Keyed by permission because revoking it drops the subscription: the answer
 * differs per permission state, so they must not share a cache slot.
 */
function localEndpointKey(permission: PushPermission) {
  return ["push", "local-endpoint", permission] as const;
}

export function useWebPush(): WebPushState {
  const { isAuthenticated, host } = useAuth();
  const queryClient = useQueryClient();

  /**
   * Inside a Farcaster client this channel is OFF, so it cannot compete with
   * the host's. There the client mints the token when the player adds the mini
   * app (`useMiniAppNotifications`), and the browser's own permission prompt is
   * blocked by the iframe's permissions policy anyway. The same player in a
   * normal tab gets the browser channel there — subscriptions are per-browser,
   * so the two never collide.
   */
  const inMiniAppHost = host.kind === "farcaster";

  // The browser's capability and permission are SYNCHRONOUS reads of a global,
  // so they are plain state, seeded once and updated by the actions below.
  // TanStack Query would model a getter as a fetch (invariant 4 is about
  // SERVER state).
  const [permission, setPermission] = useState<PushPermission>(() =>
    pushPermission(),
  );
  const [error, setError] = useState<string | null>(null);

  const supportedHere = isPushSupported() && !inMiniAppHost;
  const status = useQuery(
    pushStatusQuery(apiClient, { enabled: isAuthenticated && supportedHere }),
  );

  /**
   * Does THIS browser hold a subscription? An async read of the service
   * worker's registration, and async state the actions below invalidate, so it
   * lives in TanStack Query rather than hand-rolled state.
   */
  const localSubscription = useQuery({
    queryKey: localEndpointKey(permission),
    queryFn: currentPushEndpoint,
    enabled: supportedHere && permission === "granted",
    staleTime: 0,
    retry: false,
  });
  const refreshLocalSubscription = useCallback(
    () =>
      queryClient.invalidateQueries({
        queryKey: ["push", "local-endpoint"],
      }),
    [queryClient],
  );

  /**
   * True for the whole of `enable` or `disable`, not only while the server
   * request runs. The permission prompt and the browser's push registration
   * come first and can take seconds. A button that does not change during them
   * looks broken.
   */
  const [acting, setActing] = useState(false);

  const subscribe = useMutation(subscribePushMutation(apiClient, queryClient));
  const unsubscribe = useMutation(
    unsubscribePushMutation(apiClient, queryClient),
  );
  const preference = useMutation(
    setNotificationPreferenceMutation(apiClient, queryClient),
  );

  const vapidPublicKey = status.data?.vapid_public_key ?? "";
  const serverSupported = status.data?.supported ?? false;
  const devices = status.data?.devices ?? 0;

  const { mutateAsync: postSubscription } = subscribe;
  const enableSteps = useCallback(async (): Promise<boolean> => {
    if (!supportedHere || vapidPublicKey.length === 0) return false;

    // Must stay inside the user gesture that called us: Chrome auto-denies a
    // permission prompt raised from anything else, permanently, with no way
    // for the page to recover it.
    const result = await requestPushPermission();
    setPermission(result);
    if (result !== "granted") {
      if (result === "denied") {
        setError(
          "Notifications are blocked for this site. Turn them back on in your browser settings.",
        );
      }
      return false;
    }

    const subscription = await subscribeBrowserPush(vapidPublicKey);
    if (!subscription) {
      setError("This browser couldn't register for notifications.");
      return false;
    }

    try {
      await postSubscription(subscription);
      // Awaited so `busy` holds until `subscribed` turns true. Otherwise the
      // "Turn on" button shows again for one refetch.
      await refreshLocalSubscription();
      return true;
    } catch (cause) {
      // The browser holds a subscription the server does not know about. Drop
      // it rather than leave a registration nothing will send to, so the next
      // attempt starts clean.
      await unsubscribeBrowserPush().catch(() => undefined);
      void refreshLocalSubscription();
      setError(
        cause instanceof Error
          ? `Couldn't save your notification settings: ${cause.message}`
          : "Couldn't save your notification settings.",
      );
      return false;
    }
  }, [
    postSubscription,
    refreshLocalSubscription,
    supportedHere,
    vapidPublicKey,
  ]);

  const { mutateAsync: deleteSubscription } = unsubscribe;
  const disableSteps = useCallback(async () => {
    // Local first: the reverse order can leave the browser subscribed to a row
    // the server has forgotten, which nothing can clean up.
    const endpoint = await unsubscribeBrowserPush();
    void refreshLocalSubscription();
    if (!endpoint) {
      // Nothing registered locally, but the server row may still exist from a
      // subscription the browser dropped on its own.
      void queryClient.invalidateQueries({
        queryKey: pushStatusQuery(apiClient).queryKey,
      });
      return;
    }
    try {
      await deleteSubscription(endpoint);
    } catch {
      // The local subscription is gone, which is what the user asked for. The
      // stale server row prunes itself on the next send: the push service
      // answers 410 and the dispatcher deletes it.
    }
  }, [deleteSubscription, queryClient, refreshLocalSubscription]);

  const enable = useCallback(async (): Promise<boolean> => {
    setError(null);
    setActing(true);
    try {
      return await enableSteps();
    } finally {
      setActing(false);
    }
  }, [enableSteps]);

  const disable = useCallback(async () => {
    setError(null);
    setActing(true);
    try {
      await disableSteps();
    } finally {
      setActing(false);
    }
  }, [disableSteps]);

  const { mutate: mutatePreference } = preference;
  const setPreference = useCallback(
    (type: NotificationType, pushEnabled: boolean) => {
      mutatePreference({ type, pushEnabled });
    },
    [mutatePreference],
  );

  // "Is this device on?" is a question only this device can answer; the
  // server's device count is a different question.
  const subscribedHere =
    permission === "granted" && (localSubscription.data ?? null) !== null;

  return {
    available: supportedHere && serverSupported,
    // isLoading, NOT isPending: a DISABLED query reports isPending forever in
    // TanStack v5, and the local-subscription query is disabled whenever
    // permission is not granted, which is every first visit. isPending here
    // leaves the settings page on a skeleton that never resolves.
    loading:
      isAuthenticated &&
      supportedHere &&
      (status.isLoading || localSubscription.isLoading),
    permission,
    blocked: permission === "denied",
    subscribed: subscribedHere,
    devices,
    // Subtract THIS browser only when the server can be counting it, and clamp:
    // the two numbers come from different places, so a row pruned server-side
    // after a 410 would otherwise produce "-1 others".
    otherDevices: Math.max(0, subscribedHere ? devices - 1 : devices),
    preferences: (status.data?.preferences ?? []).map((p) => ({
      type: p.type,
      pushEnabled: p.push_enabled,
    })),
    busy: acting,
    error,
    enable,
    disable,
    setPreference,
  };
}
