import { isAddress } from "viem";
import type { ApiClient, ApiResult } from "./api/client.ts";
import {
  apiCardError,
  type CardAttempt,
  type CardContext,
  CardError,
  type CardResult,
  type CardSession,
  type CardStart,
  type CardStore,
  cardAttemptKey,
  cardNetwork,
  identifier,
  sameAddress,
} from "./card/types.ts";
import {
  cardWidget,
  hostedUrl,
  parseAttempt,
  parseSession,
  sessionResult,
  validIdempotencyKey,
} from "./card/validation.ts";
import { isSolanaAddress } from "./chain/solana.ts";
import type { HostAdapter } from "./host/HostAdapter.ts";

export {
  type CardActions,
  cardActions,
  cardOpenFor,
  cardPollInterval,
} from "./card/policy.ts";
export {
  type CardAttempt,
  type CardContext,
  type CardEnvironment,
  CardError,
  type CardErrorCode,
  type CardResult,
  type CardSession,
  type CardStart,
  type CardStore,
  type CardWidget,
  cardAttemptKey,
  cardNetwork,
  cardWalletKey,
  sameAddress as sameCardWallet,
} from "./card/types.ts";

/**
 * True only when `sessionId` names the attempt this browser saved for the
 * player, in either environment. A return URL is a hint anyone can craft.
 */
export function isSavedCardSession(
  store: Pick<CardStore, "getItem">,
  player: Omit<CardContext, "isTestnet">,
  sessionId: string | null,
): boolean {
  if (!identifier(sessionId)) return false;
  return [false, true].some((isTestnet) => {
    const context = { ...player, isTestnet };
    try {
      const raw = store.getItem(cardAttemptKey(context));
      return raw !== null && parseAttempt(raw, context).sessionId === sessionId;
    } catch {
      return false;
    }
  });
}

/**
 * True when this browser holds a card attempt for the player in either
 * environment. The deposit chooser then opens on the card view, where the
 * attempt resumes or shows why it cannot.
 */
export function hasSavedCardAttempt(
  store: Pick<CardStore, "getItem">,
  player: Omit<CardContext, "isTestnet">,
): boolean {
  return [false, true].some((isTestnet) => {
    try {
      return store.getItem(cardAttemptKey({ ...player, isTestnet })) !== null;
    } catch {
      return false;
    }
  });
}

export interface CardFlowOptions extends CardContext {
  api: Pick<ApiClient, "openCardPurchase" | "getCardPurchase">;
  host: HostAdapter;
  store: CardStore;
  randomId(): string;
  isCurrent?: () => boolean;
}
export interface CardFlow {
  readAttempt(): CardAttempt | null;
  start(): Promise<CardStart>;
  refresh(): Promise<CardResult | null>;
  /**
   * Clears the saved attempt once the provider confirms it is final. `force`
   * skips the provider: it forgets the attempt here and cancels nothing there.
   */
  reset(options?: { force?: boolean }): Promise<void>;
  dispose(): void;
}

/** Bounds one card call. The API bounds its own Aurea call at 10 s. */
export const CARD_CALL_TIMEOUT_MS = 20_000;

