import {
  type FundingStore,
  type FundJoinStore,
  isResumable,
  type JoinStore,
  memoryFundingStore,
  type PersistedFunding,
  type PersistedFundJoin,
  type PersistedJoin,
} from "@leaguefun/core";

/**
 * localStorage-backed `JoinStore` — the DOM half of the resumable join flow.
 * `packages/core` defines the interface and owns the policy (what is
 * resumable, for how long); this file only reads and writes bytes. A parse
 * failure degrades to "no pending join", never a throw inside a render.
 */

const PREFIX = "leaguefun.join.";
/** Outside `PREFIX`, so `list()` never reads a funding record as a join. */
const FUNDING_PREFIX = "leaguefun.fund.";
const FUND_JOIN_PREFIX = "leaguefun.fundjoin.";

function isPersistedFundJoin(value: unknown): value is PersistedFundJoin {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<PersistedFundJoin>;
  return (
    typeof record.leagueId === "string" &&
    typeof record.from === "string" &&
    typeof record.amount === "string" &&
    /^\d+$/.test(record.amount) &&
    typeof record.savedAt === "number" &&
    typeof record.team === "object" &&
    record.team !== null &&
    typeof record.team.captain === "string" &&
    Array.isArray(record.team.players)
  );
}

function isPersistedFunding(value: unknown): value is PersistedFunding {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const common =
    typeof record.leagueId === "string" &&
    typeof record.from === "string" &&
    typeof record.to === "string" &&
    typeof record.value === "string" &&
    typeof record.validBefore === "string" &&
    typeof record.landed === "boolean" &&
    (record.hash === null || typeof record.hash === "string") &&
    typeof record.savedAt === "number";
  // A transfer record dropped here would let a reload send a second transfer.
  if (record.kind === "transfer") return common;
  return (
    common &&
    typeof record.validAfter === "string" &&
    typeof record.nonce === "string" &&
    typeof record.signature === "string"
  );
}

function isPersistedJoin(value: unknown): value is PersistedJoin {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<PersistedJoin>;
  return (
    typeof record.leagueId === "string" &&
    typeof record.walletAddress === "string" &&
    typeof record.savedAt === "number" &&
    typeof record.step === "string" &&
    typeof record.voucher === "object" &&
    record.voucher !== null
  );
}

/**
 * Storage throws in Safari private mode, over quota, and in a webview with
 * storage disabled. A join that cannot be persisted must still be attemptable,
 * so every access is guarded.
 */
function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readKey<T>(key: string, valid: (value: unknown) => value is T) {
  const storage = safeStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return valid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** False when the record did not reach storage. */
function writeKey(key: string, value: unknown): boolean {
  const storage = safeStorage();
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Quota or private mode: the record cannot survive a reload.
    return false;
  }
}

function removeKey(key: string): void {
  try {
    safeStorage()?.removeItem(key);
  } catch {
    // Nothing useful to do.
  }
}

const fundJoinKey = (did: string, leagueId: string) =>
  `${FUND_JOIN_PREFIX}${did}:${leagueId}`;
const fundingKey = (did: string, leagueId: string) =>
  `${FUNDING_PREFIX}${did}:${leagueId}`;

/** Remove each key under `prefix` whose stored value `drop` accepts. */
function removeWhere(prefix: string, drop: (raw: string | null) => boolean) {
  const storage = safeStorage();
  if (!storage) return;
  try {
    const keys = Array.from({ length: storage.length }, (_, i) =>
      storage.key(i),
    );
    for (const key of keys) {
      if (key?.startsWith(prefix) && drop(storage.getItem(key))) {
        storage.removeItem(key);
      }
    }
  } catch {
    // Nothing useful to do.
  }
}

function isLanded(raw: string | null): boolean {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return isPersistedFunding(parsed) && parsed.landed;
  } catch {
    return false;
  }
}

/**
 * The signed authorizations of one account's joins. Keyed by account, so
 * another account on this browser never settles or reports them.
 */
export function joinFundingStore(did: string): FundingStore {
  return {
    readFunding: (leagueId) =>
      readKey(fundingKey(did, leagueId), isPersistedFunding),
    writeFunding: (record) =>
      writeKey(fundingKey(did, record.leagueId), record),
    clearFunding: (leagueId) => removeKey(fundingKey(did, leagueId)),
  };
}

const joinKey = (did: string, leagueId: string) =>
  `${PREFIX}${did}:${leagueId}`;

/** At apply or later the fee may have moved, so the record must survive. */
function pastApply(record: PersistedJoin): boolean {
  return record.step === "apply" || record.step === "confirm";
}

/**
 * Join records under `leaguefun.join.<leagueId>`, with no account in the key.
 * Older builds wrote them and browsers still hold them. Every key this build
 * writes starts with a DID.
 *
 * `wallet` must be a wallet of this account; the caller checks. A record that
 * nothing can parse is deleted. Otherwise only a record of that wallet is
 * touched: a voucher binds one wallet, so any other record belongs to another
 * account. A record at apply or later moves under this
 * account and is never deleted. An earlier one moves while it can resume and
 * is deleted after that.
 */
