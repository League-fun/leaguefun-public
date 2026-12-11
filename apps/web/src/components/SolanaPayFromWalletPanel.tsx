import {
  formatSol,
  formatUsdcAmount,
  payFromWalletFailure,
  SOLANA_PAY_FROM_WALLET_COPY,
  solanaUsdcBalanceQuery,
  validatePayAmount,
} from "@leaguefun/core";
import { Button, Input, Spinner } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useChains } from "../hooks/useChains";
import { useSolanaPayFromWallet } from "../hooks/useSolanaPayFromWallet";
import { solanaRpc } from "../lib/solanaRpc";
import { ChainLogo } from "./ChainLogo";

/**
 * "Pay from your wallet" on Solana: a wallet the player brought, such as the
 * Seeker wallet, sends USDC to the League.fun Solana wallet. The player enters
 * an amount and reviews the transfer. Then one tap opens the wallet, which
 * asks for one approval and pays the network fee in SOL.
 */
export function SolanaPayFromWalletPanel({ source }: { source: string }) {
  const copy = SOLANA_PAY_FROM_WALLET_COPY;
  const chains = useChains();
  const mint = chains?.find((c) => c.encoding === "solana")?.payment_token;
  const balance = useQuery(
    solanaUsdcBalanceQuery(
      solanaRpc,
      { owner: source, mint: mint ?? "" },
      mint !== undefined,
    ),
  );
  const held = balance.data ?? null;
  const pay = useSolanaPayFromWallet(source);
  const [amountText, setAmountText] = useState("");
  const [issue, setIssue] = useState<string | null>(null);
  const failure = pay.error ? payFromWalletFailure(pay.error) : null;

  const submit = () => {
    const checked = validatePayAmount({ amountText, balance: held });
    if (!checked.ok) {
      setIssue(checked.message);
      return;
    }
    setIssue(null);
    void pay.review(checked.amount);
  };

  return (
    <section aria-label={copy.title} className="flex flex-col gap-4 text-left">
      <h3 className="text-base font-semibold text-text">{copy.title}</h3>
      <div className="w-full rounded-md bg-surface-bright p-3">
        <p className="text-xs text-text-muted uppercase tracking-wide">
          Your wallet
        </p>
        <p className="mt-1 flex items-start gap-2 break-all font-mono text-xs text-text-secondary">
          <ChainLogo network="solana" />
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
      <p className="text-sm text-text-secondary">{copy.body}</p>
      {pay.sendingElsewhere ? (
        <p role="status" className="text-sm text-text-secondary">
          A payment from this wallet is on its way. Wait for it before you pay
          again.
        </p>
      ) : null}
      {pay.phase === "idle" || pay.phase === "reviewing" ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (pay.phase === "idle") submit();
          }}
        >
          <Input
            label="Amount"
            placeholder="0.00"
            inputMode="decimal"
            value={amountText}
            onChange={(event) => setAmountText(event.target.value)}
            disabled={
              pay.phase === "reviewing" || pay.latched || pay.sendingElsewhere
            }
            autoComplete="off"
          />
          {issue ? (
            <p role="alert" className="text-sm text-danger">
              {issue}
            </p>
          ) : null}
          <Button
            type="submit"
            fullWidth
            disabled={
              pay.phase === "reviewing" || pay.latched || pay.sendingElsewhere
            }
          >
            {pay.phase === "reviewing" ? "Checking…" : "Review"}
          </Button>
        </form>
      ) : null}
      {pay.prepared &&
      (pay.phase === "ready" || pay.phase === "sending") &&
      !pay.latched ? (
        <div className="flex flex-col gap-3">
          <div className="w-full rounded-md bg-surface-bright p-3">
            <p className="text-sm text-text">
              {`Move ${formatUsdcAmount(pay.prepared.amount)} to your League.fun wallet`}
            </p>
            <p className="mt-1 break-all font-mono text-xs text-text-secondary">
              {pay.prepared.to}
            </p>
            {pay.prepared.createsAccount ? (
              <p className="mt-2 text-xs text-text-secondary">
                {`This first payment also opens the USDC account of your League.fun wallet. Your wallet pays ${formatSol(pay.prepared.accountRent, "up")} for it, once.`}
              </p>
            ) : null}
          </div>
          {pay.phase === "sending" ? (
            <p className="flex items-center gap-2 text-xs text-text-muted">
              <Spinner size="sm" />
              Approve in your wallet…
            </p>
          ) : null}
          <Button
            fullWidth
            disabled={pay.phase === "sending"}
            onClick={() => void pay.confirm()}
          >
            Approve in your wallet
          </Button>
          <Button
            variant="ghost"
            fullWidth
            disabled={pay.phase === "sending"}
            onClick={pay.reset}
          >
            Change the amount
          </Button>
        </div>
      ) : null}
      {failure ? (
        <div role="alert" className="rounded-md bg-danger-soft p-3">
          <p className="text-sm font-semibold text-text">{failure.title}</p>
          <p className="mt-1 text-xs text-text-secondary">{failure.body}</p>
        </div>
      ) : null}
      {pay.latched ? (
        <p role="status" className="text-sm text-text-secondary">
          Your last payment from this wallet may have been sent. Check your
          League.fun wallet balance. You can pay again in two minutes.
        </p>
      ) : null}
      {pay.phase === "done" && pay.prepared ? (
        <p role="status" className="text-sm text-text-secondary">
          {`${formatUsdcAmount(pay.prepared.amount)} arrived in your League.fun wallet.`}
        </p>
      ) : null}
    </section>
  );
}
