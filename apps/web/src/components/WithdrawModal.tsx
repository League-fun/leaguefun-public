import {
  type ChainInfo,
  formatUsdcAmount,
  networkFeeLine,
  type PossiblySentWithdrawal,
  recheckWithdrawReview,
  type SendSigner,
  sendStepLabel,
  validateSolanaWithdraw,
  validateWithdraw,
  type WithdrawError,
  type WithdrawReview,
  withdrawIssueMessage,
  withdrawSources,
} from "@leaguefun/core";
import { Badge, Button, Input, Modal, Spinner } from "@leaguefun/ui";
import { type ReactNode, useId, useState } from "react";
import { env } from "../env";
import { useChainBalances } from "../hooks/useChainBalances";
import { useChainScope } from "../hooks/useChains";
import { useChainWallet } from "../hooks/useChainWallet";
import { useSendSigner } from "../hooks/useSendSigner";
import { useSolanaWithdraw } from "../hooks/useSolanaWithdraw";
import { useWithdraw } from "../hooks/useWithdraw";
import { useAuth } from "../host/AuthProvider";
import { explorerTxUrl } from "../lib/chain";
import { ChainLogo } from "./ChainLogo";
import { AvailableSoon, WalletSetupState } from "./walletParts";

/** Copy per failure kind; the verdicts (incl. retryable) come from core. */
function withdrawErrorCopy(error: WithdrawError): {
  title: string;
  body: string;
} {
  switch (error.kind) {
    case "rejected":
      return {
        title: "You cancelled the transaction",
        body: "Nothing moved. Withdraw whenever you're ready.",
      };
    case "insufficient_usdc":
      return {
        title: "Not enough USDC",
        body: "Your wallet's current balance doesn't cover that amount.",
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
          : "Your wallet didn't answer in time — the transfer may already be on its way. Check the explorer before doing anything else.",
      };
    case "unavailable":
      return { title: "No wallet available", body: error.message };
    case "recipient_account_missing":
      return {
        title: "That address can't receive USDC yet",
        body: "Nothing was sent. The address needs a USDC account on Solana first. Its owner can open one in their wallet for a small amount of SOL. Then withdraw again.",
      };
    default:
      // A send that cannot be retried may have left, so "didn't go through"
      // would contradict the verdict.
      return error.step !== "send" || error.retryable
        ? { title: "The withdrawal didn't go through", body: error.message }
        : {
            title: "Check before you send again",
            body: `The transfer may already be on its way. Check the explorer before doing anything else. (${error.message})`,
          };
  }
}

/**
 * Send USDC out of one of the League.fun wallets.
 *
 * Mounted by the wallet screen and the profile's balance card. One component,
 * because a transfer that cannot be reversed must not have two
 * implementations that can disagree (invariant 6).
 *
 * The review step is the only confirmation for the League.fun wallet, which
 * signs with no Privy prompt. So it prints the full recipient address.
 */
