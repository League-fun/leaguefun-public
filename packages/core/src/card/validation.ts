import { parseUsdcDecimal } from "../money.ts";
import {
  type CardAttempt,
  type CardContext,
  CardError,
  type CardResult,
  type CardSession,
  type CardWidget,
  cardNetwork,
  environment,
  identifier,
  record,
  sameAddress,
} from "./types.ts";

const IDEMPOTENCY_KEY = /^[a-zA-Z0-9_-]{1,255}$/;

export function validIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}

export function parseAttempt(raw: string, context: CardContext): CardAttempt {
  try {
    const a = record(JSON.parse(raw));
    if (
      a.version !== 2 ||
      a.did !== context.did ||
      !sameAddress(a.wallet, context.wallet) ||
      a.isTestnet !== context.isTestnet ||
      !validIdempotencyKey(a.idempotencyKey) ||
      (a.sessionId !== undefined && !identifier(a.sessionId))
    )
      throw new CardError("corrupt_attempt");
    return {
      ...context,
      version: 2,
      idempotencyKey: a.idempotencyKey,
      ...(a.sessionId ? { sessionId: a.sessionId as string } : {}),
    };
  } catch {
    throw new CardError("corrupt_attempt");
  }
}

function nullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new CardError("invalid_response");
  return value;
}

function usdcAmount(value: unknown): bigint | null {
  const text = nullableString(value);
  if (text === null) return null;
  const atomic = parseUsdcDecimal(text);
  if (atomic === null) throw new CardError("invalid_response");
  return atomic;
}

/** The API checks the provider's answer too; this keeps the browser honest about its own wallet. */
export function parseSession(
  value: unknown,
  attempt: CardAttempt,
): CardSession {
  const s = record(record(value).session);
  const a = record(s.amounts);
  if (
    !identifier(s.id) ||
    (attempt.sessionId && s.id !== attempt.sessionId) ||
    s.environment !== environment(attempt.isTestnet) ||
    typeof s.status !== "string" ||
    !s.status ||
    !sameAddress(s.address, attempt.wallet)
  )
    throw new CardError("invalid_response");
  const result: CardSession = {
    id: s.id,
    environment: environment(attempt.isTestnet),
    status: s.status,
    address: attempt.wallet,
    amounts: {
      sourceCurrency: nullableString(a.sourceCurrency),
      sourceAmount: nullableString(a.sourceAmount),
      destinationAmount: usdcAmount(a.destinationAmount),
    },
    transactionId: nullableString(s.transactionId),
    failureCode: nullableString(s.failureCode),
  };
  if (result.status === "fulfillment_complete" && !validDelivery(result))
    throw new CardError("invalid_response");
  return result;
}

function validDelivery(session: CardSession): boolean {
  const transaction =
    cardNetwork(session.address) === "solana"
      ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/
      : /^0x[0-9a-f]{64}$/i;
  return (
    typeof session.transactionId === "string" &&
    transaction.test(session.transactionId) &&
    (session.amounts.destinationAmount ?? 0n) > 0n
  );
}
export function sessionResult(session: CardSession): CardResult {
  if (["initialized", "requires_payment"].includes(session.status))
    return { kind: "payable", session };
  if (session.status === "fulfillment_complete")
    return { kind: "complete", session };
  // Final statuses besides delivery (Card Onramp for Your Own Wallets).
  if (["failed", "rejected", "refunded"].includes(session.status))
    return { kind: "failed", session, failureCode: session.failureCode };
  return { kind: "pending", session };
}

/** Defense in depth: the API checks the same shape and environment before it answers. */
export function cardWidget(
  value: unknown,
  isTestnet: boolean,
): CardWidget | null {
  if (value === null || value === undefined) return null;
  const w = record(value);
  const prefix = isTestnet ? "pk_test_" : "pk_live_";
  if (
    typeof w.clientSecret !== "string" ||
    !/^cos_[A-Za-z0-9_-]{1,128}_secret_[A-Za-z0-9_-]{1,128}$/.test(
      w.clientSecret,
    ) ||
    typeof w.publishableKey !== "string" ||
    !w.publishableKey.startsWith(prefix) ||
    !/^pk_(test|live)_[A-Za-z0-9]{1,200}$/.test(w.publishableKey)
  )
    throw new CardError("invalid_response");
  return { clientSecret: w.clientSecret, publishableKey: w.publishableKey };
}

/** Defense in depth: the API checks the same shape before it answers. */
export function hostedUrl(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^https:\/\/api\.aureahub\.com\/v1\/ramp\/card\/hosted#[a-zA-Z0-9_-]{20,}$/.test(
      value,
    )
  )
    throw new CardError("invalid_response");
  return value;
}
