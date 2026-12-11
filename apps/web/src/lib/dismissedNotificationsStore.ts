/**
 * Per-notification "remove": a device-local hide, latched in localStorage.
 * There is no backend delete — `apps/api`'s notifications handler only lists
 * and marks read — so `GET /notifications` keeps serving the row to every
 * surface, and a claimable `league_completed` prize stays reachable from
 * `/rewards` and the league page after its row is gone. `NotificationsPanel`
 * marks the row read alongside a removal, so its read state agrees with the
 * unread badge and the "New"/"Earlier" split.
 *
 * Permanent per device, with undo, rather than a server-side per-account
 * dismiss state; see docs/DECISIONS.md (#61).
 *
 * Keyed per Privy DID, because a shared browser can hold sessions for more
 * than one account and one player's removed ids must not hide rows for the
 * next. `clear` runs on logout.
 *
 * Ids are capped at the `MAX_IDS` most recently dismissed, oldest dropped
 * first: `GET /notifications` has no page limit, so an account that removes
 * rows for months would otherwise grow this list — and the origin's
 * localStorage quota, shared with `joinStore` and `createStore` — without
 * bound. Eviction can resurface a very old removal, which is the cheaper
 * failure.
 *
 * Storage failures degrade to "the row comes back on reload", never to a
 * throw inside a render.
 */

const PREFIX = "leaguefun.notifications.dismissed.";

/** Oldest-dismissed-first eviction once an account passes this many ids. */
const MAX_IDS = 200;

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function key(did: string): string {
  return PREFIX + did;
}

/** Oldest first: the order is load-bearing for the FIFO cap. */
function readIds(did: string): string[] {
  const storage = safeStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(key(did));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

function writeIds(did: string, ids: string[]): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(key(did), JSON.stringify(ids));
  } catch {
    // Quota or private mode: the row stays hidden for this session only.
  }
}

export const dismissedNotificationsStore = {
  /** Every id this account has removed, on this device. */
  list(did: string): ReadonlySet<string> {
    return new Set(readIds(did));
  },

  dismiss(did: string, notificationId: string): void {
    const ids = readIds(did).filter((id) => id !== notificationId);
    ids.push(notificationId);
    // ids[0] is the earliest dismissal: every write only appends.
    while (ids.length > MAX_IDS) ids.shift();
    writeIds(did, ids);
  },

  /** Undo: un-hides one id. The row stays read — there is no unread-again. */
  restore(did: string, notificationId: string): void {
    writeIds(
      did,
      readIds(did).filter((id) => id !== notificationId),
    );
  },

  /** Drops every dismissal for this account, so the next account signed into
   * this browser starts with nothing hidden. */
  clear(did: string): void {
    const storage = safeStorage();
    if (!storage) return;
    try {
      storage.removeItem(key(did));
    } catch {
      // Nothing useful to do.
    }
  },
};
