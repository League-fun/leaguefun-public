import {
  formatUsdcAmount,
  type SweepError,
  sendStepLabel,
  shortenHex,
} from "@leaguefun/core";
import { Badge, Button, Card, Spinner } from "@leaguefun/ui";
import { useOrphanRecovery } from "../hooks/useOrphanRecovery";
import { explorerTxUrl } from "../lib/chain";
import { ChainLogo } from "./ChainLogo";

/**
 * Offers to sweep USDC stranded on a duplicate embedded wallet into the wallet
 * this session plays with.
 *
 * Renders nothing unless the logged-in DID owns a second embedded wallet that
 * holds USDC — core's `sweepEligibility` decides. That condition is also the
 * proof the sweep can be signed: Privy signs for exactly the wallets on the
 * DID. Core's `orphanSweep.ts` header has the rest.
 */

const STEP_LABEL: Record<string, string> = {
  preflight: "Checking the balance…",
  send: sendStepLabel("league"),
  verify: "Verifying on-chain…",
};

export function RecoverFundsCard() {
  const recovery = useOrphanRecovery();
  const { orphans, destination, result } = recovery;

  // A landed sweep keeps the card up for its receipt, even though the re-scan
  // has correctly emptied the orphan list underneath it.
  if (orphans.length === 0 && !result) return null;

  return (
    <div className="flex flex-col gap-2">
      {result ? <SweepReceipt result={result} /> : null}
      {orphans.map((orphan) => (
        <OrphanRow
          key={orphan.address}
          address={orphan.address}
          amount={orphan.amount}
          destination={destination}
          recovery={recovery}
        />
      ))}
    </div>
  );
}

function SweepReceipt({
  result,
}: {
  result: NonNullable<ReturnType<typeof useOrphanRecovery>["result"]>;
}) {
  const txUrl = result.hash ? explorerTxUrl(result.hash) : null;
  return (
    <Card padding="sm">
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="success">Recovered</Badge>
        <p className="min-w-0 flex-1 text-sm text-text-secondary">
          <span className="font-semibold text-accent tabular-nums">
            {formatUsdcAmount(result.amount)}
          </span>{" "}
          {result.outcome === "confirmed_after_timeout"
            ? "was already on its way — the transfer confirmed on-chain."
            : "is on its way to your main wallet."}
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
    </Card>
  );
}

function OrphanRow({
  address,
  amount,
  destination,
  recovery,
}: {
  address: `0x${string}`;
  amount: bigint;
  destination: `0x${string}` | null;
  recovery: ReturnType<typeof useOrphanRecovery>;
}) {
  const busy = recovery.recovering === address;
  const error = busy || !recovery.recovering ? recovery.error : null;

  return (
    <Card padding="sm">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-text-muted uppercase tracking-wide">
            Funds on a second wallet
          </p>
          <p className="font-display text-2xl font-bold text-accent tabular-nums">
            {formatUsdcAmount(amount)}
          </p>
          <p className="mt-1 text-xs text-text-muted">
            Sitting on <ChainLogo network="base" className="align-middle" />{" "}
            <span className="tabular-nums">{shortenHex(address, 6, 4)}</span>,
            an older wallet on your account.
            {destination ? (
              <>
                {" "}
                Move it to your main wallet,{" "}
                <ChainLogo network="base" className="align-middle" />{" "}
                <span className="break-all font-mono">{destination}</span>, to
                use it in leagues. We cover the gas.
              </>
            ) : null}
          </p>
        </div>
        <Button
          size="lg"
          onClick={() => void recovery.recover(address)}
          loading={busy}
          disabled={busy || destination === null}
        >
          {busy ? "Recovering…" : "Recover funds"}
        </Button>
      </div>

      {busy && recovery.step ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-text-muted">
          <Spinner size="sm" />
          {STEP_LABEL[recovery.step] ?? "Working…"}
        </p>
      ) : null}

      {error ? (
        <SweepErrorNotice
          error={error}
          onRetry={() => void recovery.recover(address)}
          onDismiss={recovery.reset}
        />
      ) : null}
    </Card>
  );
}

/**
 * Same shape as `ClaimErrorNotice`: the retry button exists only when core
 * marked the failure retryable. A possibly-broadcast transfer must never grow
 * a resend button, because a transfer resent is money sent twice.
 */
function SweepErrorNotice({
  error,
  onRetry,
  onDismiss,
}: {
  error: SweepError;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  return (
    <div role="alert" className="mt-3 rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">
        The recovery didn't go through
      </p>
      <p className="mt-1 text-xs text-text-secondary">{error.message}</p>
      <div className="mt-2 flex items-center gap-2">
        {error.retryable ? (
          <Button size="sm" onClick={onRetry}>
            Try again
          </Button>
        ) : (
          <Badge tone="warn">Don't resend — check back shortly</Badge>
        )}
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
