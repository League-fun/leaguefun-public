import type { CreateStore, PersistedCreate } from "@leaguefun/core";

/**
 * localStorage-backed `CreateStore` — the DOM half of the resumable
 * create-league flow, twin of `joinStore.ts`. `packages/core` owns the policy
 * (what is resumable, for how long); this file only reads and writes bytes.
 * A parse failure degrades to "nothing to resume", never a throw in a render.
 */

const PREFIX = "leaguefun.create.";

function isPersistedCreate(value: unknown): value is PersistedCreate {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<PersistedCreate>;
  return (
    typeof record.pendingLeagueId === "string" &&
    typeof record.name === "string" &&
    typeof record.entryCode === "string" &&
    typeof record.walletAddress === "string" &&
    typeof record.savedAt === "number" &&
    typeof record.step === "string" &&
    typeof record.voucher === "object" &&
    record.voucher !== null
  );
}

/**
 * Storage throws in Safari private mode, over quota, and in a webview with
 * storage disabled. A creation that cannot be persisted must still be
 * attemptable, so every access is guarded.
 */
function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

const recordKey = (did: string, pendingLeagueId: string) =>
  `${PREFIX}${did}:${pendingLeagueId}`;

/**
 * One account's in-flight creations. Keyed by account, so another account on
 * this browser never sees a private league's name or resumes its voucher.
 * Keys with no DID come from older builds. Nothing reads them: their owner is
 * unknown, and they age out of resumability.
 */
export function createRecords(did: string): CreateStore {
  return {
    read(pendingLeagueId) {
      const storage = safeStorage();
      if (!storage) return null;
      try {
        const raw = storage.getItem(recordKey(did, pendingLeagueId));
        if (!raw) return null;
        const parsed: unknown = JSON.parse(raw);
        return isPersistedCreate(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },

    write(record) {
      const storage = safeStorage();
      if (!storage) return;
      try {
        storage.setItem(
          recordKey(did, record.pendingLeagueId),
          JSON.stringify(record),
        );
      } catch {
        // Quota or private mode. The creation still works; it just can't resume.
      }
    },

    clear(pendingLeagueId) {
      const storage = safeStorage();
      if (!storage) return;
      try {
        storage.removeItem(recordKey(did, pendingLeagueId));
      } catch {
        // Nothing useful to do — the record will age out via isCreateResumable.
      }
    },

    list() {
      const storage = safeStorage();
      if (!storage) return [];
      const prefix = recordKey(did, "");
      const records: PersistedCreate[] = [];
      try {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (!key?.startsWith(prefix)) continue;
          const raw = storage.getItem(key);
          if (!raw) continue;
          const parsed: unknown = JSON.parse(raw);
          if (isPersistedCreate(parsed)) records.push(parsed);
        }
      } catch {
        return records;
      }
      return records;
    },
  };
}
