import {
  BADGE_LADDER,
  type BuyProError,
  type BuyProResult,
  type BuyProStep,
  chainProPriceQuery,
  formatMultiplier,
  formatUsdcAmount,
  networkFeeLine,
  parseAtomicOr0,
  proPriceQuery,
  type SendSigner,
  sendStepLabel,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  CheckIcon,
  Modal,
  Skeleton,
  Spinner,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { env } from "../env";
import { type UseBuyPro, useBuyPro } from "../hooks/useBuyPro";
import { usePreferredChain } from "../hooks/useChainBalances";
import { useChainScope } from "../hooks/useChains";
import { useChainWallet } from "../hooks/useChainWallet";
import { useCopyAddress } from "../hooks/useCopyAddress";
import { useSendSigner } from "../hooks/useSendSigner";
import { apiClient } from "../lib/api";
import { chainConfigured, explorerTxUrl } from "../lib/chain";
import { ChainChoice } from "./ChainChoice";
import { DepositPanel } from "./DepositPanel";
import { ProCodeSuccess } from "./ProCodeSuccess";
import { RedeemProCodeForm } from "./RedeemProCodeForm";

/**
 * The PRO purchase, in one place for both surfaces that sell it. The sequence
 * is core's `runBuyPro`; this renders its state.
 *
 * The price shown is the price charged: both read the deployed contract
 * through /pro/price and /pro/purchase/init, never a constant.
 *
 * Success is two-phase and the copy says so. The buy is mined, with a receipt,
 * but the badge flips only when the indexer processes ProBought. Copy that
 * implies otherwise trains users to buy twice.
 *
 * The success state is also the congrats moment, off this flow's own result
 * rather than a second component with its own "did the badge activate" logic.
 *
 * "Have a PRO code?" swaps the dialog to the code form in place, so every
 * surface that sells PRO also redeems a code, the draft included.
 */

/**
 * PRO's LP→XP multiplier, off the ladder rather than a literal, so this copy
 * cannot drift from what `claimBadgeMutation` grants.
 */
const PRO_MULTIPLIER =
  BADGE_LADDER.find((rung) => rung.tier === "pro")?.multiplier ?? 2;

/** The two sends name their signer, so a brought wallet is told to confirm. */
function stepLabel(step: BuyProStep, signer: SendSigner): string {
  switch (step) {
    case "init":
      return "Reserving your purchase…";
    case "preflight":
      return "Checking price and balance…";
    case "approve":
      return `Step 1 of 2, the approval. ${sendStepLabel(signer)}`;
    case "buy":
      return `Step 2 of 2, the payment. ${sendStepLabel(signer)}`;
    case "verify":
      return "Verifying on-chain…";
    default:
      return "Working…";
  }
}

/** Copy per failure kind; the verdicts (incl. retryable) come from core. */
function buyProErrorCopy(error: BuyProError): { title: string; body: string } {
  switch (error.kind) {
    case "rejected":
      return {
        title: "You cancelled the transaction",
        body: "Nothing was charged. Buy whenever you're ready.",
      };
    case "insufficient_usdc":
      return {
        title: "Not enough USDC",
        body: "Your wallet doesn't cover the PRO price. Deposit first, then try again.",
      };
    case "paused":
      return {
        title: "Purchases are paused",
        body: "The contract is temporarily paused for maintenance. Nothing was charged — try again a little later.",
      };
    case "price_changed":
      return {
        title: "The price changed",
        body: "The PRO price moved while you were buying. Nothing was charged. Check the new price, then try again.",
      };
    case "wallet_in_use":
      return {
        title: "Wallet already in use",
        body: "This wallet has a PRO purchase in progress under a different account. Contact support if that isn't you.",
      };
    case "wallet_not_owned":
      return {
        title: "That wallet isn't linked to your account",
        body: "A PRO purchase can only start from a wallet linked to your account. Sign in with the wallet you want to pay with and try again.",
      };
    case "not_configured":
      return {
        title: "Not available yet",
        body: "PRO purchase isn't switched on for this deployment.",
      };
    case "token_mismatch":
      return {
        title: "Configuration fault",
        body: "The backend and the contract disagree about the payment token. Nothing was charged — please contact support.",
      };
    case "wrong_chain":
      return {
        title: "Wrong network",
        body: "Your wallet is on a different network than League.fun uses. Switch networks and try again.",
      };
    case "timeout":
      return {
        title: "Still confirming",
        body: error.retryable
          ? "Your wallet didn't answer in time. Nothing was sent — you can safely try again."
          : "Your wallet didn't answer in time — the purchase may already be on its way. Check back shortly rather than buying again.",
      };
    case "unavailable":
      return { title: "No wallet available", body: error.message };
    case "sponsorship_unavailable":
      return {
        title: "Our gas sponsorship hiccuped",
        body: "We cover the network fee for this wallet and that didn't go through. Nothing was sent — try again shortly.",
      };
    default:
      return { title: "The purchase didn't go through", body: error.message };
  }
}

export function BuyProModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  // The chain the player pays on, preselected to where they hold the most
  // USDC (DECISIONS 2026-09-23 #14c); a page the URL fixes pays on that chain.
  const scope = useChainScope();
  const [picked, setPicked] = useState<string | null>(null);
  const payOn = usePreferredChain(scope.choices, picked);
  const wallet = useChainWallet(payOn);
  const onSolana = wallet.encoding === "solana";
  const buy: UseBuyPro = useBuyPro(payOn);
  const basePrice = useQuery({
    ...proPriceQuery(apiClient),
    enabled: open && !onSolana,
  });
  const solanaPrice = useQuery({
    ...chainProPriceQuery(apiClient, wallet.chain?.deployment_id ?? ""),
    enabled: open && onSolana && wallet.chain !== undefined,
  });
  const price = onSolana ? solanaPrice : basePrice;
  const priceLabel = price.data
    ? formatUsdcAmount(parseAtomicOr0(price.data.price))
    : null;

  const [code, setCode] = useState<CodeView>({ kind: "off" });

  const close = () => {
    // Mid-signature the outcome is unknown; hiding it invites a second
    // purchase from a fresh open.
    if (buy.busy) return;
    buy.reset();
    setCode({ kind: "off" });
    onClose();
  };

  const txUrl = buy.result?.hash
    ? explorerTxUrl(buy.result.hash, wallet.chain)
    : null;
  const canSend = onSolana || chainConfigured;

  if (code.kind !== "off") {
    return (
      <ProCodeModal open={open} view={code} onView={setCode} close={close} />
    );
  }

  return (
    <Modal
      open={open}
      onClose={close}
      title={buy.result ? "Congrats!" : "PRO badge"}
      footer={
        <BuyProFooter
          buy={buy}
          close={close}
          priceLabel={priceLabel}
          price={price.data ? parseAtomicOr0(price.data.price) : null}
          canSend={canSend}
        />
      }
    >
      {buy.result ? (
        <BuyProSuccess
          amount={buy.result.amount}
          outcome={buy.result.outcome}
          txUrl={txUrl}
        />
      ) : (
        <>
          {!scope.fixed && scope.multi && !buy.busy ? (
            <div className="mb-3 flex flex-col gap-2">
              <p className="text-sm font-medium text-text">Pay on</p>
              <ChainChoice
                label="Pay on"
                choices={scope.choices}
                value={payOn}
                onChange={(key) => {
                  buy.reset();
                  setPicked(key);
                }}
              />
            </div>
          ) : null}
          <BuyProIdleBody
            buy={buy}
            pricePending={price.isPending}
            priceError={price.isError}
            priceLabel={priceLabel}
            canSend={canSend}
            onePrompt={onSolana}
            payOn={payOn}
          />
          {buy.busy ? null : (
            <button
              type="button"
              onClick={() => setCode({ kind: "form" })}
              className="mt-3 min-h-11 text-sm text-accent underline underline-offset-2"
            >
              Have a PRO code?
            </button>
          )}
        </>
      )}
    </Modal>
  );
}