export function adoptLegacyJoins(
  did: string,
  wallet: `0x${string}`,
  nowMs: number = Date.now(),
): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    const legacy = Array.from({ length: storage.length }, (_, i) =>
      storage.key(i),
    ).filter(
      (key): key is string =>
        key?.startsWith(PREFIX) === true &&
        !key.slice(PREFIX.length).startsWith("did:"),
    );
    for (const key of legacy) {
      const record = readKey(key, isPersistedJoin);
      if (!record) {
        // Nothing can read it, so it belongs to no one.
        storage.removeItem(key);
        continue;
      }
      if (record.walletAddress.toLowerCase() !== wallet.toLowerCase()) {
        continue;
      }
      const target = joinKey(did, record.leagueId);
      if (!pastApply(record) && !isResumable(record, nowMs)) {
        storage.removeItem(key);
        continue;
      }
      if (readKey(target, isPersistedJoin)) {
        // The account's own record is newer. A past-apply one still stays.
        if (!pastApply(record)) storage.removeItem(key);
        continue;
      }
      writeKey(target, record);
      // A failed write must not lose the record.
      if (readKey(target, isPersistedJoin)) storage.removeItem(key);
    }
  } catch {
    // Nothing useful to do: the next visit tries again.
  }
}

function isPastApply(raw: string | null): boolean {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return isPersistedJoin(parsed) && pastApply(parsed);
  } catch {
    return false;
  }
}

/**
 * One account's in-flight joins. Keyed by account, so another account on
 * this browser never resumes a voucher signed for someone else's wallet.
 */
export function joinRecords(did: string): JoinStore {
  return {
    read: (leagueId) => readKey(joinKey(did, leagueId), isPersistedJoin),
    // Quota or private mode: the join still works, it only cannot resume.
    write: (record) => writeKey(joinKey(did, record.leagueId), record),
    clear: (leagueId) => removeKey(joinKey(did, leagueId)),
    list() {
      const storage = safeStorage();
      if (!storage) return [];
      const prefix = joinKey(did, "");
      const records: PersistedJoin[] = [];
      try {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (!key?.startsWith(prefix)) continue;
          const parsed: unknown = JSON.parse(storage.getItem(key) ?? "null");
          if (isPersistedJoin(parsed)) records.push(parsed);
        }
      } catch {
        return records;
      }
      return records;
    },
  };
}

export const joinStore: FundJoinStore = {
  readFundJoin: (did, leagueId) =>
    readKey(fundJoinKey(did, leagueId), isPersistedFundJoin),
  writeFundJoin: (did, record) =>
    writeKey(fundJoinKey(did, record.leagueId), record),
  clearFundJoin: (did, leagueId) => removeKey(fundJoinKey(did, leagueId)),
  clearFundJoins(did) {
    removeWhere(fundJoinKey(did, ""), () => true);
    // A join at apply or later, and an authorization that has not landed,
    // stay: money may have moved, and the next run must settle it first.
    removeWhere(joinKey(did, ""), (raw) => !isPastApply(raw));
    removeWhere(fundingKey(did, ""), isLanded);
  },
};

const PAY_PREFIX = "leaguefun.pay.";
const payMemory = memoryFundingStore();

/**
 * Signed authorizations of one account's payments outside a join, by
 * `payFundingKey`. A key of another account reads as nothing and refuses a
 * write. Memory backs storage: a failed write must not let a retry in the
 * same session sign a second one.
 */
export function payFundingStore(did: string): FundingStore {
  const owned = (key: string) => key.startsWith(`${did}:`);
  return {
    readFunding: (key) =>
      owned(key)
        ? (readKey(PAY_PREFIX + key, isPersistedFunding) ??
          payMemory.readFunding(key))
        : null,
    writeFunding: (record) => {
      if (!owned(record.leagueId)) {
        throw new Error("A payment record must belong to this account.");
      }
      payMemory.writeFunding(record);
      writeKey(PAY_PREFIX + record.leagueId, record);
    },
    clearFunding: (key) => {
      if (!owned(key)) return;
      payMemory.clearFunding(key);
      removeKey(PAY_PREFIX + key);
    },
  };
}

const SOLANA_PAY_PREFIX = "leaguefun.solpay.";

function isBlockRecord(value: unknown): value is { until: number } {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { until?: unknown }).until === "number"
  );
}

const solanaPayMemory = new Map<string, number>();

/**
 * When a Solana "Pay from your wallet" block ends, by `${did}:${wallet}`. It
 * is in storage so a reload or another tab sees it (docs/DECISIONS.md,
 * 2026-12-08, Solana "Pay from your wallet", #7). Memory backs storage: a
 * failed write must not let this tab send a second transfer.
 */
export const solanaPayBlockStore = {
  read: (key: string): number | null => {
    const stored =
      readKey(SOLANA_PAY_PREFIX + key, isBlockRecord)?.until ?? null;
    const held = solanaPayMemory.get(key) ?? null;
    if (stored === null) return held;
    return held === null ? stored : Math.max(stored, held);
  },
  /** False when only this tab holds the block: other tabs cannot see it. */
  write: (key: string, until: number): boolean => {
    solanaPayMemory.set(key, until);
    return writeKey(SOLANA_PAY_PREFIX + key, { until });
  },
  clear: (key: string): void => {
    solanaPayMemory.delete(key);
    removeKey(SOLANA_PAY_PREFIX + key);
  },
  /** The `storage` event's key for a record, to re-read on another tab's write. */
  owns: (storageKey: string | null): boolean =>
    storageKey === null || storageKey.startsWith(SOLANA_PAY_PREFIX),
  /** Tests only: forget the memory copy, as a reload does. */
  forgetMemoryForTests: (): void => solanaPayMemory.clear(),
};
