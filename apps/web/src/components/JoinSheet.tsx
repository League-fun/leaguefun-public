import {
  FUNDED_JOIN_FAILED,
  formatUsdcCompact,
  type JoinBlocker,
  type JoinError,
  type JoinState,
  type JoinStep,
  joinDisplayStep,
  joinDisplaySteps,
  type LeagueSummary,
  leagueEligibilityQuery,
  leagueGate,
  PAY_REFUSAL_KINDS,
  payFromWalletFailure,
  X_ACCOUNT_RULE_COPY,
  X_ACCOUNT_RULE_TITLE,
  X_CHECK_UNAVAILABLE_COPY,
  X_CHECK_UNAVAILABLE_TITLE,
} from "@leaguefun/core";
import { Badge, Button, Progress, Sheet } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { useChainWallet } from "../hooks/useChainWallet";
import { joinedLeagueState } from "../hooks/useRevealJoinedLeague";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { JoinChain } from "./JoinChain";
import {
  blockerCopy,
  JoinBlockedActions,
  JoinWalletGuard,
} from "./JoinWalletGuard";
import { LeagueGatePanel } from "./LeagueGatePanel";
import { AddMiniAppPrompt } from "./MiniAppNotifications";
import { WebPushPrompt } from "./WebPushPrompt";

/**
 * The join flow, made visible. The sequence lives in `@leaguefun/core`'s
 * `createJoinFlow`; this renders its state, step by step, because the steps
 * move money. Each step that touches the chain names it.
 *
 * It is the only confirmation on the money path: core sends both transactions
 * with `signing: "auto"`, so a Privy embedded wallet signs without a modal. So
 * the copy must not ask a player to confirm what nothing will prompt for, and
 * must not promise silence to a wallet the player brought.
 */

type StepCopy = { label: string; detail: string };

/**
 * Each row's words. The rows a chain runs come from core's `joinDisplaySteps`.
 * Each row that touches the chain names it, so a player always knows which
 * chain the money moves on.
 */
function stepCopy(
  step: JoinStep,
  chain: { name: string; encoding: "evm" | "solana" },
): StepCopy {
  switch (step) {
    case "fund":
      return {
        label: "Paying from your wallet",
        detail: "Sign once in your wallet. League.fun pays the network fee.",
      };
    case "voucher":
      return {
        label: "Reserving your spot",
        detail: "Getting a signed entry pass from League.fun.",
      };
    case "preflight":
      return {
        label: `Checking your ${chain.name} wallet`,
        detail:
          chain.encoding === "solana"
            ? "Balance and network — before anything is signed."
            : "Balance, network and allowance — before anything is signed.",
      };
    case "approve":
      // Silent signing leaves nothing to confirm, but a brought wallet prompts.
      return {
        label: `Approving USDC on ${chain.name}`,
        detail:
          "Allowing the entry fee to be collected — signed by your League.fun wallet, nothing to confirm. If you brought your own wallet, it will ask you.",
      };
    case "apply":
      return {
        label: `Entering the league on ${chain.name}`,
        detail: `Sending your entry to ${chain.name}.`,
      };
    default:
      return {
        label: `Confirming on ${chain.name}`,
        detail: `Waiting for ${chain.name} and our indexer to catch up.`,
      };
  }
}

