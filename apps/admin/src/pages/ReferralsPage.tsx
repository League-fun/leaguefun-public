import { formatUsdc, parseAtomic } from "@leaguefun/core";
import {
  Button,
  Card,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  Select,
  Skeleton,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ChainAlerts } from "../components/ChainAlerts";
import {
  adminApi,
  type ReferralRangeFilter,
  type ReferralRow,
  type ReferralSummary,
  unwrap,
} from "../lib/api";
import { downloadCsv, referralsToCsv } from "../lib/csv";
import {
  adminQueryKeys,
  referralSummaryQuery,
  referralsQuery,
} from "../lib/queries";

/**
 * Reward-period presets. Each non-"all" key is forwarded verbatim as the `last`
 * query param — the backend (resolveReferralWindow) is preset-agnostic, so this
 * list is purely a UI concern. Months are "mo" (never "m" — see
 * ReferralRangeFilter's doc comment).
 */
const PERIOD_PRESETS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "all", label: "All time" },
  { key: "24h", label: "24h" },
  { key: "7d", label: "7d" },
  { key: "30d", label: "30d" },
  { key: "3mo", label: "3mo" },
  { key: "6mo", label: "6mo" },
  { key: "1y", label: "1y" },
];

/**
 * Today as yyyy-mm-dd in LOCAL time — the max a date <input> should accept.
 * Deliberately NOT `toISOString().slice(0, 10)`: that reads the UTC date,
 * which is a day behind local time for anyone east of UTC and would block
 * picking "today" on the input for roughly half the world.
 */
export function todayIsoDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function TableSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <p className="text-xs font-medium uppercase tracking-wide text-text-muted">
        {label}
      </p>
      <p className="mt-1 font-display text-2xl font-semibold text-text">
        {value}
      </p>
    </Card>
  );
}

