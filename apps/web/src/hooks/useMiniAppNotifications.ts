import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import {
  type AddMiniAppOutcome,
  addMiniAppThroughHost,
  type MiniAppStatus,
  readMiniAppStatusThroughHost,
  subscribeMiniAppStatusThroughHost,
} from "../host/miniapp";
import { miniappPromptStore } from "../lib/miniappPromptStore";

/**
 * The client half of Farcaster notifications.
 *
 * The token that makes them possible is minted by the CLIENT when the player
 * adds the mini app, so this asks once and then stays out of the way.
 *
 * Three states, because the right thing to say differs for each:
 *
 *  - not added → the player has no token. Offer to add.
 *  - added, notifications off → they muted us. Adding again does nothing; only
 *    their client's own settings can undo it, so the UI must say so rather
 *    than offer a button that cannot work.
 *  - added, notifications on → nothing to do.
 *
 * `sdk.context` resolves once per page load and never updates, which is why the
 * subscription matters: without it the app keeps offering "Get notified" in the
 * sheet the player just used to enable it.
 *
 * The status is state owned by the host, so it lives in TanStack Query
 * (invariant 4). The one `useEffect` is the subscription, which the invariant
 * allows.
 */

const NOT_IN_HOST: MiniAppStatus = {
  added: false,
  notificationsEnabled: false,
};

export interface MiniAppNotifications {
  /** True only inside a real Farcaster host. Everything else is inert. */
  available: boolean;
  status: MiniAppStatus;
  /** The host has not answered yet — render nothing rather than guessing. */
  loading: boolean;
  /**
   * Whether the OPPORTUNISTIC prompt should appear right now: in a host, not
   * already added, and not previously declined.
   */
  shouldPrompt: boolean;
  /** The last attempt's result, for the copy that follows it. */
  outcome: AddMiniAppOutcome | null;
  adding: boolean;
  add: () => void;
  /** "No thanks" — silences the opportunistic prompt for good. */
  decline: () => void;
}

const miniAppStatusKey = ["miniapp", "status"] as const;

export function useMiniAppNotifications(): MiniAppNotifications {
  // Through `useAuth`, not `useHost`: one answer to "which surface am I on?"
  // per page, shared with every other consumer on it.
  const { host } = useAuth();
  const queryClient = useQueryClient();
  const inHost = host.kind === "farcaster";
  const [declined, setDeclined] = useState(() =>
    miniappPromptStore.hasDeclined(),
  );

  const status = useQuery({
    queryKey: miniAppStatusKey,
    queryFn: readMiniAppStatusThroughHost,
    // The host answers once and pushes changes through the subscription below;
    // re-asking re-reads the same resolved promise.
    staleTime: Number.POSITIVE_INFINITY,
    enabled: inHost,
    retry: false,
  });

  /**
   * The host sends deltas, not snapshots: `notificationsDisabled` says nothing
   * about whether the app is still added, so merging is the only correct move.
   */
  useEffect(() => {
    if (!inHost) return;
    return subscribeMiniAppStatusThroughHost((event) => {
      queryClient.setQueryData<MiniAppStatus>(
        miniAppStatusKey,
        (current = NOT_IN_HOST) => {
          switch (event.kind) {
            case "added":
              return {
                added: true,
                notificationsEnabled: event.notificationsEnabled,
              };
            case "removed":
              return { added: false, notificationsEnabled: false };
            case "notifications":
              return { ...current, notificationsEnabled: event.enabled };
          }
        },
      );
    });
  }, [inHost, queryClient]);

  const add = useMutation({
    mutationFn: addMiniAppThroughHost,
    onSuccess: (outcome) => {
      if (outcome === "added") {
        // Optimistic only in the direction the host has already confirmed.
        queryClient.setQueryData<MiniAppStatus>(miniAppStatusKey, {
          added: true,
          notificationsEnabled: true,
        });
        return;
      }
      // Any answer but "added" is a refusal. `unavailable` counts too: an old
      // client will not grow the action mid-session.
      miniappPromptStore.markDeclined();
      setDeclined(true);
    },
  });

  const decline = useCallback(() => {
    miniappPromptStore.markDeclined();
    setDeclined(true);
  }, []);

  const { mutate } = add;
  const requestAdd = useCallback(() => mutate(), [mutate]);

  const current = status.data ?? NOT_IN_HOST;

  return {
    available: inHost,
    status: current,
    loading: inHost && status.isPending,
    /**
     * `!add.isPending` is deliberately absent. Tapping "Notify me" opens the
     * client's own sheet, which takes seconds to read and act on; hiding the
     * card for that time makes the tap look like a dismissal. The card stays,
     * says "Adding…", and is removed only by an ANSWER.
     */
    shouldPrompt: inHost && !status.isPending && !current.added && !declined,
    outcome: add.data ?? null,
    adding: add.isPending,
    add: requestAdd,
    decline,
  };
}
