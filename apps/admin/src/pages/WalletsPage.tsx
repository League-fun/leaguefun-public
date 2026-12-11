import { formatDateTime } from "@leaguefun/core";
import {
  Button,
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Skeleton,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { UnresolvedWallets } from "../lib/api";
import { unresolvedWalletsQuery } from "../lib/queries";

/** Matches the backend default (apps/api/api/handlers/admin_wallets.go). */
const PAGE_SIZE = 50;

type WalletEntry = UnresolvedWallets["entries"][number];

const walletColumns: DataTableColumn<WalletEntry>[] = [
  {
    key: "privy_user_id",
    header: "Privy DID",
    sortValue: (entry) => entry.privy_user_id,
    cell: (entry) => (
      <code className="text-text-secondary">{entry.privy_user_id}</code>
    ),
  },
  {
    key: "bucket",
    header: "Bucket",
    sortValue: (entry) => entry.bucket,
    cell: (entry) => <span className="text-text">{entry.bucket}</span>,
  },
  {
    key: "attempts",
    header: "Attempts",
    align: "right",
    sortValue: (entry) => entry.attempts,
    cell: (entry) => <span className="text-text">{entry.attempts}</span>,
  },
  {
    key: "last_attempt_at",
    header: "Last attempt",
    sortValue: (entry) => entry.last_attempt_at,
    cell: (entry) => (
      <span className="text-text-secondary">
        {entry.last_attempt_at === null
          ? "—"
          : formatDateTime(entry.last_attempt_at)}
      </span>
    ),
  },
];
export function WalletsPage() {
  const [offset, setOffset] = useState(0);
  const wallets = useQuery(
    unresolvedWalletsQuery({ limit: PAGE_SIZE, offset }),
  );

  const total = wallets.data?.total ?? 0;
  const hasPrev = offset > 0;
  const hasNext = offset + PAGE_SIZE < total;
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + PAGE_SIZE, total);

  return (
    <Card title="Unresolved wallets">
      {wallets.isPending ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : wallets.isError ? (
        <ErrorState
          message={`Unresolved wallets failed to load: ${wallets.error.message}`}
          onRetry={() => void wallets.refetch()}
        />
      ) : wallets.data.total === 0 ? (
        <EmptyState
          title="All wallets resolved"
          description="Every registered user has a recorded wallet address."
        />
      ) : (
        <div className="flex flex-col gap-6">
          <div className="flex flex-wrap gap-3">
            <span className="rounded-md bg-surface-raised px-3 py-2 text-sm text-text">
              Total: <strong>{wallets.data.total}</strong>
            </span>
            <span className="rounded-md bg-surface-raised px-3 py-2 text-sm text-text">
              {wallets.data.stuck_attempts}+ attempts:{" "}
              <strong>{wallets.data.stuck}</strong>
            </span>
            {Object.entries(wallets.data.buckets)
              .filter(([, count]) => count > 0)
              .map(([bucket, count]) => (
                <span
                  key={bucket}
                  className="rounded-md bg-surface-raised px-3 py-2 text-sm text-text-secondary"
                >
                  {bucket}: <strong className="text-text">{count}</strong>
                </span>
              ))}
          </div>
          <DataTable
            columns={walletColumns}
            rows={wallets.data.entries}
            rowKey={(entry) => entry.privy_user_id}
            minWidth="sm"
            label="Wallet resolution attempts"
          />
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-text-secondary">
              Showing {rangeStart}–{rangeEnd} of {total}
            </span>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={!hasPrev}
                onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
              >
                Previous
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!hasNext}
                onClick={() => setOffset((o) => o + PAGE_SIZE)}
              >
                Next
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