/** Copy per failure kind. The kind comes from core; the words live here. */
function errorCopy(error: JoinError): { title: string; body: string } {
  if (error.step === "fund" || PAY_REFUSAL_KINDS.has(error.kind)) {
    return payFromWalletFailure(error);
  }
  switch (error.kind) {
    case "rejected":
      return {
        title: "You cancelled the transaction",
        body: "Nothing was charged. You can try again whenever you're ready.",
      };
    case "insufficient_funds":
      return {
        title: "Not enough USDC",
        body: "Top up your wallet with enough USDC to cover the entry fee, then try again.",
      };
    case "insufficient_gas":
      return {
        title: "Not enough ETH",
        body: "Your wallet pays its own network fee. Add a little ETH to it, then try again.",
      };
    case "wrong_chain":
      return {
        title: "Wrong network",
        body: "Your wallet is connected to a different network than League.fun uses. Switch networks and try again.",
      };
    case "voucher_expired":
      return {
        title: "Your entry pass expired",
        body: "Entry passes are short-lived for security. Start the join again to get a fresh one.",
      };
    case "wrong_payment_token":
      return {
        title: "Payment token mismatch",
        body: "This app is pointed at the wrong token contract. Nothing was charged — please contact support.",
      };
    case "reverted":
      return {
        title: "The network rejected the transaction",
        body: "This usually means your entry pass expired mid-flight. Start the join again.",
      };
    case "timeout":
      return {
        title: "Still waiting",
        body:
          error.step === "confirm"
            ? "Your entry is on-chain — our servers just haven't caught up. It will appear shortly; you can safely close this."
            : error.retryable
              ? "Your wallet didn't respond in time. Nothing was sent — try again."
              : "Your wallet didn't respond in time. Check it before retrying — the transaction may already be on its way.",
      };
    case "sponsorship_unavailable":
      return {
        title: "Gas sponsorship didn't apply",
        body: "Nothing was sent, and this one is on us — please try again in a moment.",
      };
    case "unavailable":
      return {
        title: "No wallet available",
        body: "Sign in and make sure your wallet is ready, then try again.",
      };
    case "wallet_not_owned":
      return {
        title: "That wallet isn't linked to your account",
        body: "An entry pass can only be issued for a wallet linked to your account. Sign in with the wallet you want to play with and try again.",
      };
    case "x_not_linked":
      return {
        title: "Connect your X account",
        body: "Free leagues are for League.fun followers on X. Close this to connect your X account, then follow League.fun.",
      };
    case "x_not_following":
      return {
        title: "Follow League.fun on X",
        body: "Free leagues are for League.fun followers on X. Close this to follow League.fun, then join again.",
      };
    case "x_account_not_eligible":
      return {
        title: X_ACCOUNT_RULE_TITLE,
        body: X_ACCOUNT_RULE_COPY,
      };
    case "x_check_unavailable":
      return {
        title: X_CHECK_UNAVAILABLE_TITLE,
        body: X_CHECK_UNAVAILABLE_COPY,
      };
    case "token_account_closed":
      return {
        title: "Your USDC account on Solana is closed",
        body: "Nothing was sent. Reopen your USDC account on Solana with a small amount of SOL, then join again.",
      };
    case "token_account_unusable":
      return {
        title: "Your USDC account on Solana can't pay an entry",
        body: "Nothing was sent. The USDC account of your Solana wallet is frozen, or another wallet controls it.",
      };
    case "token_account_pending":
      return {
        title: "Your other entry is still open",
        body: "Nothing was sent. Your entry into another league is still waiting to finish. Try again in a few minutes.",
      };
    case "pending_other_wallet":
      return {
        title: "An earlier entry is still pending",
        body: error.message,
      };
    default:
      return { title: "Something went wrong", body: error.message };
  }
}

export interface JoinSheetProps {
  open: boolean;
  onClose: () => void;
  summary: LeagueSummary | null;
  state: JoinState | null;
  error: JoinError | null;
  onRetry: () => void;
  /** True when this attempt pays from the brought wallet. */
  payingFromWallet?: boolean;
  /** Offered by the deposit chooser when the wallet is short. */
  onPayFromWallet?: (from: `0x${string}`, amount: bigint) => void;
}

function joinSheetTitle(
  blocker: JoinBlocker | null,
  done: boolean,
  leagueName: string,
) {
  if (blocker) return blockerCopy(blocker).title;
  if (done) return "You're in!";
  return `Join ${leagueName}`;
}

