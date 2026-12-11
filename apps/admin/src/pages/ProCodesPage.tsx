import { formatDateTime } from "@leaguefun/core";
import {
  Badge,
  type BadgeTone,
  Button,
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  Modal,
  Select,
  Skeleton,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  adminApi,
  type ProCode,
  type ProCodeBatch,
  type ProCodeBatchSummary,
  type ProCodeStatus,
  unwrapMutation,
} from "../lib/api";
import { downloadCsv, proCodeLink, proCodesToCsv } from "../lib/csv";
import {
  batchIssue,
  fetchAllProCodes,
  MAX_PRO_CODE_BATCH,
  PRO_CODE_PAGE_SIZE,
  PRO_CODE_PRESETS,
  type ProCodeListFilter,
} from "../lib/proCodes";
import {
  adminQueryKeys,
  proCodeBatchesQuery,
  proCodesQuery,
} from "../lib/queries";

/**
 * Single-use codes that grant the PRO badge, for contests
 * (docs/DECISIONS.md, 2026-11-26). A winner opens the code's link on the
 * player app and redeems it after sign-in.
 */

const PLAYER_APP_URL =
  import.meta.env.VITE_PLAYER_APP_URL ?? "http://localhost:5173";

const STATUS: Record<ProCodeStatus, { label: string; tone: BadgeTone }> = {
  free: { label: "Unused", tone: "accent" },
  redeemed: { label: "Redeemed", tone: "success" },
  revoked: { label: "Revoked", tone: "danger" },
};

export function ProCodesPage() {
  const [created, setCreated] = useState<ProCodeBatch | null>(null);
  return (
    <div className="flex flex-col gap-6">
      <GenerateCard onCreated={setCreated} />
      {created ? (
        <NewBatchCard batch={created} onDismiss={() => setCreated(null)} />
      ) : null}
      <CodesCard />
    </div>
  );
}

function GenerateCard({
  onCreated,
}: {
  onCreated: (batch: ProCodeBatch) => void;
}) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");
  const [count, setCount] = useState("10");
  // A double click must not generate two batches.
  const sending = useRef(false);
  const create = useMutation({
    mutationFn: (body: { count: number; label: string }) =>
      unwrapMutation(adminApi.createProCodes(body.count, body.label)),
    onSuccess: (batch) => {
      onCreated(batch);
      setLabel("");
      void queryClient.invalidateQueries({
        queryKey: adminQueryKeys.proCodes.all(),
      });
    },
  });
  const issue = batchIssue(Number(count), label);

  return (
    <Card title="Generate PRO codes">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (issue || sending.current) return;
          sending.current = true;
          create.mutate(
            { count: Number(count), label: label.trim() },
            {
              onSettled: () => {
                sending.current = false;
              },
            },
          );
        }}
      >
        <p className="text-sm text-text-secondary">
          Each code grants one player the PRO badge for free, with the same
          perks as a purchase. A code works once.
        </p>
        <Input
          label="Campaign"
          placeholder="CCG contest, December"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
        <div className="flex flex-wrap items-end gap-3">
          {PRO_CODE_PRESETS.map((preset) => (
            <Button
              key={preset}
              type="button"
              variant={count === String(preset) ? "primary" : "ghost"}
              aria-pressed={count === String(preset)}
              onClick={() => setCount(String(preset))}
            >
              {preset}
            </Button>
          ))}
          <div className="w-36">
            <Input
              label="Number of codes"
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_PRO_CODE_BATCH}
              value={count}
              onChange={(event) => setCount(event.target.value)}
            />
          </div>
        </div>
        {issue && label !== "" ? (
          <p className="text-sm text-warn">{issue}</p>
        ) : null}
        {create.isError ? (
          <p role="alert" className="text-sm text-danger">
            Failed: {create.error.message}
          </p>
        ) : null}
        <div>
          <Button
            type="submit"
            loading={create.isPending}
            disabled={issue !== null}
          >
            Generate {Number(count) > 0 ? Number(count) : ""} codes
          </Button>
        </div>
      </form>
    </Card>
  );
}

