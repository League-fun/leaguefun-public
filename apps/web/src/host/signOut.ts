import type { HostAdapter } from "@leaguefun/core";
import { apiClient } from "../lib/api";
import { dismissedNotificationsStore } from "../lib/dismissedNotificationsStore";
import { joinStore } from "../lib/joinStore";
import { retirePushAtSignOut } from "../lib/webPush";

/**
 * Sign `did` out of `host`, after removing what this browser holds for that
 * account. Every step runs before `host.logout()`: the DID is still known, and
 * the push row can only be dropped while the access token is valid.
 */
export async function signOut(
  did: string | null,
  host: HostAdapter,
): Promise<void> {
  if (did) {
    dismissedNotificationsStore.clear(did);
    joinStore.clearFundJoins(did);
  }
  await retirePushAtSignOut((endpoint) => apiClient.unsubscribePush(endpoint));
  return host.logout();
}
