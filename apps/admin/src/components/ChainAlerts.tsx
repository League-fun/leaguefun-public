import { formatUsdcAmount, parseAtomic } from "@leaguefun/core";
import { Badge, Card, ErrorState, Skeleton } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { nativeBalance, signerTone } from "../lib/chainPresentation";
import { chainsQuery } from "../lib/queries";

export function ChainAlerts() {
  const query = useQuery(chainsQuery());
  if (query.isPending) return <Skeleton className="h-36 w-full" />;
  if (query.isError) {
    return (
      <ErrorState
        message={`Chain alerts failed to load: ${query.error.message}`}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const alerts = query.data.chains.flatMap((chain) =>
    chain.alerts.map((alert) => ({ chain, alert })),
  );
  const readErrors = query.data.chains.filter(
    (chain) => chain.status === "read_error",
  );
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card title="Chain alerts · next 7 days" className="lg:col-span-2">
        {alerts.length === 0 && readErrors.length === 0 ? (
          <p className="text-sm text-text-secondary">
            No chain falls short in the next 7 days.
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            {readErrors.map((chain) => (
              <div
                key={`${chain.key}-read-error`}
                className="border-b border-line pb-4"
              >
                <Badge tone={chain.forecast_known ? "warn" : "danger"}>
                  {chain.forecast_known ? "Read error" : "Forecast unknown"}
                </Badge>
                <p className="mt-2 text-sm text-text-secondary">
                  Could not read {chain.name}: {chain.read_errors.join("; ")}.
                  {chain.forecast_known
                    ? " The treasury forecast is still known."
                    : " The forecast is unknown."}
                </p>
                <Link
                  className="mt-2 inline-block text-sm font-semibold text-accent hover:underline"
                  to={`/chains/${encodeURIComponent(chain.key)}`}
                >
                  Open chain
                </Link>
              </div>
            ))}
            {alerts.map(({ chain, alert }) => (
              <div
                key={`${chain.key}-${alert.kind}`}
                className="border-b border-line pb-4 last:border-0 last:pb-0"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={alert.level === "critical" ? "danger" : "warn"}>
                    {alert.kind === "treasury_short"
                      ? "Treasury short"
                      : alert.level === "critical"
                        ? "Fund now"
                        : "Fund soon"}
                  </Badge>
                  <span className="font-semibold text-text">{chain.name}</span>
                </div>
                {alert.kind === "treasury_short" ? (
                  <p className="mt-2 text-sm text-text-secondary">
                    First uncovered seed{" "}
                    {formatUsdcAmount(parseAtomic(alert.seed) ?? 0n)} at{" "}
                    {alert.at ? new Date(alert.at).toLocaleString() : "—"}.
                    Allocable{" "}
                    {formatUsdcAmount(parseAtomic(alert.allocable) ?? 0n)}
                    {"; "}
                    7-day total{" "}
                    {formatUsdcAmount(parseAtomic(alert.seven_day_total) ?? 0n)}
                    {"; "}
                    minimum top-up{" "}
                    {formatUsdcAmount(parseAtomic(alert.minimum_top_up) ?? 0n)}.
                  </p>
                ) : (
                  <p className="mt-2 text-sm text-text-secondary">
                    Empty{" "}
                    {alert.empty_at
                      ? new Date(alert.empty_at).toLocaleString()
                      : "—"}
                    . Fund {nativeBalance(chain, alert.fund_30_days_atomic)} for
                    30 days.
                  </p>
                )}
                <Link
                  className="mt-2 inline-block text-sm font-semibold text-accent hover:underline"
                  to={`/chains/${encodeURIComponent(chain.key)}/ops/${alert.kind === "treasury_short" ? "top-up-treasury" : "fund-signer"}`}
                >
                  Open operation
                </Link>
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card title="Signers">
        {query.data.chains.length === 0 ? (
          <p className="text-sm text-text-secondary">
            No chain signers configured.
          </p>
        ) : (
          <div className="flex flex-col gap-3">
            {query.data.chains.map((chain) => (
              <div key={chain.key} className="text-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-text">{chain.name}</span>
                  <Badge tone={signerTone(chain)}>
                    {chain.signer.level === "unknown"
                      ? "Unknown"
                      : chain.signer.level}
                  </Badge>
                </div>
                <p className="mt-1 text-text-secondary">
                  {nativeBalance(chain)} · {chain.signer.operations_left ?? "—"}{" "}
                  ops ·{" "}
                  {chain.signer.days_left == null
                    ? "—"
                    : `${chain.signer.days_left.toFixed(1)} days`}
                </p>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