export function WithdrawModal({
  open,
  onClose,
  balance,
}: {
  open: boolean;
  onClose: () => void;
  /** The Base wallet's USDC. */
  balance: bigint | null;
}) {
  const source = useWithdrawSource(balance);
  const chain = source.chain;
  const onSolana = source.network === "solana";
  const base = useWithdraw();
  const solana = useSolanaWithdraw(chain?.key ?? null);
  const withdraw: WithdrawFlow = onSolana ? solana : base;
  // The marker belongs to the Base send; a Solana send keeps none.
  const possiblySent = onSolana ? null : base.possiblySent;
  const { walletAddress } = useAuth();
  const solanaWallet = onSolana ? source.solanaAddress : null;
  const signer = useSendSigner();
  const chainName = chain?.name ?? env.chain.name;
  const network = onSolana ? "solana" : "base";
  const sourceBalance = source.balance;
  const [to, setTo] = useState("");
  const [amountText, setAmountText] = useState("");
  const [issue, setIssue] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  // The submit button sits in the footer slot, outside the form. The `form`
  // attribute ties them, so Enter in a field takes the same path as a click.
  const formId = useId();
  // One guard for the footer button and onSubmit: Enter must not resend a
  // transfer that may already be broadcast.
  // A marker from an earlier, possibly-broadcast send blocks it the same way.
  // No wallet to spend yet blocks it too.
  const submitBlocked =
    source.network === null ||
    withdraw.busy ||
    withdraw.error?.retryable === false ||
    possiblySent !== null;

  const clearForm = () => {
    withdraw.reset();
    setTo("");
    setAmountText("");
    setIssue(null);
    setReview(null);
  };

  const close = () => {
    // Closing mid-send would hide the outcome of a transaction that can land.
    if (withdraw.busy) return;
    clearForm();
    source.reset();
    onClose();
  };

  // The two chains take different address formats, so a switch starts over.
  const pick = (next: WalletNetwork) => {
    clearForm();
    source.pick(next);
  };

  const back = () => {
    withdraw.reset();
    setReview(null);
  };

  const refuse = (message: string) => {
    setIssue(message);
    setReview(null);
  };

  const confirm = (reviewed: Review) => {
    const problem = recheckReview(reviewed, {
      form: { to, amountText, balance: sourceBalance },
      evmWallet: walletAddress,
      solanaWallet,
      decimals: chain?.token_decimals,
    });
    if (problem) {
      refuse(problem);
      return;
    }
    // recheckReview refuses a null `from` above; these guards narrow the type.
    if (reviewed.kind === "solana") {
      if (!reviewed.from) return;
      void solana.run({
        from: reviewed.from,
        to: reviewed.to,
        amount: reviewed.amount,
      });
      return;
    }
    if (!reviewed.review.from) return;
    void base.run({
      from: reviewed.review.from,
      to: reviewed.to,
      amount: reviewed.amount,
      reviewedBalance: reviewed.review.balance ?? null,
    });
  };

  const submit = () => {
    if (review) {
      confirm(review);
      return;
    }
    setIssue(null);
    const next = onSolana
      ? solanaReview(
          { to, amountText, balance: sourceBalance },
          solanaWallet,
          chain?.token_decimals,
        )
      : baseReview({ to, amountText, balance: sourceBalance }, walletAddress);
    if ("issue" in next) {
      setIssue(next.issue);
      return;
    }
    setReview(next);
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Withdraw"
      footer={
        withdraw.result ? (
          <Button fullWidth onClick={close}>
            Done
          </Button>
        ) : (
          <div className="flex w-full gap-2">
            <Button
              variant="ghost"
              fullWidth
              onClick={review ? back : close}
              // Back clears the error, so it must not reopen a resend path.
              disabled={review ? submitBlocked : withdraw.busy}
            >
              {review ? "Back" : "Cancel"}
            </Button>
            <Button
              fullWidth
              type="submit"
              form={formId}
              loading={withdraw.busy}
              disabled={submitBlocked}
            >
              {review ? "Confirm withdraw" : "Withdraw"}
            </Button>
          </div>
        )
      }
    >
      {withdraw.result ? (
        <WithdrawReceipt result={withdraw.result} chain={chain} />
      ) : (
        <form
          id={formId}
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!submitBlocked) submit();
          }}
        >
          {possiblySent && !withdraw.error ? (
            <PossiblySentNotice
              sent={possiblySent}
              onDismiss={base.dismissPossiblySent}
            />
          ) : null}
          {review ? (
            <WithdrawReviewPanel
              review={review}
              withdraw={withdraw}
              signer={signer}
              chainName={chainName}
              network={network}
              // The fee copy names ETH; a Solana fee line is not written yet.
              feeLine={
                onSolana ? null : networkFeeLine(signer, env.chain.gasSponsored)
              }
            />
          ) : (
            <WithdrawFields
              to={to}
              amountText={amountText}
              balance={sourceBalance}
              issue={issue}
              onTo={(value) => {
                source.hold();
                setTo(value);
              }}
              onAmount={(value) => {
                source.hold();
                setAmountText(value);
              }}
              chainName={chainName}
              placeholder={onSolana ? "Solana wallet address" : "0x…"}
              source={
                <WithdrawSourceRow
                  source={source}
                  balances={{ base: balance, solana: source.solanaBalance }}
                  onPick={pick}
                />
              }
            />
          )}
        </form>
      )}
    </Modal>
  );
}