/** The code half of the dialog: the form, then the congrats state. */
type CodeView =
  | { kind: "off" }
  | { kind: "form" }
  | { kind: "done"; code: string };

function ProCodeModal({
  open,
  view,
  onView,
  close,
}: {
  open: boolean;
  view: Exclude<CodeView, { kind: "off" }>;
  onView: (view: CodeView) => void;
  close: () => void;
}) {
  const done = view.kind === "done";
  return (
    <Modal
      open={open}
      onClose={close}
      title={done ? "Congrats!" : "Redeem a PRO code"}
      footer={
        done ? (
          <Button fullWidth onClick={close}>
            Done
          </Button>
        ) : (
          <Button
            variant="ghost"
            fullWidth
            onClick={() => onView({ kind: "off" })}
          >
            Back
          </Button>
        )
      }
    >
      {done ? (
        <ProCodeSuccess code={view.code} />
      ) : (
        <RedeemProCodeForm
          onRedeemed={(result) => onView({ kind: "done", code: result.code })}
        />
      )}
    </Modal>
  );
}

function BuyProFooter({
  buy,
  close,
  priceLabel,
  price,
  canSend,
}: {
  buy: UseBuyPro;
  close: () => void;
  priceLabel: string | null;
  /** The price on screen, in atomic USDC. The flow refuses any other. */
  price: bigint | null;
  canSend: boolean;
}) {
  if (buy.result) {
    return (
      <Button fullWidth onClick={close}>
        Done
      </Button>
    );
  }
  return (
    <div className="flex w-full gap-2">
      <Button variant="ghost" fullWidth onClick={close} disabled={buy.busy}>
        Cancel
      </Button>
      {canSend ? (
        <Button
          fullWidth
          onClick={() => {
            if (price !== null) void buy.run(price);
          }}
          loading={buy.busy}
          disabled={
            buy.busy || price === null || buy.error?.retryable === false
          }
        >
          {priceLabel ? `Buy for ${priceLabel}` : "Buy PRO"}
        </Button>
      ) : null}
    </div>
  );
}