function joinSheetDescription(
  blocker: JoinBlocker | null,
  done: boolean,
  free: boolean,
  chainName: string,
  entryFee: bigint,
) {
  if (blocker || done) return undefined;
  if (free) return `This ${chainName} league is free to enter.`;
  return `Entry fee ${formatUsdcCompact(entryFee)} on ${chainName}.`;
}

export function JoinSheet({
  open,
  onClose,
  summary,
  state,
  error,
  onRetry,
  payingFromWallet = false,
  onPayFromWallet,
}: JoinSheetProps) {
  const navigate = useNavigate();
  const { host } = useAuth();
  const done = state?.step === "done";
  const leagueId = summary?.league.id ?? null;
  const gateRefusal = state?.step === "refused" ? error?.refusal : null;
  const gate = summary ? leagueGate(summary.league) : null;
  const gateError =
    gateRefusal != null && gate != null ? { refusal: gateRefusal, gate } : null;
  const eligibility = useQuery({
    ...leagueEligibilityQuery(apiClient, leagueId ?? ""),
    enabled: open && gateError !== null,
  });

  /**
   * The one exit from a finished join (docs/DECISIONS.md, 2026-09-17).
   * Replace, not push. A push leaves `/leagues/:id/draft` one Back away.
   * That draft belongs to a league already joined, with its exit guard
   * armed again. The list scrolls the joined league into view. No overlay
   * state: `/leagues` never overlays.
   *
   * Navigate first, reset second, and not the other way round. `onClose`
   * clears the flow this sheet is rendering from, so running it before the
   * navigation commits would re-render the sheet's earlier steps over a
   * screen the player has already left.
   */
  const goToLeagues = useCallback(() => {
    navigate("/leagues", {
      replace: true,
      state: leagueId === null ? undefined : joinedLeagueState(leagueId),
    });
    onClose();
  }, [leagueId, navigate, onClose]);

  // Before the early return below: hooks cannot live behind a branch.
  const wallet = useChainWallet(summary?.league.chain);

  if (!summary) return null;

  const chain = {
    name: summary.league.chain_name || wallet.name,
    encoding: wallet.encoding,
  };
  const steps = joinDisplaySteps(chain.encoding, payingFromWallet).map(
    (step) => ({ step, ...stepCopy(step, chain) }),
  );
  const shownStep = state ? joinDisplayStep(state, payingFromWallet) : null;
  const activeIndex = steps.findIndex((entry) => entry.step === shownStep);
  const completedCount = done ? steps.length : Math.max(activeIndex, 0);
  /**
   * The guard wins over the error panel. Core raises both for a blocked join,
   * but "Not enough USDC / try again" is the wrong answer for an empty wallet:
   * there is a specific amount to deposit and an address to deposit it to.
   */
  const blocker = state?.blocker ?? null;
  return (
    <Sheet
      open={open}
      // Every close of a finished join is the same exit. Any other close
      // leaves the player on a joined league's draft, with nothing to do.
      onClose={done ? goToLeagues : onClose}
      // And it says where it goes. On `done` the ✕ and the scrim navigate, so
      // announcing "Close" would promise a dismissal and deliver a page
      // change. The label matches the footer button for the same reason: the
      // decision is that the label IS the destination.
      closeLabel={done ? "Back to leagues" : undefined}
      title={joinSheetTitle(blocker, done, summary.league.name)}
      description={joinSheetDescription(
        blocker,
        done,
        summary.isFree,
        chain.name,
        summary.entryFee,
      )}
      footer={
        <JoinFooter
          done={done}
          error={error}
          blocker={blocker}
          gated={gateError !== null}
          onGo={goToLeagues}
          onClose={onClose}
          onRetry={onRetry}
        />
      }
    >
      {blocker ? (
        <JoinWalletGuard
          blocker={blocker}
          chain={summary.league.chain}
          leagueId={leagueId}
          onPayFromWallet={onPayFromWallet}
        />
      ) : gateError && eligibility.data?.eligible ? (
        <p className="text-sm font-semibold text-text">
          Eligibility confirmed. Close this window and press the join button
          when you are ready.
        </p>
      ) : gateError ? (
        <LeagueGatePanel
          gate={gateError.gate}
          refusal={gateError.refusal}
          xp={eligibility.data?.xp}
          onLinkDiscord={() => host.linkDiscord?.() ?? Promise.resolve()}
          onRetry={() => eligibility.refetch()}
        />
      ) : done ? (
        /**
         * Nothing here navigates on its own, so the notification prompts below
         * stay on screen until the player leaves.
         */
        <div className="flex flex-col gap-4">
          {/* A status, because the title swaps in place and a dialog label is
              announced on open only. */}
          <p role="status" className="text-sm text-text-secondary">
            Your entry and your lineup are both confirmed on {chain.name} —
            you&apos;re all set for kickoff.
          </p>
          <p className="text-xs text-text-muted">
            Your team is saved. Open this league from the list to follow it.
          </p>
          {/* Two channels, and at most one renders: AddMiniAppPrompt is inert
              outside a Farcaster host, and WebPushPrompt is inert inside one
              (useWebPush turns the browser channel off there) and once
              permission is decided. Neither knows the other exists. */}
          <AddMiniAppPrompt />
          <WebPushPrompt />
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <JoinChain
            name={chain.name}
            encoding={chain.encoding}
            address={wallet.address}
            free={summary.isFree}
            className="rounded-md bg-surface-bright px-3 py-2 text-sm"
          />

          <Progress
            value={completedCount}
            max={steps.length}
            label="Join progress"
            captionEnd={`Step ${Math.min(completedCount + 1, steps.length)} of ${steps.length}`}
          />

          <ol className="flex flex-col gap-2.5">
            {steps.map((entry, index) => {
              // A free league genuinely skips the approve step — say so rather
              // than leaving it pending forever.
              const status = joinStepStatus({
                step: entry.step,
                index,
                activeIndex,
                failed: error !== null,
                free: summary.isFree,
              });
              return (
                <StepRow key={entry.step} status={status} label={entry.label}>
                  {status === "active" ? entry.detail : null}
                </StepRow>
              );
            })}
          </ol>

          {error ? (
            <JoinErrorPanel error={error} funded={Boolean(state?.funded)} />
          ) : null}
        </div>
      )}
    </Sheet>
  );
}