/** What the modal reads from either withdraw hook. */
interface WithdrawFlow {
  step: string | null;
  error: WithdrawError | null;
  result: { amount: bigint; to: string; hash: string } | null;
  busy: boolean;
  reset: () => void;
}

/** The checked form, held for the review step. */
type Review =
  | { kind: "base"; to: `0x${string}`; amount: bigint; review: WithdrawReview }
  | { kind: "solana"; to: string; amount: bigint; from: string | null };

interface FormInput {
  to: string;
  amountText: string;
  balance: bigint | null;
}

function baseReview(
  input: FormInput,
  from: `0x${string}` | null,
): Review | { issue: string } {
  const checked = validateWithdraw(input);
  if (!checked.ok) return { issue: withdrawIssueMessage(checked.issue) };
  return {
    kind: "base",
    to: checked.to,
    amount: checked.amount,
    review: {
      from,
      to: checked.to,
      amount: checked.amount,
      balance: input.balance,
    },
  };
}

/**
 * Re-check a review at confirm, on either chain. The wallet or the balance
 * can change while the review is open, and no Privy prompt follows.
 */
function recheckReview(
  reviewed: Review,
  now: {
    form: FormInput;
    evmWallet: `0x${string}` | null;
    solanaWallet: string | null;
    decimals: number | undefined;
  },
): string | null {
  if (reviewed.kind === "solana") {
    const checked = validateSolanaWithdraw({
      ...now.form,
      decimals: now.decimals,
    });
    if (!checked.ok) return withdrawIssueMessage(checked.issue);
    const same = reviewed.from !== null && reviewed.from === now.solanaWallet;
    return same ? null : withdrawIssueMessage("wallet_changed");
  }
  const problem = recheckWithdrawReview(reviewed.review, {
    wallet: now.evmWallet,
    balance: now.form.balance,
  });
  return problem ? withdrawIssueMessage(problem) : null;
}

function solanaReview(
  input: FormInput,
  from: string | null,
  decimals: number | undefined,
): Review | { issue: string } {
  const checked = validateSolanaWithdraw({ ...input, decimals });
  if (!checked.ok) return { issue: withdrawIssueMessage(checked.issue) };
  return { kind: "solana", to: checked.to, amount: checked.amount, from };
}