export function ReferralsPage() {
  // Reward period: a PERIOD_PRESETS key ("all" | "7d" | …) or "custom".
  const [period, setPeriod] = useState<string>("all");
  // Custom lower bound (yyyy-mm-dd from the date input) when period === "custom".
  const [customSince, setCustomSince] = useState<string>("");

  // Forwarded to both admin endpoints. undefined = all-time.
  const rangeFilter = useMemo<ReferralRangeFilter | undefined>(() => {
    if (period === "custom") {
      // Empty date → fall back to all-time until an admin picks one.
      // Built as an explicit RFC3339 string rather than
      // `new Date(customSince).toISOString()`: the latter round-trips
      // through Date parsing of a bare yyyy-mm-dd, which is needless and
      // a timezone-ambiguity risk.
      return customSince ? { since: `${customSince}T00:00:00Z` } : undefined;
    }
    if (period === "all") return undefined;
    return { last: period };
  }, [period, customSince]);

  const summary = useQuery(referralSummaryQuery(rangeFilter));
  const referrals = useQuery(referralsQuery(rangeFilter));

  // Client-side search + campaign filter (v1's AdminRefPerformance parity).
  // The admin note IS the campaign label, so both read the loaded rows and
  // no endpoint changes. Search matches username, code or note; the dropdown
  // lists the exact notes in use.
  const [query, setQuery] = useState("");
  const [labelFilter, setLabelFilter] = useState("");

  const labels = useMemo(() => {
    const seen = new Set<string>();
    for (const row of referrals.data ?? []) {
      const label = row.note.trim();
      if (label !== "") seen.add(label);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [referrals.data]);

  // A selected campaign can vanish under the filter when the period changes:
  // the Select would hold a value outside its options while the table reads
  // "No referrers match" with no visible cause. Reset during render (not in
  // an effect), so the stranded state never commits.
  if (labelFilter !== "" && !labels.includes(labelFilter)) {
    setLabelFilter("");
  }

  const filtered = useMemo(() => {
    const rows = referrals.data ?? [];
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (labelFilter !== "" && row.note.trim() !== labelFilter) return false;
      if (needle === "") return true;
      return (
        row.username.toLowerCase().includes(needle) ||
        row.referral_code.toLowerCase().includes(needle) ||
        row.note.toLowerCase().includes(needle)
      );
    });
  }, [referrals.data, query, labelFilter]);

  const filtering = query.trim() !== "" || labelFilter !== "";
  // The volume the visible slice brought — v1's "the volume this label
  // brought" line. Atomic bigint end to end, formatted once at the edge: a
  // float sum of six-decimal values drifts, and toFixed hides the drift
  // rather than removing it. `parseAtomic` reads the atomic-unit string the
  // API sends (not `parseUsdc`, which reads human decimals and would scale
  // this by 10^6); a non-numeric field contributes nothing rather than
  // poisoning the sum.
  const filteredTotals = useMemo(() => {
    let referees = 0;
    let fees = 0n;
    for (const row of filtered) {
      referees += row.referees_count;
      fees += parseAtomic(row.fees_generated) ?? 0n;
    }
    return { referrers: filtered.length, referees, fees };
  }, [filtered]);

  return (
    <div className="flex flex-col gap-6">
      <ChainAlerts />
      <section className="flex flex-col gap-2.5">
        <span className="text-xs font-medium uppercase tracking-wide text-text-muted">
          Reward period
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {PERIOD_PRESETS.map((preset) => (
            <Button
              key={preset.key}
              variant={period === preset.key ? "primary" : "ghost"}
              size="sm"
              onClick={() => {
                setPeriod(preset.key);
                setCustomSince("");
              }}
            >
              {preset.label}
            </Button>
          ))}
          <div className="w-40">
            <Input
              type="date"
              label="Since"
              hideLabel
              max={todayIsoDate()}
              value={customSince}
              onChange={(event) => {
                const value = event.target.value;
                setCustomSince(value);
                setPeriod(value ? "custom" : "all");
              }}
            />
          </div>
        </div>
      </section>

      <section className="grid gap-4 sm:grid-cols-3">
        {summary.isPending ? (
          <>
            <Card>
              <Skeleton className="h-10 w-32" />
            </Card>
            <Card>
              <Skeleton className="h-10 w-32" />
            </Card>
            <Card>
              <Skeleton className="h-10 w-32" />
            </Card>
          </>
        ) : summary.isError ? (
          <div className="sm:col-span-3">
            <ErrorState
              message={`Summary failed to load: ${summary.error.message}`}
              onRetry={() => void summary.refetch()}
            />
          </div>
        ) : (
          <>
            <FeesGeneratedCard summary={summary.data} />
            <SummaryCard
              label="Paid out in splits"
              value={`${summary.data.total_paid_out_in_splits_decimal} USDC`}
            />
            <SummaryCard
              label="Users"
              value={referrals.data ? String(referrals.data.length) : "—"}
            />
          </>
        )}
      </section>

      <FeeRecoveryNotice summary={summary.data} />

      <Card
        title={
          <span className="flex items-center justify-between gap-4">
            Referrals
            <Button
              variant="ghost"
              disabled={filtered.length === 0}
              onClick={() => {
                downloadCsv("referrals.csv", referralsToCsv(filtered));
              }}
            >
              Export CSV
            </Button>
          </span>
        }
      >
        {referrals.isPending ? (
          <TableSkeleton />
        ) : referrals.isError ? (
          <ErrorState
            message={`Referrals failed to load: ${referrals.error.message}`}
            onRetry={() => void referrals.refetch()}
          />
        ) : referrals.data.length === 0 ? (
          <EmptyState
            title="No users yet"
            description="Rows appear here as soon as users register."
          />
        ) : (
          <>
            <div className="mb-4 flex flex-col gap-3 sm:flex-row">
              <div className="flex-1">
                <Input
                  type="search"
                  label="Search referrers"
                  placeholder="Username, code or note"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </div>
              <div className="sm:w-64">
                <Select
                  label="Filter by campaign"
                  options={[
                    { value: "", label: "All campaigns" },
                    ...labels.map((label) => ({ value: label, label })),
                  ]}
                  value={labelFilter}
                  onChange={(event) => setLabelFilter(event.target.value)}
                />
              </div>
            </div>
            {filtering ? (
              <p className="mb-4 text-sm text-text-secondary">
                {filteredTotals.referrers}{" "}
                {filteredTotals.referrers === 1 ? "referrer" : "referrers"} ·{" "}
                {filteredTotals.referees} referees ·{" "}
                {formatUsdc(filteredTotals.fees)} USDC fees
              </p>
            ) : null}
            {filtered.length === 0 ? (
              <EmptyState
                title="No referrers match"
                description="Clear the search or pick another campaign."
              />
            ) : (
              <ReferralsTable rows={filtered} />
            )}
          </>
        )}
      </Card>
    </div>
  );
}

/**
 * The two interactive columns each render a component rather than markup: they
 * own a mutation, and a `cell` renderer is a plain function, not a component,
 * so it cannot hold hooks.
 */
