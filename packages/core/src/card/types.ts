import { isAddress } from "viem";

export type CardEnvironment = "production" | "sandbox";
export type CardErrorCode =
  | "unavailable"
  | "unavailable_pair"
  | "unsupported_customer"
  | "invalid_response"
  | "account_changed"
  | "storage_unavailable"
  | "corrupt_attempt"
  | "busy"
  | "open_failed"
  | "network"
  | "authentication"
  | "purchase_open"
  | "provider";

const messages: Record<CardErrorCode, string> = {
  unavailable:
    "Card purchases are not available yet. You can still transfer USDC.",
  unavailable_pair:
    "USDC on this network is not available for card purchases yet. Check again later.",
  unsupported_customer:
    "Card purchases are not available in your region. You can still transfer USDC.",
  invalid_response:
    "The card service returned an unexpected result. Your saved purchase is kept for a safe retry.",
  account_changed: "Your account or wallet changed. Reopen the deposit panel.",
  storage_unavailable:
    "This browser cannot safely save your card purchase. Enable browser storage or use another browser.",
  corrupt_attempt:
    "Your saved card purchase cannot be read. Discard it to start a new purchase.",
  busy: "Another tab is using this card purchase. Finish or close it, then try again.",
  open_failed:
    "The payment page did not open. Try again to open the same purchase.",
  network:
    "The card service could not be reached. Retry to check the same purchase.",
  authentication:
    "Your sign-in expired. Sign in again, then check the same purchase.",
  purchase_open:
    "Your current purchase is still open. Continue it before starting another purchase.",
  provider:
    "The card provider could not complete this step. Retry to check the same purchase.",
};
export class CardError extends Error {
  readonly code: CardErrorCode;
  readonly status: number;
  constructor(code: CardErrorCode, status = 0) {
    super(messages[code]);
    this.name = "CardError";
    this.code = code;
    this.status = status;
  }
}

/** The API's fixed card error codes, as `apps/api/pkg/card/errors.go` names them. */
const apiErrors = new Map<string, CardErrorCode>([
  ["card_unavailable", "unavailable"],
  ["card_off", "unavailable"],
  ["card_signature", "unavailable"],
  ["card_return_url", "unavailable"],
  ["card_customer_ip", "unavailable"],
  ["card_pair_unavailable", "unavailable_pair"],
  ["card_customer_unsupported", "unsupported_customer"],
  ["card_purchase_not_found", "corrupt_attempt"],
  ["card_purchase_conflict", "corrupt_attempt"],
  ["wallet_not_owned", "account_changed"],
]);
export function apiCardError(error: string, status: number): CardError {
  if (status === 0) return new CardError("network");
  if (status === 401) return new CardError("authentication", status);
  return new CardError(apiErrors.get(error) ?? "provider", status);
}

export interface CardContext {
  did: string;
  /** A 0x address on Base, a base58 address on Solana. */
  wallet: string;
  isTestnet: boolean;
}
export interface CardAttempt extends CardContext {
  version: 2;
  idempotencyKey: string;
  sessionId?: string;
}
export interface CardStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /**
   * Serializes tabs sharing this store. Fails closed if locking is unavailable.
   * Rejects with `CardError("busy")` when the wait is too long.
   */
  withLock<T>(key: string, task: () => Promise<T>): Promise<T>;
}
export interface CardSession {
  id: string;
  environment: CardEnvironment;
  /** Unknown future statuses remain pending. */
  status: string;
  address: string;
  amounts: {
    sourceCurrency: string | null;
    /** Fiat text in `sourceCurrency`. Not USDC. */
    sourceAmount: string | null;
    /** Atomic USDC. */
    destinationAmount: bigint | null;
  };
  transactionId: string | null;
  failureCode: string | null;
}
export type CardResult =
  | { kind: "payable" | "pending" | "complete"; session: CardSession }
  | { kind: "failed"; session: CardSession; failureCode: string | null };
/** Mounts the payment provider's widget. The secret exposes the wallet address. */
export interface CardWidget {
  clientSecret: string;
  publishableKey: string;
}
/**
 * The hosted link and the widget secret are bearer secrets, so neither is part
 * of a `CardResult`, the saved attempt or the query cache.
 */
export interface CardStart {
  result: CardResult;
  hostedUrl: string | null;
  /** Null when the provider's widget opens only in Aurea's hosted page. */
  widget: CardWidget | null;
}
/** The network a purchase for this wallet delivers on. */
export function cardNetwork(wallet: string): "base" | "solana" {
  return isAddress(wallet, { strict: false }) ? "base" : "solana";
}
/** One wallet, one key: an EVM address ignores case, and base58 does not. */
export function cardWalletKey(wallet: string): string {
  return cardNetwork(wallet) === "base" ? wallet.toLowerCase() : wallet;
}
export function cardAttemptKey(context: CardContext): string {
  return `leaguefun.card.v1:${encodeURIComponent(context.did)}:${cardWalletKey(context.wallet)}:${context.isTestnet ? "sandbox" : "production"}`;
}
export function environment(isTestnet: boolean): CardEnvironment {
  return isTestnet ? "sandbox" : "production";
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new CardError("invalid_response");
  return value as Record<string, unknown>;
}
export function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}
/** Base58 is case-sensitive, so only an EVM address ignores case. */
export function sameAddress(value: unknown, wallet: string): boolean {
  if (typeof value !== "string") return false;
  return cardNetwork(wallet) === "base"
    ? value.toLowerCase() === wallet.toLowerCase()
    : value === wallet;
}
