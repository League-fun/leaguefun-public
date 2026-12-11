import { HostTxError, type HostTxErrorKind } from "./HostAdapter.ts";

/**
 * Wallet vendors do not agree on error shapes, so every adapter funnels its
 * failures through here and the UI branches on a `kind`. Adding a wallet means
 * adding a pattern here, not touching a component.
 *
 * Order matters: a rejected prompt sometimes reports as a generic RPC error,
 * so numeric codes are checked before prose.
 */

/**
 * EIP-1193 error codes we act on. ethers spells rejection as a string. Mobile
 * Wallet Adapter (MWA) reports a declined signature as -3 (`ERROR_NOT_SIGNED`).
 * Its -4 (`ERROR_NOT_SUBMITTED`) stays unclassified: the wallet may have sent.
 */
const USER_REJECTED_CODES = new Set<number | string>([
  4001,
  "ACTION_REJECTED",
  -3,
]);
const UNSUPPORTED_CHAIN_CODES = new Set<number | string>([4901, 4902]);
/**
 * EIP-1193 4200 and JSON-RPC -32601 and -32004: the wallet lacks the method.
 * "unavailable", so pay from a Farcaster wallet falls back to a transfer.
 */
const UNSUPPORTED_METHOD_CODES = new Set<number | string>([
  4200, -32601, -32004,
]);

const PATTERNS: ReadonlyArray<[HostTxErrorKind, RegExp]> = [
  [
    "rejected",
    /user (rejected|denied|declined|cancell?ed)|rejected the request|request rejected|denied transaction|transaction declined/i,
  ],
  /**
   * Before `insufficient_funds`: a paymaster failure usually arrives phrased
   * as the sender having no funds, and the two need opposite advice. "Top up
   * your wallet" is a dead end for a player whose gas we promised to pay.
   */
  [
    "sponsorship_unavailable",
    /paymaster|sponsor(ship|ed)? (failed|unavailable|rejected|not applied)|gas sponsorship|policy (denied|rejected)/i,
  ],
  [
    "insufficient_funds",
    /insufficient (funds|balance|allowance|lamports)|exceeds balance|not enough (funds|balance)|no record of a prior credit/i,
  ],
  [
    "wrong_chain",
    /chain (mismatch|not|is not)|unsupported chain|wrong network|switch (the )?(chain|network)|unrecognized chain/i,
  ],
  [
    "reverted",
    /revert|InvalidSignature|VoucherExpired|AlreadyInLeague|LeagueNotActive|WrongFunctionSelector|custom program error|InstructionError|Error processing Instruction/i,
  ],
  ["timeout", /timed? ?out|timeout|deadline exceeded/i],
  [
    "unavailable",
    /no (wallet|connector|provider)|not connected|wallet unavailable|method[\w\s"'.-]{0,40}not (supported|found|implemented)|unsupported method/i,
  ],
];

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    // viem and wagmi nest the useful text in `shortMessage` and `details`, so
    // include whatever is present for the patterns above to match.
    const extra = error as { shortMessage?: unknown; details?: unknown };
    return [
      error.message,
      typeof extra.shortMessage === "string" ? extra.shortMessage : "",
      typeof extra.details === "string" ? extra.details : "",
    ]
      .filter((part) => part.length > 0)
      .join(" | ");
  }
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return "Transaction failed";
}

function codeOf(error: unknown): number | string | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number" || typeof code === "string") return code;
  // wagmi wraps the provider error one level down.
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "number" || typeof causeCode === "string") {
      return causeCode;
    }
  }
  return null;
}

/** Classify any thrown value into the kind the UI can act on. */
export function classifyTxErrorKind(error: unknown): HostTxErrorKind {
  const code = codeOf(error);
  if (code !== null && USER_REJECTED_CODES.has(code)) return "rejected";
  if (code !== null && UNSUPPORTED_CHAIN_CODES.has(code)) return "wrong_chain";
  if (code !== null && UNSUPPORTED_METHOD_CODES.has(code)) return "unavailable";

  const message = messageOf(error);
  for (const [kind, pattern] of PATTERNS) {
    if (pattern.test(message)) return kind;
  }
  return "unknown";
}

/**
 * Wrap any thrown value as a `HostTxError`. An already-classified error keeps
 * its kind, so a re-throw never downgrades it. It gains the override hash
 * when it has none: a hash proves broadcast. The retryability rule lives in
 * the constructor — the kind, message, and hash travel there and the verdict
 * comes back computed.
 */
export function toHostTxError(
  error: unknown,
  overrides: { hash?: `0x${string}` | null } = {},
): HostTxError {
  if (error instanceof HostTxError) {
    return error.hash || !overrides.hash
      ? error
      : new HostTxError(error.kind, error.message, { hash: overrides.hash });
  }
  const kind = classifyTxErrorKind(error);
  const message = messageOf(error);
  return new HostTxError(kind, message, { hash: overrides.hash ?? null });
}

/**
 * Kinds a wallet reports before it broadcasts: a refused prompt, a failed
 * simulation, no funds, no fee sponsor, no connector or the wrong chain.
 */
const UNSENT_KINDS = new Set<HostTxErrorKind>([
  "rejected",
  "insufficient_funds",
  "sponsorship_unavailable",
  "reverted",
  "unavailable",
  "wrong_chain",
]);

/**
 * For a send whose broadcast happens out of sight, such as Privy's sponsored
 * Solana send: a lost answer can hide a landed transaction, so only a
 * failure of a kind in `UNSENT_KINDS` stays retryable.
 */
export function unlessProvablyUnsent(error: unknown): HostTxError {
  const failure = toHostTxError(error);
  if (failure.nonRetryable || UNSENT_KINDS.has(failure.kind)) return failure;
  return new HostTxError(failure.kind, failure.message, {
    nonRetryable: true,
    hash: failure.hash,
  });
}

/**
 * Human copy for each failure kind. The timeout body follows the verdict the
 * error carries: a retryable timeout proves nothing was sent, so every
 * surface — this copy and the per-surface copies in the join sheet, the
 * wallet page, the claim notice, and the PRO modal — prints the same pair of
 * verdicts. A surface that prints the cautious line beside a live retry
 * button contradicts the verdict it was given.
 */
export function describeTxError(error: HostTxError): string {
  switch (error.kind) {
    case "rejected":
      return "You rejected the transaction in your wallet.";
    case "insufficient_funds":
      return "Not enough USDC in your wallet to cover this entry fee.";
    case "wrong_chain":
      return "Your wallet is on the wrong network. Switch networks and try again.";
    case "reverted":
      return "The transaction was rejected on-chain. Your voucher may have expired — start the join again.";
    case "timeout":
      return error.nonRetryable
        ? "The wallet did not respond in time. Check your wallet before retrying — the transaction may already be on its way."
        : "The wallet did not respond in time. Nothing was sent — you can safely try again.";
    case "unavailable":
      return "No wallet is available in this app right now.";
    case "sponsorship_unavailable":
      // Never tells the user to add ETH: their wallet is one we created and
      // gas is our side of the bargain. Nothing was sent.
      return "We cover the network fee for this wallet, and that didn't go through. Nothing was sent — please try again shortly.";
    default:
      return error.message;
  }
}