type StepStatus = "pending" | "active" | "done" | "failed" | "skipped";

function joinStepStatus({
  step,
  index,
  activeIndex,
  failed,
  free,
}: {
  step: JoinStep;
  index: number;
  activeIndex: number;
  failed: boolean;
  free: boolean;
}): StepStatus {
  if (step === "approve" && free) return "skipped";
  if (index < activeIndex) return "done";
  if (index > activeIndex) return "pending";
  return failed ? "failed" : "active";
}

function StepRow({
  status,
  label,
  children,
}: {
  status: StepStatus;
  label: string;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-3">
      <StepMarker status={status} />
      <div className="min-w-0 flex-1">
        <p
          className={
            status === "pending"
              ? "text-sm text-text-muted"
              : status === "failed"
                ? "text-sm font-semibold text-danger"
                : "text-sm font-semibold text-text"
          }
        >
          {label}
          {status === "skipped" ? (
            <span className="ml-2 text-xs font-normal text-text-muted">
              not needed
            </span>
          ) : null}
        </p>
        {children ? (
          <p className="mt-0.5 text-xs text-text-muted">{children}</p>
        ) : null}
      </div>
    </li>
  );
}

function StepMarker({ status }: { status: StepStatus }) {
  if (status === "active") {
    return (
      <span
        aria-hidden="true"
        className="mt-1 inline-block size-3 shrink-0 animate-pulse rounded-full bg-accent"
      />
    );
  }
  if (status === "done") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="mt-0.5 size-4 shrink-0 text-accent"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (status === "failed") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        className="mt-0.5 size-4 shrink-0 text-danger"
      >
        <path d="M18 6 6 18M6 6l12 12" />
      </svg>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-1 inline-block size-3 shrink-0 rounded-full border border-line-strong"
    />
  );
}

