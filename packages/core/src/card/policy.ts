import { CardError, type CardResult, cardNetwork } from "./types.ts";

/** Whether a new purchase can open for this wallet. */
export function cardOpenFor(
  config: { enabled: boolean; solana: boolean } | undefined,
  wallet: string,
): boolean {
  if (config === undefined) return false;
  return cardNetwork(wallet) === "solana" ? config.solana : config.enabled;
}

/**
 * How often to read a pending purchase. Card payment and delivery take
 * minutes, so polling backs off and stops after about 72 minutes.
 */
export function cardPollInterval(
  result: CardResult | null | undefined,
  updates: number,
): number | false {
  if (result?.kind !== "pending") return false;
  if (updates < 24) return 5_000;
  if (updates < 64) return 15_000;
  if (updates < 124) return 60_000;
  return false;
}

export interface CardPanelState {
  result: CardResult | null | undefined;
  error: unknown;
  hasAttempt: boolean;
  /** What reading the saved attempt threw, if anything. */
  storageError: CardError | null;
  locksAvailable: boolean;
  chainSupported: boolean;
  enabled: boolean;
}

export interface CardActions {
  start: boolean;
  check: boolean;
  startAnother: boolean;
  discard: boolean;
}

/** Which purchase actions the panel offers. */
export function cardActions(state: CardPanelState): CardActions {
  const usable =
    state.storageError === null && state.locksAvailable && state.chainSupported;
  const unsupported =
    state.error instanceof CardError &&
    state.error.code === "unsupported_customer";
  const kind = state.result?.kind;
  const terminal = kind === "complete" || kind === "failed";
  const startAnother = terminal && state.enabled && usable && !unsupported;
  return {
    start:
      usable &&
      !unsupported &&
      !terminal &&
      kind !== "pending" &&
      state.enabled,
    check: usable && state.hasAttempt,
    startAnother,
    // The exit from every state that the provider cannot end.
    discard:
      state.locksAvailable &&
      !startAnother &&
      (state.hasAttempt || state.storageError?.code === "corrupt_attempt"),
  };
}