function BuyProSuccess({
  amount,
  outcome,
  txUrl,
}: {
  amount: BuyProResult["amount"];
  outcome: BuyProResult["outcome"];
  txUrl: string | null;
}) {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col items-center gap-3 text-center">
        <img
          src="/pro-badge-congrats.svg"
          alt="PRO badge"
          width={210}
          height={132}
          className="h-auto w-[min(210px,70vw)]"
          draggable={false}
        />
        <p className="text-sm text-text-secondary">You earned the PRO badge!</p>
      </div>

      <div className="flex items-start gap-3 rounded-md border border-accent bg-surface-bright/60 p-3">
        <CheckBullet />
        <p className="text-sm text-text-secondary">
          From now on you'll earn {formatMultiplier(PRO_MULTIPLIER)} XP on every
          paid league, plus reserve slots on scheduled leagues and your own
          referral code.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="pro">PRO</Badge>
        <Badge tone="success">Paid</Badge>
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          <span className="font-semibold text-accent tabular-nums">
            {formatUsdcAmount(amount)}
          </span>{" "}
          {outcome === "confirmed_after_timeout"
            ? "was already on its way — the purchase confirmed on-chain."
            : "paid on-chain."}
        </p>
      </div>
      <p className="text-sm text-text-secondary">
        Your PRO badge activates as soon as our indexer sees the transaction —
        usually under a minute. No need to do anything else.
      </p>
      {txUrl ? (
        <a
          href={txUrl}
          target="_blank"
          rel="noreferrer"
          className="text-xs text-accent underline underline-offset-2"
        >
          View transaction
        </a>
      ) : null}
    </div>
  );
}