function NewBatchCard({
  batch,
  onDismiss,
}: {
  batch: ProCodeBatch;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const lines = batch.codes.map(
    (c) => `${c.code}\t${proCodeLink(PLAYER_APP_URL, c.code)}`,
  );
  return (
    <Card title={`New batch: ${batch.label}`}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-text-secondary">
          {batch.codes.length} codes. Send each winner one code or its link.
        </p>
        <pre
          data-testid="new-batch-codes"
          className="max-h-72 overflow-auto whitespace-pre rounded-md bg-surface-bright p-3 text-xs text-text"
        >
          {lines.join("\n")}
        </pre>
        <div className="flex flex-wrap gap-3">
          <Button
            onClick={() =>
              void navigator.clipboard
                .writeText(lines.join("\n"))
                .then(() => setCopied(true))
            }
          >
            {copied ? "Copied" : "Copy codes and links"}
          </Button>
          <Button
            variant="ghost"
            onClick={() =>
              downloadCsv(
                `pro-codes-${batch.label}.csv`,
                proCodesToCsv(batch.codes, PLAYER_APP_URL),
              )
            }
          >
            Download CSV
          </Button>
          <Button variant="ghost" onClick={onDismiss}>
            Close
          </Button>
        </div>
      </div>
    </Card>
  );
}

function CodesCard() {
  const batches = useQuery(proCodeBatchesQuery());
  const [batchId, setBatchId] = useState("");
  const [status, setStatus] = useState<ProCodeStatus | "">("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [revoking, setRevoking] = useState<ProCode | null>(null);

  if (batches.isPending) {
    return (
      <Card title="PRO codes">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </Card>
    );
  }
  if (batches.isError) {
    return (
      <Card title="PRO codes">
        <ErrorState
          message={`PRO codes failed to load: ${batches.error.message}`}
          onRetry={() => void batches.refetch()}
        />
      </Card>
    );
  }
  if (batches.data.length === 0) {
    return (
      <Card title="PRO codes">
        <EmptyState
          title="No PRO codes yet"
          description="Generate a batch above for a contest."
        />
      </Card>
    );
  }

  // A new filter matches other codes, so the list goes back to page one.
  const refilter = (apply: () => void) => {
    apply();
    setOffset(0);
  };
  return (
    <Card title="PRO codes">
      <div className="flex flex-col gap-4">
        <BatchTable batches={batches.data} />
        <div className="flex flex-col gap-3 sm:flex-row">
          <div className="sm:w-64">
            <Select
              label="Filter by campaign"
              options={[
                { value: "", label: "All campaigns" },
                ...batches.data.map((b) => ({
                  value: b.batch_id,
                  label: b.batch_label,
                })),
              ]}
              value={batchId}
              onChange={(event) =>
                refilter(() => setBatchId(event.target.value))
              }
            />
          </div>
          <div className="sm:w-48">
            <Select
              label="Status"
              options={[
                { value: "", label: "Any status" },
                { value: "free", label: "Unused" },
                { value: "redeemed", label: "Redeemed" },
                { value: "revoked", label: "Revoked" },
              ]}
              value={status}
              onChange={(event) =>
                refilter(() =>
                  setStatus(event.target.value as ProCodeStatus | ""),
                )
              }
            />
          </div>
          <div className="min-w-0 flex-1">
            <Input
              label="Search"
              placeholder="Code or username"
              value={query}
              onChange={(event) => refilter(() => setQuery(event.target.value))}
            />
          </div>
        </div>
        <CodeList
          filter={{ batch: batchId, status, q: query.trim() }}
          offset={offset}
          onPage={setOffset}
          onRevoke={setRevoking}
        />
      </div>
      <RevokeModal code={revoking} onClose={() => setRevoking(null)} />
    </Card>
  );
}

/** One page of codes, searched and filtered on the server. */
function CodeList({
  filter,
  offset,
  onPage,
  onRevoke,
}: {
  filter: ProCodeListFilter;
  offset: number;
  onPage: (offset: number) => void;
  onRevoke: (code: ProCode) => void;
}) {
  const list = useQuery(
    proCodesQuery({ ...filter, limit: PRO_CODE_PAGE_SIZE, offset }),
  );
  const exporting = useMutation({
    mutationFn: () => fetchAllProCodes(filter),
    onSuccess: (codes) =>
      downloadCsv("pro-codes.csv", proCodesToCsv(codes, PLAYER_APP_URL)),
  });

  if (list.isPending) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (list.isError) {
    return (
      <ErrorState
        message={`PRO codes failed to load: ${list.error.message}`}
        onRetry={() => void list.refetch()}
      />
    );
  }
  const { total, codes } = list.data;
  if (codes.length === 0) {
    return (
      <EmptyState
        title="No codes match"
        description="Clear the search or pick another filter."
      />
    );
  }
  const rangeEnd = Math.min(offset + PRO_CODE_PAGE_SIZE, total);
  // The rows on screen belong to the last filter while a new one loads. The
  // export reads the new filter, so it waits for rows that match it.
  const stale = list.isPlaceholderData;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="ghost"
          loading={exporting.isPending}
          disabled={stale}
          onClick={() => {
            if (!exporting.isPending && !stale) exporting.mutate();
          }}
        >
          Download {total} as CSV
        </Button>
        {exporting.isError ? (
          <p role="alert" className="text-sm text-danger">
            Export failed: {exporting.error.message}
          </p>
        ) : null}
      </div>
      <ul className="flex flex-col divide-y divide-line">
        {codes.map((code) => (
          <CodeRow key={code.code} code={code} onRevoke={onRevoke} />
        ))}
      </ul>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-text-secondary">
          Showing {offset + 1}–{rangeEnd} of {total}
        </span>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={stale || offset === 0}
            onClick={() => onPage(Math.max(0, offset - PRO_CODE_PAGE_SIZE))}
          >
            Previous
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={stale || rangeEnd >= total}
            onClick={() => onPage(offset + PRO_CODE_PAGE_SIZE)}
          >
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}

const batchColumns: DataTableColumn<ProCodeBatchSummary>[] = [
  {
    key: "campaign",
    header: "Campaign",
    sortValue: (batch) => batch.batch_label,
    cell: (batch) => <span className="text-text">{batch.batch_label}</span>,
  },
  {
    key: "created",
    header: "Created",
    sortValue: (batch) => batch.created_at,
    cell: (batch) => (
      <span className="text-text-secondary">
        {formatDateTime(batch.created_at)}
      </span>
    ),
  },
  {
    key: "total",
    header: "Codes",
    align: "right",
    sortValue: (batch) => batch.total,
    cell: (batch) => (
      <span className="tabular-nums text-text-secondary">{batch.total}</span>
    ),
  },
  {
    key: "redeemed",
    header: "Redeemed",
    align: "right",
    sortValue: (batch) => batch.redeemed,
    cell: (batch) => (
      <span className="tabular-nums text-text-secondary">{batch.redeemed}</span>
    ),
  },
  {
    key: "free",
    header: "Unused",
    align: "right",
    sortValue: (batch) => batch.free,
    cell: (batch) => (
      <span className="tabular-nums text-text-secondary">{batch.free}</span>
    ),
  },
  {
    key: "revoked",
    header: "Revoked",
    align: "right",
    sortValue: (batch) => batch.revoked,
    cell: (batch) => (
      <span className="tabular-nums text-text-secondary">{batch.revoked}</span>
    ),
  },
];

function BatchTable({ batches }: { batches: ProCodeBatchSummary[] }) {
  return (
    <DataTable
      columns={batchColumns}
      rows={batches}
      rowKey={(batch) => batch.batch_id}
      minWidth="sm"
      label="PRO code campaigns"
    />
  );
}

function CodeRow({
  code,
  onRevoke,
}: {
  code: ProCode;
  onRevoke: (code: ProCode) => void;
}) {
  const status = STATUS[code.status];
  return (
    <li
      data-testid={`pro-code-${code.code}`}
      className="flex min-w-0 flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono text-sm text-text">
            {code.code}
          </span>
          <Badge tone={status.tone}>{status.label}</Badge>
        </div>
        <p className="break-all text-xs text-text-muted">
          {code.batch_label} · created {formatDateTime(code.created_at)} by{" "}
          {code.created_by}
        </p>
        {code.redeemed_at ? (
          <p className="break-all text-xs text-text-secondary">
            Redeemed {formatDateTime(code.redeemed_at)} by{" "}
            {code.redeemed_username ?? code.redeemed_by ?? "a deleted account"}
          </p>
        ) : null}
        {code.revoked_at ? (
          <p className="break-all text-xs text-text-secondary">
            Revoked {formatDateTime(code.revoked_at)} by {code.revoked_by}
          </p>
        ) : null}
      </div>
      {code.status === "free" ? (
        <div className="shrink-0">
          <Button variant="ghost" onClick={() => onRevoke(code)}>
            Revoke
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function RevokeModal({
  code,
  onClose,
}: {
  code: ProCode | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: (value: string) =>
      unwrapMutation(adminApi.revokeProCode(value)),
    onSuccess: () => {
      onClose();
      void queryClient.invalidateQueries({
        queryKey: adminQueryKeys.proCodes.all(),
      });
    },
  });
  return (
    <Modal
      open={code !== null}
      onClose={onClose}
      title="Revoke this code?"
      description={code ? `${code.code} will stop working.` : ""}
      footer={
        <div className="flex gap-3">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            loading={revoke.isPending}
            onClick={() => {
              if (code && !revoke.isPending) revoke.mutate(code.code);
            }}
          >
            Revoke
          </Button>
        </div>
      }
    >
      {revoke.isError ? (
        <p role="alert" className="text-sm text-danger">
          Failed: {revoke.error.message}
        </p>
      ) : (
        <p className="text-sm text-text-secondary">
          A revoke cannot be undone. It does not affect codes already redeemed.
        </p>
      )}
    </Modal>
  );
}
