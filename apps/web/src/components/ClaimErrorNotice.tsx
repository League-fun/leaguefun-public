import type { ClaimError } from "@leaguefun/core";
import { Badge, Button } from "@leaguefun/ui";

/**
 * The one way a failed claim is presented, shared by the prize and referral
 * claim surfaces. The retry offer is not a UI decision: core's `ClaimError`
 * carries `retryable`, and a failure that may already be broadcast gets a
 * "don't resend" badge instead of a button. One component means no future
 * claim surface can forget that rule.
 */

/**
 * A retry is offered only for a failure that sent nothing. A claim card's
 * failure stays `retryable` after a possible broadcast, because a later retry
 * re-reads the paid leaves; until then core holds the wallet
 * (`mayHaveBroadcast`, `docs/DECISIONS.md` 2026-12-01), so a retry now would
 * only answer "still confirming".
 */
function canRetry(error: ClaimError): boolean {
  return error.retryable && !error.mayHaveBroadcast;
}

/** Copy per failure kind; the words live here, the verdicts come from core. */
function claimErrorCopy(error: ClaimError): {
  title: string;
  body: string;
} {
  switch (error.kind) {
    case "nothing_to_claim":
      return {
        title: "Nothing to claim on-chain",
        body: "The contract shows a zero balance for this wallet — an earlier claim may already have collected it.",
      };
    case "in_flight":
      return {
        title: "A claim is still confirming",
        body: "This wallet already has a claim on its way. Nothing new was sent. Wait for it to land before you claim again.",
      };
    case "already_paid":
      return {
        title: "Already claimed",
        body: "The contract shows this prize as paid to this wallet. Nothing was sent, and the USDC is already in the wallet.",
      };
    case "rejected":
      return {
        title: "You cancelled the transaction",
        body: "Nothing moved. Claim whenever you're ready.",
      };
    case "wrong_chain":
      return {
        title: "Wrong network",
        body: "Your wallet is on a different network than League.fun uses. Switch networks and try again.",
      };
    case "paused":
      // A pause freezes claims, so the copy says what that means for the
      // player: the money is safe, not gone.
      return {
        title: "Claims are paused",
        body: "The contract is temporarily paused for maintenance. Your winnings stay safe on-chain — nothing is lost. Try again a little later.",
      };
    case "timeout":
      return {
        title: "Still confirming",
        body: canRetry(error)
          ? "Your wallet didn't answer in time. Nothing was sent — you can safely try again."
          : "Your wallet didn't answer in time — the claim may already be on its way. Check back shortly before doing anything else.",
      };
    case "unavailable":
      return { title: "No wallet available", body: error.message };
    default:
      return { title: "The claim didn't go through", body: error.message };
  }
}

export interface ClaimErrorNoticeProps {
  error: ClaimError;
  onRetry: () => void;
  onDismiss: () => void;
}

export function ClaimErrorNotice({
  error,
  onRetry,
  onDismiss,
}: ClaimErrorNoticeProps) {
  const copy = claimErrorCopy(error);
  return (
    <div role="alert" className="mt-3 rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">{copy.title}</p>
      <p className="mt-1 text-xs text-text-secondary">{copy.body}</p>
      <div className="mt-2 flex items-center gap-2">
        {canRetry(error) ? (
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        ) : error.kind === "already_paid" ? null : (
          <Badge tone="warn">Don't resend — check back shortly</Badge>
        )}
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
