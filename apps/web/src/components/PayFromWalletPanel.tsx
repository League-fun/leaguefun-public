import {
  formatUsdcAmount,
  type PayFromWalletCopy,
  payFromWalletFailure,
  usdcBalanceQuery,
  validatePayAmount,
} from "@leaguefun/core";
import { Button, Input, Spinner } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { usePayFromWallet } from "../hooks/usePayFromWallet";
import { publicClient, usdcAddress, ZERO_ADDRESS } from "../lib/chain";
import { ChainLogo } from "./ChainLogo";

/** A join short of USDC. The join flow moves `shortfall`. */
export interface JoinPayment {
  shortfall: bigint;
  /** A signed payment that can still land. The join finishes it first. */
  signed?: bigint | null;
  onPay: (from: `0x${string}`) => void;
}

/**
 * "Pay from your wallet": the brought wallet signs once and the League.fun
 * wallet receives. In a join the join flow moves the shortfall; elsewhere
 * the player enters an amount.
 */
export function PayFromWalletPanel({
  source,
  walletAddress,
  join,
  copy,
}: {
  source: `0x${string}`;
  walletAddress: `0x${string}`;
  join?: JoinPayment | undefined;
  /** Core's `payFromWalletCopy` for this surface. */
  copy: PayFromWalletCopy;
}) {
  const balance = useQuery(
    usdcBalanceQuery(
      publicClient,
      { usdcAddress: usdcAddress ?? ZERO_ADDRESS, owner: source },
      usdcAddress !== null,
    ),
  );
  const held = balance.data ?? null;

  return (
    <section aria-label={copy.title} className="flex flex-col gap-4 text-left">
      <h3 className="text-base font-semibold text-text">{copy.title}</h3>
      <div className="w-full rounded-md bg-surface-bright p-3">
        <p className="text-xs text-text-muted uppercase tracking-wide">
          Your wallet
        </p>
        <p className="mt-1 flex items-start gap-2 break-all font-mono text-xs text-text-secondary">
          <ChainLogo network="base" />
          {source}
        </p>
        <p className="mt-2 text-sm text-text">
          {held !== null
            ? `Balance: ${formatUsdcAmount(held)}`
            : balance.isError
              ? "Balance unavailable"
              : "Reading balance…"}
        </p>
      </div>
      {join ? (
        <JoinPay source={source} held={held} join={join} copy={copy} />
      ) : (
        <AmountPay source={source} held={held} walletAddress={walletAddress} />
      )}
    </section>
  );
}

function JoinPay({
  source,
  held,
  join,
  copy,
}: {
  source: `0x${string}`;
  held: bigint | null;
  join: JoinPayment;
  copy: PayFromWalletCopy;
}) {
  const signed = join.signed ?? null;
  const amount = signed ?? join.shortfall;
  const short = held !== null && held < amount;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-text-secondary">
        {signed === null
          ? copy.joinNote
          : `You signed a payment of ${formatUsdcAmount(signed)}. It is sent before anything new is signed.`}
      </p>
      {short ? (
        <p role="alert" className="text-sm text-danger">
          {`This wallet holds less than ${formatUsdcAmount(amount)}.`}
        </p>
      ) : null}
      <Button
        fullWidth
        disabled={held === null || short}
        onClick={() => join.onPay(source)}
      >
        {signed === null
          ? `Pay ${formatUsdcAmount(amount)}`
          : `Finish the signed payment of ${formatUsdcAmount(amount)}`}
      </Button>
    </div>
  );
}

function AmountPay({
  source,
  held,
  walletAddress,
}: {
  source: `0x${string}`;
  held: bigint | null;
  walletAddress: `0x${string}`;
}) {
  const pay = usePayFromWallet(source, walletAddress);
  const [amountText, setAmountText] = useState("");
  const [issue, setIssue] = useState<string | null>(null);
  const failure = pay.error ? payFromWalletFailure(pay.error) : null;
  const saved = pay.saved;

  const submit = () => {
    const checked = validatePayAmount({ amountText, balance: held });
    if (!checked.ok) {
      setIssue(checked.message);
      return;
    }
    setIssue(null);
    void pay.run(checked.amount);
  };

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pay.busy && !saved) submit();
      }}
    >
      <Input
        label="Amount"
        placeholder="0.00"
        inputMode="decimal"
        value={amountText}
        onChange={(event) => setAmountText(event.target.value)}
        disabled={pay.busy}
        autoComplete="off"
      />
      {issue ? (
        <p role="alert" className="text-sm text-danger">
          {issue}
        </p>
      ) : null}
      {pay.busy ? (
        <p className="flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />
          Sign in your wallet…
        </p>
      ) : null}
      {failure ? (
        <div role="alert" className="rounded-md bg-danger-soft p-3">
          <p className="text-sm font-semibold text-text">{failure.title}</p>
          <p className="mt-1 text-xs text-text-secondary">{failure.body}</p>
        </div>
      ) : null}
      {pay.result ? (
        <p role="status" className="text-sm text-text-secondary">
          {`${formatUsdcAmount(pay.result.amount)} arrived in your League.fun wallet.`}
        </p>
      ) : null}
      {saved && !pay.busy ? (
        <div className="flex flex-col gap-2 rounded-md bg-warn/10 p-3">
          <p className="text-sm text-text-secondary">
            {`You signed a payment of ${formatUsdcAmount(BigInt(saved.value))}. Finish it before you pay again.`}
          </p>
          <Button
            variant="ghost"
            fullWidth
            onClick={() => void pay.run(BigInt(saved.value))}
          >
            Finish the signed payment
          </Button>
        </div>
      ) : null}
      <Button type="submit" fullWidth disabled={pay.busy || saved !== null}>
        Pay
      </Button>
    </form>
  );
}
