import { shortenHex } from "@leaguefun/core";
import {
  Badge,
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Skeleton,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { AdminChainReport } from "../lib/api";
import {
  forecastReadError,
  nativeBalance,
  signerTone,
  statusTone,
  usdcOrUnknown,
} from "../lib/chainPresentation";
import { chainsQuery } from "../lib/queries";

const columns: DataTableColumn<AdminChainReport>[] = [
  {
    key: "chain",
    header: "Chain",
    sortValue: (chain) => chain.name,
    cell: (chain) => (
      <Link
        className="font-semibold text-text hover:text-accent"
        to={`/chains/${encodeURIComponent(chain.key)}`}
      >
        {chain.name}
        <span className="block text-xs font-normal text-text-muted">
          {chain.key}
        </span>
      </Link>
    ),
  },
  {
    key: "status",
    header: "Status",
    sortValue: (chain) =>
      chain.status === "read_error"
        ? "read error"
        : chain.paused
          ? "paused"
          : "live",
    cell: (chain) => (
      <Badge dot tone={statusTone(chain)}>
        {chain.status === "read_error"
          ? "read error"
          : chain.paused
            ? "paused"
            : "live"}
      </Badge>
    ),
  },
  {
    key: "version",
    header: "Contract version",
    sortValue: (chain) => chain.version,
    cell: (chain) => (
      <code className="text-xs text-text-secondary">
        {chain.version ? shortenHex(chain.version) : "—"}
      </code>
    ),
  },
  {
    key: "treasury",
    header: "Allocable treasury",
    align: "right",
    sortValue: (chain) =>
      chain.allocable == null ? null : BigInt(chain.allocable),
    cell: (chain) => usdcOrUnknown(chain.allocable),
  },
  {
    key: "seeds",
    header: "Seed estimate · 7 days",
    align: "right",
    sortValue: (chain) =>
      chain.forecast_known ? BigInt(chain.seeds_seven_days) : null,
    cell: (chain) =>
      chain.forecast_known ? usdcOrUnknown(chain.seeds_seven_days) : "Unknown",
  },
  {
    key: "runway",
    header: "Treasury runway",
    sortValue: (chain) =>
      !chain.forecast_known ? null : (chain.first_short_at ?? "covered"),
    cell: (chain) =>
      !chain.forecast_known ? (
        <span className="text-danger" title={forecastReadError(chain)}>
          Unknown
          <span className="block text-xs text-text-muted">
            {forecastReadError(chain)}
          </span>
        </span>
      ) : chain.first_short_at ? (
        <span className="text-danger">
          Short {new Date(chain.first_short_at).toLocaleDateString()}
        </span>
      ) : (
        <span className="text-success">Covered 7 days</span>
      ),
  },
  {
    key: "sponsored",
    header: "Sponsored leagues",
    sortValue: (chain) => chain.sponsored_underfunded,
    cell: (chain) => (
      <span>
        {chain.sponsored_open} open ·{" "}
        <span
          className={
            chain.sponsored_underfunded ? "text-danger" : "text-text-secondary"
          }
        >
          {chain.sponsored_underfunded} underfunded
        </span>
        <span className="block text-xs text-text-muted">
          {usdcOrUnknown(chain.sponsorship_gap)} sponsor-wallet gap
        </span>
      </span>
    ),
  },
  {
    key: "signer",
    header: "Signer",
    sortValue: (chain) => chain.signer.days_left,
    cell: (chain) => (
      <div className="flex flex-col items-start gap-1">
        <Badge tone={signerTone(chain)}>
          {chain.signer.level === "unknown" ? "Unknown" : chain.signer.level}
        </Badge>
        <span className="text-xs text-text-secondary">
          {nativeBalance(chain)} ·{" "}
          {chain.signer.days_left == null
            ? "—"
            : `${chain.signer.days_left.toFixed(1)} days`}
        </span>
      </div>
    ),
  },
];

export function ChainsPage() {
  const query = useQuery(chainsQuery());
  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="font-display text-3xl font-bold text-text">Chains</h1>
        <p className="mt-1 text-sm text-text-secondary">
          Treasury, signer and contract health for every configured deployment.
        </p>
      </div>
      {query.isPending ? (
        <Card>
          <Skeleton className="h-64 w-full" />
        </Card>
      ) : query.isError ? (
        <ErrorState
          message={`Chains failed to load: ${query.error.message}`}
          onRetry={() => void query.refetch()}
        />
      ) : query.data.chains.length === 0 ? (
        <EmptyState
          title="No chains configured"
          description="Configured deployments appear here."
        />
      ) : (
        <>
          {query.data.has_alerts ? (
            <Card title="Chain alerts">
              <div className="flex flex-col gap-2">
                {query.data.chains
                  .filter(
                    (chain) =>
                      chain.alerts.length > 0 || chain.status === "read_error",
                  )
                  .map((chain) => (
                    <Link
                      key={chain.key}
                      className="text-sm text-danger hover:underline"
                      to={`/chains/${encodeURIComponent(chain.key)}`}
                    >
                      {chain.name}:{" "}
                      {chain.status === "read_error"
                        ? chain.read_errors.join("; ")
                        : chain.alerts
                            .map((alert) => alert.kind.replace("_", " "))
                            .join(", ")}
                    </Link>
                  ))}
              </div>
            </Card>
          ) : null}
          <Card>
            <DataTable
              columns={columns}
              rows={query.data.chains}
              rowKey={(row) => row.key}
              minWidth="lg"
              label="Configured chains"
            />
          </Card>
        </>
      )}
    </div>
  );
}