function BuyProIdleBody({
  buy,
  pricePending,
  priceError,
  priceLabel,
  canSend,
  onePrompt,
  payOn,
}: {
  buy: UseBuyPro;
  pricePending: boolean;
  priceError: boolean;
  priceLabel: string | null;
  canSend: boolean;
  /** Solana pays in one transaction, with no approval first. */
  onePrompt: boolean;
  payOn: string | null;
}) {
  const signer = useSendSigner();
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-text-secondary">
        PRO unlocks a 3-coin reserve bench on scheduled leagues, your own
        referral code and earnings, and doubles your XP from every win.
      </p>

      <div className="flex items-center justify-between rounded-md bg-surface-bright p-3">
        <span className="text-sm text-text-secondary">One-time price</span>
        {pricePending ? (
          <Skeleton className="h-5 w-24" shape="md" />
        ) : priceError ? (
          <span className="text-sm text-text-muted">
            not available right now
          </span>
        ) : (
          <span className="font-display text-lg font-bold text-accent tabular-nums">
            {priceLabel}
          </span>
        )}
      </div>

      {onePrompt ? (
        <p className="text-xs text-text-muted">
          One transaction: the payment to the League.fun program. Your
          League.fun wallet signs it with no prompt. The price comes from the
          program itself. You can also earn PRO free with a 16-wave streak.
        </p>
      ) : (
        <p className="text-xs text-text-muted">
          Two transactions: an approval, then the payment to the League.fun
          contract. Your League.fun wallet signs both with no prompt. If you use
          your own wallet, confirm both there.{" "}
          {networkFeeLine(signer, env.chain.gasSponsored)} The price comes from
          the contract itself. You can also earn PRO free with a 16-wave streak.
        </p>
      )}

      {!canSend ? (
        <p className="text-xs text-text-muted">
          On-chain addresses aren't configured in this build, so buying is
          unavailable.
        </p>
      ) : null}

      {buy.busy && buy.step ? (
        <p className="flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />
          {stepLabel(buy.step, signer)}
        </p>
      ) : null}

      {buy.error ? <BuyProErrorNotice error={buy.error} payOn={payOn} /> : null}
    </div>
  );
}

function BuyProErrorNotice({
  error,
  payOn,
}: {
  error: BuyProError;
  payOn: string | null;
}) {
  const wallet = useChainWallet(payOn);
  const walletAddress = wallet.address;
  const copyAddress = useCopyAddress(walletAddress);
  const copy = buyProErrorCopy(error);
  return (
    <div role="alert" className="rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">{copy.title}</p>
      <p className="mt-1 text-xs text-text-secondary">{copy.body}</p>
      {/* The address here, not a link to /wallet: this dialog opens over the
          draft screen through `ReserveLockModal`, where the lineup is
          component state that a route change discards. Same answer, and the
          same component, as `JoinWalletGuard` gives a blocked join. */}
      {error.kind === "insufficient_usdc" && walletAddress !== null ? (
        <div className="mt-3">
          <DepositPanel
            walletAddress={walletAddress}
            onCopy={copyAddress}
            chainName={wallet.name}
            // The QR pushes the retry button off a phone screen in a dialog
            // that already carries an error above it.
            showQr={false}
          />
        </div>
      ) : null}
      {/* A possibly-broadcast send must never offer a retry: buyPRO resent is
          PRO bought twice at full price. An ownership refusal happens before
          anything is sent and its own copy names the fix. */}
      {!error.retryable && error.kind !== "wallet_not_owned" ? (
        <div className="mt-2">
          <Badge tone="warn">Don't buy again — check back shortly</Badge>
        </div>
      ) : null}
    </div>
  );
}

/** The check on its accent disc, one per perk. */
function CheckBullet() {
  return (
    <span
      aria-hidden="true"
      className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-accent"
    >
      <CheckIcon className="size-3.5 text-text-inverse" strokeWidth={2.5} />
    </span>
  );
}