/** Only League.fun's API talks to Aurea; this flow keeps the saved attempt and its retries safe. */
export function createCardFlow(options: CardFlowOptions): CardFlow {
  const { api, host, store } = options;
  const key = cardAttemptKey(options);
  const solana = cardNetwork(options.wallet) === "solana";
  let disposed = false;

  async function guard(): Promise<void> {
    const [did, wallet] = await Promise.all([
      host.getDid(),
      solana ? host.getSolanaWalletAddress() : host.getActiveWalletAddress(),
    ]);
    if (
      disposed ||
      options.isCurrent?.() === false ||
      did !== options.did ||
      !sameAddress(wallet, options.wallet)
    )
      throw new CardError("account_changed");
  }
  function readAttempt(): CardAttempt | null {
    let raw: string | null;
    try {
      raw = store.getItem(key);
    } catch {
      throw new CardError("storage_unavailable");
    }
    return raw === null ? null : parseAttempt(raw, options);
  }
  function remove(): void {
    try {
      store.removeItem(key);
      if (store.getItem(key) !== null)
        throw new CardError("storage_unavailable");
    } catch {
      throw new CardError("storage_unavailable");
    }
  }
  function save(attempt: CardAttempt): void {
    try {
      const encoded = JSON.stringify(attempt);
      store.setItem(key, encoded);
      if (store.getItem(key) !== encoded)
        throw new CardError("storage_unavailable");
    } catch {
      throw new CardError("storage_unavailable");
    }
  }
  async function call<T>(request: () => Promise<ApiResult<T>>): Promise<T> {
    await guard();
    // The shared client sets no timeout, and a hung call would hold the cross-tab lock.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new CardError("network")),
        CARD_CALL_TIMEOUT_MS,
      );
    });
    const result = await Promise.race([request(), timeout]).finally(() =>
      clearTimeout(timer),
    );
    await guard();
    if (!result.ok) throw apiCardError(result.error, result.status);
    return result.data;
  }
  function newAttempt(): CardAttempt {
    const valid = solana
      ? isSolanaAddress(options.wallet)
      : isAddress(options.wallet) && !/^0x0{40}$/i.test(options.wallet);
    if (!valid) throw new CardError("invalid_response");
    const idempotencyKey = options.randomId();
    if (!validIdempotencyKey(idempotencyKey))
      throw new CardError("invalid_response");
    const attempt: CardAttempt = {
      version: 2,
      did: options.did,
      wallet: options.wallet,
      isTestnet: options.isTestnet,
      idempotencyKey,
    };
    // Aurea can open the session and the answer still be lost. The saved key replays it.
    save(attempt);
    return attempt;
  }
  /** Opens the purchase, or replays it: the same key answers the same session and a fresh link. */
  async function open(
    attempt: CardAttempt,
  ): Promise<{ session: CardSession; url: unknown; widget: unknown }> {
    const value = await call(() =>
      api.openCardPurchase({
        address: options.wallet,
        idempotencyKey: attempt.idempotencyKey,
      }),
    );
    const session = parseSession(value, attempt);
    if (!attempt.sessionId) save({ ...attempt, sessionId: session.id });
    return { session, url: value.hostedUrl, widget: value.widget };
  }
  async function refreshAttempt(attempt: CardAttempt): Promise<CardResult> {
    const sessionId = attempt.sessionId;
    const session = sessionId
      ? parseSession(await call(() => api.getCardPurchase(sessionId)), attempt)
      : (await open(attempt)).session;
    return sessionResult(session);
  }
  async function locked<T>(task: () => Promise<T>): Promise<T> {
    return store.withLock(key, async () => {
      await guard();
      return task();
    });
  }
  return {
    readAttempt,
    start: () =>
      locked(async () => {
        const attempt = readAttempt() ?? newAttempt();
        let opened: Awaited<ReturnType<typeof open>>;
        try {
          opened = await open(attempt);
        } catch (error) {
          // A 409 means Aurea holds this key for another request. Show the saved
          // session rather than invite a discard that would open a second one.
          if (
            attempt.sessionId &&
            error instanceof CardError &&
            error.status === 409
          )
            return {
              result: await refreshAttempt(attempt),
              hostedUrl: null,
              widget: null,
            };
          throw error;
        }
        const { session, url, widget } = opened;
        const result = sessionResult(session);
        if (result.kind !== "payable")
          return { result, hostedUrl: null, widget: null };
        return {
          result,
          hostedUrl: hostedUrl(url),
          widget: cardWidget(widget, options.isTestnet),
        };
      }),
    refresh: () =>
      locked(async () => {
        const attempt = readAttempt();
        return attempt ? refreshAttempt(attempt) : null;
      }),
    reset: (resetOptions) =>
      locked(async () => {
        // Forcing reads nothing: a corrupt value must still be removable.
        if (!resetOptions?.force) {
          const attempt = readAttempt();
          if (!attempt) return;
          const result = await refreshAttempt(attempt);
          if (result.kind !== "failed" && result.kind !== "complete")
            throw new CardError("purchase_open");
          await guard();
        }
        remove();
      }),
    dispose: () => {
      disposed = true;
    },
  };
}
