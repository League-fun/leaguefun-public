import type {
  PossiblySentStore,
  PossiblySentWithdrawal,
} from "@leaguefun/core";

/**
 * The withdraw that may have broadcast, per account in localStorage. Our
 * wallet signs with no prompt, so a marker lost to a reload lets a second
 * send pay twice.
 */

const PREFIX = "leaguefun.withdraw.sent.";

interface Stored {
  from: `0x${string}`;
  to: `0x${string}`;
  amount: string;
}

function isStored(value: unknown): value is Stored {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<Stored>;
  return (
    typeof record.from === "string" &&
    typeof record.to === "string" &&
    typeof record.amount === "string" &&
    /^\d+$/.test(record.amount)
  );
}

const listeners = new Set<() => void>();
/** `useSyncExternalStore` needs the same object until the bytes change. */
const snapshots = new Map<
  string,
  { raw: string | null; value: PossiblySentWithdrawal | null }
>();
/** Backs storage, so a failed write still blocks a resend in this session. */
const memory = new Map<string, PossiblySentWithdrawal>();

function readRaw(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parse(raw: string | null): PossiblySentWithdrawal | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isStored(parsed)) return null;
    return { ...parsed, amount: BigInt(parsed.amount) };
  } catch {
    return null;
  }
}

/** Also hears a marker that another tab writes, so its review shows it. */
export function subscribePossiblySent(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFIX)) listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function possiblySentStore(did: string): PossiblySentStore {
  const key = PREFIX + did;
  return {
    read() {
      const raw = readRaw(key);
      let snapshot = snapshots.get(key);
      if (!snapshot || snapshot.raw !== raw) {
        snapshot = { raw, value: parse(raw) ?? memory.get(key) ?? null };
        snapshots.set(key, snapshot);
      }
      return snapshot.value;
    },
    write(next) {
      if (next) memory.set(key, next);
      else memory.delete(key);
      try {
        if (next) {
          const stored: Stored = { ...next, amount: next.amount.toString() };
          window.localStorage.setItem(key, JSON.stringify(stored));
        } else {
          window.localStorage.removeItem(key);
        }
      } catch {
        // Quota or private mode: the memory copy holds for this session.
      }
      snapshots.delete(key);
      for (const listener of listeners) listener();
    },
  };
}