function WithdrawFields({
  to,
  amountText,
  balance,
  issue,
  onTo,
  onAmount,
  chainName,
  placeholder,
  source,
}: {
  to: string;
  amountText: string;
  balance: bigint | null;
  issue: string | null;
  onTo: (value: string) => void;
  onAmount: (value: string) => void;
  chainName: string;
  placeholder: string;
  source: ReactNode;
}) {
  return (
    <>
      {source}
      <p className="text-sm text-text-secondary">
        Sends USDC from your League.fun wallet to any address on {chainName}.{" "}
        <span className="font-semibold text-text">
          Transfers cannot be reversed
        </span>{" "}
        — check the destination carefully.
      </p>

      <Input
        label="Destination address"
        placeholder={placeholder}
        value={to}
        onChange={(event) => onTo(event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <Input
        label="Amount"
        placeholder="0.00"
        inputMode="decimal"
        value={amountText}
        onChange={(event) => onAmount(event.target.value)}
        autoComplete="off"
        hint={
          balance !== null
            ? `Available: ${formatUsdcAmount(balance)}`
            : undefined
        }
      />

      {issue ? (
        <p role="alert" className="text-sm text-danger">
          {issue}
        </p>
      ) : null}
    </>
  );
}

function WithdrawReviewPanel({
  review,
  withdraw,
  signer,
  chainName,
  network,
  feeLine,
}: {
  review: Review;
  withdraw: WithdrawFlow;
  signer: SendSigner;
  chainName: string;
  network: "base" | "solana";
  feeLine: string | null;
}) {
  return (
    <>
      <div className="flex flex-col gap-2 rounded-md bg-surface-bright p-3">
        <p className="text-sm text-text-secondary">
          You send{" "}
          <span className="font-semibold text-accent tabular-nums">
            {formatUsdcAmount(review.amount)}
          </span>{" "}
          on {chainName} to:
        </p>
        <p className="flex items-start gap-2 break-all font-mono text-sm text-text">
          <ChainLogo network={network} className="mt-0.5" />
          {review.to}
        </p>
      </div>
      <p className="text-xs text-text-muted">
        Check every character of the address.{" "}
        <span className="font-semibold text-text">
          Transfers cannot be reversed.
        </span>
        {feeLine ? ` ${feeLine}` : null}
      </p>

      {withdraw.busy && withdraw.step ? (
        <p className="flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />
          {withdraw.step === "send"
            ? sendStepLabel(signer)
            : "Checking your balance…"}
        </p>
      ) : null}

      {withdraw.error ? <WithdrawErrorNotice error={withdraw.error} /> : null}
    </>
  );
}

function WithdrawReceipt({
  result,
  chain,
}: {
  result: NonNullable<WithdrawFlow["result"]>;
  chain: ChainInfo | undefined;
}) {
  const txUrl = result.hash ? explorerTxUrl(result.hash, chain) : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="success">Sent</Badge>
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          <span className="font-semibold text-accent tabular-nums">
            {formatUsdcAmount(result.amount)}
          </span>{" "}
          is on its way to{" "}
          <ChainLogo
            network={chain?.encoding === "solana" ? "solana" : "base"}
            className="align-middle"
          />{" "}
          <span className="break-all font-mono text-xs">{result.to}</span>.
        </p>
      </div>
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

/** Shown on every open until the player checks and dismisses it. */
function PossiblySentNotice({
  sent,
  onDismiss,
}: {
  sent: PossiblySentWithdrawal;
  onDismiss: () => void;
}) {
  return (
    <div role="alert" className="rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">
        An earlier withdrawal may already be on its way
      </p>
      <p className="mt-1 text-xs text-text-secondary">
        {formatUsdcAmount(sent.amount)} to{" "}
        <ChainLogo network="base" className="align-middle" />{" "}
        <span className="break-all font-mono">{sent.to}</span>. Check the
        explorer before you send again.
      </p>
      <div className="mt-2">
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          I checked, dismiss
        </Button>
      </div>
    </div>
  );
}

function WithdrawErrorNotice({ error }: { error: WithdrawError }) {
  const copy = withdrawErrorCopy(error);
  return (
    <div role="alert" className="rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">{copy.title}</p>
      <p className="mt-1 text-xs text-text-secondary">{copy.body}</p>
      {!error.retryable ? (
        <div className="mt-2">
          {/* A possibly-broadcast transfer resent is money sent twice. */}
          <Badge tone="warn">Don't resend — check the explorer first</Badge>
        </div>
      ) : null}
    </div>
  );
}

type WalletNetwork = "base" | "solana";

interface WithdrawSource {
  /** The wallet the withdrawal spends; null until there is one to spend. */
  network: WalletNetwork | null;
  /** The Solana chain to withdraw on, or undefined for the Base wallet. */
  chain: ChainInfo | undefined;
  /** Two or more means a picker. */
  offered: readonly WalletNetwork[];
  /** The fixed chain's wallet, while it does not exist yet. */
  setup: WalletNetwork | null;
  /** No Solana chain on this box. Undefined chains mean not known yet. */
  solanaSoon: boolean;
  solanaAddress: string | null;
  /** Read on the chain's own mint, the token the transfer moves. */
  solanaBalance: bigint | null;
  /** The spent wallet's USDC. */
  balance: bigint | null;
  pick: (next: WalletNetwork) => void;
  /** Keeps the current wallet once the player types, so a refetch cannot switch it. */
  hold: () => void;
  reset: () => void;
}

const networkOf = (chain: ChainInfo): WalletNetwork =>
  chain.encoding === "solana" ? "solana" : "base";

/** Which wallet the withdrawal spends; core's `withdrawSources` decides. */
function useWithdrawSource(baseBalance: bigint | null): WithdrawSource {
  const scope = useChainScope();
  const solanaChain = scope.choices.find(
    (entry) => entry.encoding === "solana",
  );
  const solanaWallet = useChainWallet(solanaChain?.key);
  const solanaAddress = solanaChain ? solanaWallet.address : null;
  const { balances, pending } = useChainBalances();
  const solanaBalance =
    balances?.find((entry) => entry.chain === solanaChain?.key)?.amount ?? null;
  const { walletAddress } = useAuth();
  const [picked, setPicked] = useState<WalletNetwork | null>(null);
  const sources = withdrawSources(
    scope,
    { evm: walletAddress, solana: solanaAddress },
    pending ? undefined : (balances ?? []),
  );
  const offered = sources.offered.map(networkOf);
  // With no chain list yet, the Base wallet sends, as before Solana.
  const fallback = !scope.fixed && offered.length === 0 ? "base" : null;
  const start = sources.start ? networkOf(sources.start) : fallback;
  const network = picked && offered.includes(picked) ? picked : start;
  return {
    network,
    chain: network === "solana" ? solanaChain : undefined,
    offered,
    setup: sources.setup ? networkOf(sources.setup) : null,
    solanaSoon:
      !scope.fixed &&
      scope.chains !== undefined &&
      !scope.chains.some((entry) => entry.encoding === "solana"),
    solanaAddress,
    solanaBalance,
    balance:
      network === null
        ? null
        : network === "solana"
          ? solanaBalance
          : baseBalance,
    pick: setPicked,
    hold: () => {
      if (network !== null) setPicked(network);
    },
    reset: () => setPicked(null),
  };
}

const SOURCE_LABEL: Record<WalletNetwork, string> = {
  base: "From your Base wallet",
  solana: "From your Solana wallet",
};

/** A wallet the page's chain needs, while Privy creates it. */
function SetupLine({ network }: { network: WalletNetwork }) {
  const { evmWalletSetup, solanaWalletSetup } = useAuth();
  return (
    <p className="flex items-center gap-2 font-semibold text-text">
      <ChainLogo network={network} size="md" decorative />
      {SOURCE_LABEL[network]}
      <WalletSetupState
        network={network}
        setup={
          (network === "solana" ? solanaWalletSetup : evmWalletSetup) ??
          "creating"
        }
      />
    </p>
  );
}

/** The wallet the withdrawal spends: a choice when both wallets can send. */
function WithdrawSourceRow({
  source,
  balances,
  onPick,
}: {
  source: WithdrawSource;
  balances: Record<WalletNetwork, bigint | null>;
  onPick: (next: WalletNetwork) => void;
}) {
  const name = useId();
  const current = source.network;
  if (source.offered.length < 2) {
    return (
      <div className="flex flex-col gap-1 text-sm">
        <p className="text-xs text-text-muted uppercase tracking-wide">
          Withdraw from
        </p>
        {source.setup ? (
          <SetupLine network={source.setup} />
        ) : current ? (
          <p className="flex items-center gap-2 font-semibold text-text">
            <ChainLogo network={current} size="md" decorative />
            {SOURCE_LABEL[current]}
          </p>
        ) : null}
        {source.solanaSoon ? (
          <p className="flex items-center gap-2 text-text-muted">
            <ChainLogo network="solana" size="md" decorative />
            {SOURCE_LABEL.solana}
            <AvailableSoon />
          </p>
        ) : null}
      </div>
    );
  }
  return (
    <fieldset className="flex flex-col gap-1 text-sm">
      <legend className="mb-1 text-xs text-text-muted uppercase tracking-wide">
        Withdraw from
      </legend>
      {source.offered.map((network) => {
        const amount = balances[network];
        return (
          <label
            key={network}
            className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 font-semibold text-text hover:bg-surface-bright has-[:checked]:bg-surface-bright"
          >
            <input
              type="radio"
              name={name}
              value={network}
              checked={current === network}
              onChange={() => onPick(network)}
              className="accent-accent"
            />
            <ChainLogo network={network} size="md" decorative />
            {SOURCE_LABEL[network]}
            {amount !== null ? (
              <span className="ml-auto font-medium tabular-nums text-text-secondary">
                {formatUsdcAmount(amount)}
              </span>
            ) : null}
          </label>
        );
      })}
    </fieldset>
  );
}