const referralColumns: DataTableColumn<ReferralRow>[] = [
  {
    key: "username",
    header: "User",
    sortValue: (row) => row.username,
    cell: (row) => (
      <span className="font-medium text-text">{row.username}</span>
    ),
  },
  {
    key: "referral_code",
    header: "Code",
    sortValue: (row) => row.referral_code,
    cell: (row) => (
      <span className="text-text-secondary">
        {row.referral_code === "" ? (
          <span className="text-text-muted">—</span>
        ) : (
          <code>{row.referral_code}</code>
        )}
      </span>
    ),
  },
  {
    key: "is_influencer",
    header: "Influencer",
    sortValue: (row) => row.is_influencer,
    cell: (row) => <InfluencerCell row={row} />,
  },
  {
    key: "referees_count",
    header: "Referees",
    align: "right",
    sortValue: (row) => row.referees_count,
    cell: (row) => <span className="text-text">{row.referees_count}</span>,
  },
  {
    key: "fees_generated",
    header: "Generated",
    align: "right",
    sortValue: (row) => BigInt(row.fees_generated),
    cell: (row) => (
      <span className="text-text">{row.fees_generated_decimal}</span>
    ),
  },
  {
    key: "fees_pending",
    header: "Pending",
    align: "right",
    sortValue: (row) => BigInt(row.fees_pending),
    cell: (row) => (
      <span className="text-text">{row.fees_pending_decimal}</span>
    ),
  },
  {
    key: "fees_claimed",
    header: "Claimed",
    align: "right",
    sortValue: (row) => BigInt(row.fees_claimed),
    cell: (row) => (
      <span className="text-text">{row.fees_claimed_decimal}</span>
    ),
  },
  {
    key: "current_split_bps",
    header: "Split",
    align: "right",
    sortValue: (row) => row.current_split_bps,
    cell: (row) => (
      <span className="text-text-secondary">
        {(row.current_split_bps / 100).toFixed(1)}%
      </span>
    ),
  },
  {
    key: "note",
    header: "Note",
    sortValue: (row) => row.note,
    cell: (row) => <NoteCell row={row} />,
  },
];

function ReferralsTable({ rows }: { rows: ReferralRow[] }) {
  return (
    <DataTable
      columns={referralColumns}
      rows={rows}
      rowKey={(row) => row.user_id}
      minWidth="lg"
      label="Referrers"
    />
  );
}

/** Invalidates the referrals list after any mutation on a row. */
function useInvalidateReferrals() {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({
      queryKey: adminQueryKeys.referrals.list(),
    });
}

function InfluencerCell({ row }: { row: ReferralRow }) {
  const invalidate = useInvalidateReferrals();

  const toggleInfluencer = useMutation({
    mutationFn: () =>
      unwrap(adminApi.setInfluencer(row.user_id, !row.is_influencer)),
    onSuccess: invalidate,
  });

  return (
    <>
      <Button
        variant={row.is_influencer ? "primary" : "ghost"}
        loading={toggleInfluencer.isPending}
        onClick={() => toggleInfluencer.mutate()}
      >
        {row.is_influencer ? "Yes" : "No"}
      </Button>
      {toggleInfluencer.isError ? (
        <p role="alert" className="mt-1 text-xs text-danger">
          {toggleInfluencer.error.message}
        </p>
      ) : null}
    </>
  );
}

function NoteCell({ row }: { row: ReferralRow }) {
  const invalidate = useInvalidateReferrals();

  return (
    <NoteEditor userId={row.user_id} note={row.note} onSaved={invalidate} />
  );
}

function NoteEditor({
  userId,
  note,
  onSaved,
}: {
  userId: string;
  note: string;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note);

  const save = useMutation({
    mutationFn: () => unwrap(adminApi.setNote(userId, draft)),
    onSuccess: () => {
      setEditing(false);
      onSaved();
    },
  });

  if (!editing) {
    return (
      <button
        type="button"
        className="max-w-56 truncate text-left text-text-secondary hover:text-text"
        title={note === "" ? "Add note" : note}
        onClick={() => {
          setDraft(note);
          setEditing(true);
        }}
      >
        {note === "" ? (
          <span className="text-text-muted">Add note…</span>
        ) : (
          note
        )}
      </button>
    );
  }

  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <input
        type="text"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        // biome-ignore lint/a11y/noAutofocus: focus follows the operator's explicit "edit" click
        autoFocus
        className="w-48 rounded-sm border border-line bg-surface px-2 py-1 text-sm text-text focus-visible:outline-2 focus-visible:outline-accent"
      />
      <Button type="submit" variant="ghost" loading={save.isPending}>
        Save
      </Button>
      <Button variant="ghost" onClick={() => setEditing(false)}>
        Cancel
      </Button>
      {save.isError ? (
        <p role="alert" className="text-xs text-danger">
          {save.error.message}
        </p>
      ) : null}
    </form>
  );
}

function FeesGeneratedCard({ summary }: { summary: ReferralSummary }) {
  const incomplete = (summary.missing_fee_count ?? 0) > 0;
  return (
    <SummaryCard
      label="Fees generated"
      value={
        incomplete
          ? "Recovery required"
          : `${summary.total_fees_generated_decimal} USDC`
      }
    />
  );
}

function FeeRecoveryNotice({
  summary,
}: {
  summary: ReferralSummary | undefined;
}) {
  const missing = summary?.missing_fee_count ?? 0;
  if (missing === 0) return null;
  return (
    <p role="status" className="text-sm text-text-secondary">
      Fees are missing for {missing} historical referral credits in this reward
      period. Recover contract receipts to complete the fee totals. Referral
      balances are unaffected.
    </p>
  );
}
