import { ApiError, formatUsdc } from "@leaguefun/core";
import {
  Button,
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Modal,
  Select,
  Skeleton,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type {
  DailyReportCsvRow,
  DailyReportMoneySplit,
  DailyReportResponse,
  DailyReportSplit,
} from "../lib/api";
import { adminApi, unwrap } from "../lib/api";
import { dailyReportCsv, downloadCsv } from "../lib/csv";
import { adminQueryKeys, dailyReportQuery } from "../lib/queries";
import {
  monthLabel,
  recomputeRange,
  recomputeState,
  reportMonths,
} from "../lib/reports";

const NOTE_LABELS: Record<string, string> = {
  wallet_sync_errors: "Wallet sync errors",
  wallet_sync: "Wallet sync",
  base_indexer: "Base indexer",
  solana_indexer: "Solana indexer",
};

const METRIC_LABELS: Record<string, string> = {
  active_dau: "Active DAU",
  active_mau: "Active MAU",
  transacting_dau: "Transacting DAU",
  transacting_mau: "Transacting MAU",
  new_signups: "New signups",
  deposit_count: "Deposit count",
  deposit_volume: "Deposit volume",
  withdrawal_count: "Withdrawal count",
  withdrawal_volume: "Withdrawal volume",
  net_deposits: "Net deposits",
  protocol_fee_revenue: "Protocol fee revenue",
  pro_revenue: "PRO badge revenue",
  total_revenue: "Total revenue",
  free_entries: "Free entries",
  paid_entries: "Paid entries",
  free_to_paid_conversion_bps: "Free-to-paid conversion",
  revenue_per_transacting_user: "Revenue per transacting user",
  page_views: "Page views",
  visits: "Page views and visits",
};

function yesterdayUtcMonth(now = new Date()): string {
  const month = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  return month.toISOString().slice(0, 7);
}

function entryText(
  entries: [string, string][],
  labels: Record<string, string>,
) {
  return entries
    .map(
      ([key, value]) =>
        `${Object.hasOwn(labels, key) ? labels[key] : key}: ${value}`,
    )
    .sort((left, right) => left.localeCompare(right))
    .join("; ");
}

function visitsSource(source: string): string {
  if (source === "web_analytics") return "Web Analytics";
  return source;
}

function reportRows(report: DailyReportResponse): DailyReportCsvRow[] {
  return report.rows.map((row) => {
    const entries = Object.entries(report.missing[row.day] ?? {});
    const notes = entries.filter(([key]) => Object.hasOwn(NOTE_LABELS, key));
    const missing = entries.filter(([key]) => !Object.hasOwn(NOTE_LABELS, key));
    return {
      ...row,
      visits_source: visitsSource(row.visits_source),
      missing: entryText(missing, METRIC_LABELS),
      notes: entryText(notes, NOTE_LABELS),
    };
  });
}

function displayNumber(value: number | null): string {
  return value === null ? "—" : String(value);
}

function displayMoney(value: string | null): string {
  return value === null ? "—" : formatUsdc(BigInt(value));
}

function displayPercentage(value: number | null): string {
  return value === null ? "—" : `${(value / 100).toFixed(2)}%`;
}

function numberColumn(
  key: string,
  header: string,
  value: (row: DailyReportCsvRow) => number | null,
): DataTableColumn<DailyReportCsvRow> {
  return {
    key,
    header,
    align: "right",
    nowrap: true,
    sortValue: (row) => value(row),
    cell: (row) => displayNumber(value(row)),
  };
}

function textColumn(
  key: string,
  header: string,
  value: (row: DailyReportCsvRow) => string,
): DataTableColumn<DailyReportCsvRow> {
  return {
    key,
    header,
    nowrap: true,
    sortValue: (row) => value(row),
    cell: value,
  };
}

const CHAIN_PARTS = [
  ["base", "Base"],
  ["solana", "Solana"],
  ["total", "Total"],
] as const;

function splitColumns(
  key: string,
  label: string,
  value: (row: DailyReportCsvRow) => DailyReportSplit,
  format = displayNumber,
): DataTableColumn<DailyReportCsvRow>[] {
  return CHAIN_PARTS.map(([part, chain]) => ({
    key: `${key}-${part}`,
    header: `${label} (${chain})`,
    align: "right" as const,
    nowrap: true,
    sortValue: (row: DailyReportCsvRow) => value(row)[part],
    cell: (row: DailyReportCsvRow) => format(value(row)[part]),
  }));
}

function moneyColumns(
  key: string,
  label: string,
  value: (row: DailyReportCsvRow) => DailyReportMoneySplit,
): DataTableColumn<DailyReportCsvRow>[] {
  return CHAIN_PARTS.map(([part, chain]) => ({
    key: `${key}-${part}`,
    header: `${label} (${chain})`,
    align: "right" as const,
    nowrap: true,
    sortValue: (row: DailyReportCsvRow) => {
      const raw = value(row)[part];
      return raw == null ? null : BigInt(raw);
    },
    cell: (row: DailyReportCsvRow) => displayMoney(value(row)[part]),
  }));
}
const reportColumns: DataTableColumn<DailyReportCsvRow>[] = [
  textColumn("day", "Day", (row) => row.day),
  textColumn("computed-at", "Computed at (UTC)", (row) =>
    row.computed_at.replace("T", " ").replace("Z", ""),
  ),
  numberColumn("active-dau", "Active DAU", (row) => row.active_dau),
  numberColumn("active-mau", "Active MAU", (row) => row.active_mau),
  ...splitColumns(
    "transacting-dau",
    "Transacting DAU",
    (row) => row.transacting_dau,
  ),
  ...splitColumns(
    "transacting-mau",
    "Transacting MAU",
    (row) => row.transacting_mau,
  ),
  numberColumn("new-signups", "New signups", (row) => row.new_signups),
  ...splitColumns("deposit-count", "Deposit count", (row) => row.deposit_count),
  ...moneyColumns(
    "deposit-volume",
    "Deposit volume",
    (row) => row.deposit_volume,
  ),
  ...splitColumns(
    "withdrawal-count",
    "Withdrawal count",
    (row) => row.withdrawal_count,
  ),
  ...moneyColumns(
    "withdrawal-volume",
    "Withdrawal volume",
    (row) => row.withdrawal_volume,
  ),
  ...moneyColumns("net-deposits", "Net deposits", (row) => row.net_deposits),
  ...moneyColumns(
    "protocol-fee-revenue",
    "Protocol fee revenue",
    (row) => row.protocol_fee_revenue,
  ),
  ...moneyColumns("pro-revenue", "PRO badge revenue", (row) => row.pro_revenue),
  ...moneyColumns("total-revenue", "Total revenue", (row) => row.total_revenue),
  ...splitColumns("free-entries", "Free entries", (row) => row.free_entries),
  ...splitColumns("paid-entries", "Paid entries", (row) => row.paid_entries),
  ...splitColumns(
    "free-to-paid-conversion",
    "Free-to-paid conversion",
    (row) => row.free_to_paid_conversion_bps,
    displayPercentage,
  ),
  ...moneyColumns(
    "revenue-per-transacting-user",
    "Revenue per transacting user",
    (row) => row.revenue_per_transacting_user,
  ),
  numberColumn("page-views", "Page views", (row) => row.page_views),
  numberColumn("visits", "Visits", (row) => row.visits),
  textColumn(
    "visits-source",
    "Visits source",
    (row) => row.visits_source || "—",
  ),
  textColumn("missing", "Missing", (row) => row.missing || "—"),
  textColumn("notes", "Notes", (row) => row.notes || "—"),
];

function RecomputeControls({
  month,
  request,
}: {
  month: string;
  request: DailyReportResponse["recompute"];
}) {
  const [confirming, setConfirming] = useState(false);
  const queryClient = useQueryClient();
  const range = recomputeRange(month);
  const state = recomputeState(request);
  const recompute = useMutation({
    mutationFn: () => {
      if (!range)
        throw new Error("This month is before the report launch date.");
      return unwrap(adminApi.recomputeDailyReport(range));
    },
    onSuccess: (created) => {
      queryClient.setQueryData<DailyReportResponse>(
        adminQueryKeys.reports.daily(month),
        (current) => (current ? { ...current, recompute: created } : current),
      );
      setConfirming(false);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) {
        void queryClient.invalidateQueries({
          queryKey: adminQueryKeys.reports.daily(month),
        });
      }
    },
    retry: false,
  });

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        disabled={!range || state.active || recompute.isPending}
        onClick={() => {
          recompute.reset();
          setConfirming(true);
        }}
      >
        Recalculate this month
      </Button>
      {state.label ? (
        <p className="text-sm text-text-secondary" role="status">
          {state.label}
        </p>
      ) : null}
      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Recalculate this month"
      >
        <div className="flex flex-col gap-4">
          {range ? (
            <p className="text-sm text-text">
              {range.from} to {range.to}
            </p>
          ) : null}
          <p className="text-sm text-text-secondary">
            Recalculation may take several minutes.
          </p>
          {recompute.isError ? (
            <p className="text-sm text-danger" role="alert">
              {recompute.error.message}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              disabled={recompute.isPending}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>
            <Button
              loading={recompute.isPending}
              disabled={!range || recompute.isPending}
              onClick={() => recompute.mutate()}
            >
              Start recalculation
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export function ReportsPage() {
  const [latestMonth] = useState(yesterdayUtcMonth);
  const [month, setMonth] = useState(latestMonth);
  const [launchMonth, setLaunchMonth] = useState<string>();
  const report = useQuery(dailyReportQuery(month));
  const rows = report.data ? reportRows(report.data) : [];
  const reportLaunchMonth = report.data?.launch_month;
  if (reportLaunchMonth && reportLaunchMonth !== launchMonth) {
    setLaunchMonth(reportLaunchMonth);
  }
  const monthOptions = reportMonths(launchMonth, latestMonth, month).map(
    (value) => ({ value, label: monthLabel(value) }),
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="w-56">
        <Select
          label="Report month"
          value={month}
          options={monthOptions}
          onChange={(event) => {
            if (event.target.value) setMonth(event.target.value);
          }}
        />
      </div>
      <RecomputeControls
        month={month}
        request={report.data?.recompute ?? null}
      />
      <Card
        title="Daily KPI report"
        action={
          <Button
            disabled={rows.length === 0}
            onClick={() => {
              downloadCsv(`league-fun-kpi-${month}.csv`, dailyReportCsv(rows));
            }}
          >
            Download CSV
          </Button>
        }
      >
        {report.isPending ? (
          <Skeleton className="h-48 w-full" />
        ) : report.isError ? (
          <ErrorState
            message={`Report failed to load: ${report.error.message}`}
            onRetry={() => void report.refetch()}
          />
        ) : rows.length === 0 ? (
          <EmptyState
            title="No report rows for this month"
            description="Select another month or check again after the next report run."
          />
        ) : (
          <DataTable
            columns={reportColumns}
            rows={rows}
            rowKey={(row) => row.day}
            minWidth="lg"
            label="Daily KPI report"
            headerCase="sentence"
          />
        )}
      </Card>
    </div>
  );
}
