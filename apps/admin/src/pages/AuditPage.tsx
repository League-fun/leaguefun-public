import { formatDateTime } from "@leaguefun/core";
import {
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Skeleton,
} from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import type { AuditEntry } from "../lib/api";
import { auditLogQuery } from "../lib/queries";

const auditColumns: DataTableColumn<AuditEntry>[] = [
  {
    key: "created_at",
    header: "When",
    nowrap: true,
    sortValue: (entry) => entry.created_at,
    cell: (entry) => (
      <span className="text-text-secondary">
        {formatDateTime(entry.created_at)}
      </span>
    ),
  },
  {
    key: "admin_name",
    header: "Admin",
    sortValue: (entry) => entry.admin_name,
    cell: (entry) => <span className="text-text">{entry.admin_name}</span>,
  },
  {
    key: "action",
    header: "Action",
    sortValue: (entry) => entry.action,
    cell: (entry) => (
      <code className="text-text-secondary">{entry.action}</code>
    ),
  },
  {
    key: "target",
    header: "Target",
    sortValue: (entry) => entry.target_username,
    cell: (entry) => (
      <span className="text-text">
        {entry.target_username ?? <span className="text-text-muted">—</span>}
      </span>
    ),
  },
  {
    key: "detail",
    header: "Detail",
    sortValue: (entry) => entry.detail,
    cell: (entry) => (
      <span className="text-text-secondary">
        {entry.detail ?? <span className="text-text-muted">—</span>}
      </span>
    ),
  },
];

export function AuditPage() {
  const audit = useQuery(auditLogQuery());

  return (
    <Card title="Audit log">
      {audit.isPending ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : audit.isError ? (
        <ErrorState
          message={`Audit log failed to load: ${audit.error.message}`}
          onRetry={() => void audit.refetch()}
        />
      ) : audit.data.length === 0 ? (
        <EmptyState
          title="No admin actions yet"
          description="Privileged actions taken through this panel or the admin API land here."
        />
      ) : (
        <DataTable
          columns={auditColumns}
          rows={audit.data}
          rowKey={(entry) => entry.id}
          minWidth="md"
          label="Admin audit log"
        />
      )}
    </Card>
  );
}