function JoinErrorPanel({
  error,
  funded,
}: {
  error: JoinError;
  /** The brought wallet's transfer landed before this failure. */
  funded: boolean;
}) {
  const copy = errorCopy(error);
  return (
    <div role="alert" className="rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">{copy.title}</p>
      <p className="mt-1 text-xs text-text-secondary">{copy.body}</p>
      {funded ? (
        <p className="mt-1 text-xs font-semibold text-text">
          {FUNDED_JOIN_FAILED}
        </p>
      ) : null}
      {/* No deposit link: an empty wallet reaches `blocked` and JoinWalletGuard
          offers the deposit surface in place. This panel is for failures, whose
          remedy is a retry. */}
      {/* The badge warns that a retry could double-spend a possibly-broadcast
          transaction. An ownership refusal, a pending entry for another
          wallet, and a mismatch with the fee, the contract or the built
          transaction happen before anything is sent, so the warning would
          contradict their copy. */}
      {!error.retryable &&
      error.kind !== "wallet_not_owned" &&
      error.kind !== "x_not_linked" &&
      error.kind !== "x_not_following" &&
      error.kind !== "x_account_not_eligible" &&
      error.kind !== "pending_other_wallet" &&
      error.kind !== "gateway_mismatch" &&
      !PAY_REFUSAL_KINDS.has(error.kind) ? (
        <div className="mt-2">
          <Badge tone="warn">Don't retry — check your wallet first</Badge>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Takes focus when the join finishes. The steps it replaces held focus. A
 * keyboard or screen reader user must land on the next action, not on
 * nothing.
 *
 * An empty dependency list is right because this component mounts on `done`
 * and unmounts with it (`JoinFooter` returns it only there), so "on mount" and
 * "when the join finishes" are the same moment. `Button` forwards `ref` to the
 * element, which is what makes the focus call reach it at all.
 */
function DoneAction({ onGo }: { onGo: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    button.current?.focus();
  }, []);
  return (
    <Button ref={button} fullWidth size="lg" onClick={onGo}>
      Back to leagues
    </Button>
  );
}

function JoinFooter({
  done,
  error,
  blocker,
  gated,
  onGo,
  onClose,
  onRetry,
}: {
  done: boolean;
  error: JoinError | null;
  blocker: JoinBlocker | null;
  gated: boolean;
  onGo: () => void;
  onClose: () => void;
  onRetry: () => void;
}) {
  /**
   * A blocked join gets its own actions, ahead of the generic error footer.
   * "Try again" resumes on the same voucher. A player who has just deposited
   * loses nothing. The dismiss is a third action, not a swap for either. The
   * block persists, so reopening Join on this league resumes here.
   */
  if (blocker) {
    return (
      <JoinBlockedActions
        blocker={blocker}
        onRetry={onRetry}
        onDismiss={onClose}
      />
    );
  }

  if (gated) {
    return (
      <Button variant="ghost" fullWidth onClick={onClose}>
        Close
      </Button>
    );
  }

  // One action that names its destination (docs/DECISIONS.md, 2026-09-17).
  if (done) return <DoneAction onGo={onGo} />;

  if (error) {
    return (
      <div className="flex gap-2">
        <Button variant="ghost" fullWidth onClick={onClose}>
          Close
        </Button>
        {/* A non-retryable failure may already be broadcast — a retry would
            invite a double-spend. */}
        {error.retryable ? (
          <Button fullWidth onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <Button variant="ghost" fullWidth onClick={onClose}>
      Continue in background
    </Button>
  );
}
