import {
  ApiError,
  formatDateTime,
  formatDateTimeUTC,
  xpGateLabel,
} from "@leaguefun/core";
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
import { useState } from "react";
import { Link } from "react-router";
import type {
  AdminDiscordGate,
  AdminLeagueRow,
  AdminPendingLeagueRow,
} from "../lib/api";
import { adminApi, type OneOffLeagueBody } from "../lib/api";
import { adminQueryKeys, deploymentsQuery, leaguesQuery } from "../lib/queries";
import { NewLeagueForm } from "./NewLeagueForm";

/** Matches the backend default (apps/api/api/handlers/admin_leagues.go). */
const PAGE_SIZE = 50;

export type LeaguePhase =
  | "upcoming"
  | "enrolling"
  | "starting"
  | "in progress"
  | "ended";

/**
 * Where a league sits in its lifecycle, derived from the four time windows the
 * API already sends — display-only, mirroring the backend's own
 * enrollment-status SQL (store.LeagueFilter). "starting" is the gap between
 * enrollment close and first match that the backend filter has no name for.
 */
export function leaguePhase(
  league: Pick<
    AdminLeagueRow,
    "enrollment_start" | "enrollment_end" | "start_time" | "end_time"
  >,
  now: Date = new Date(),
): LeaguePhase {
  const t = now.getTime();
  if (t < Date.parse(league.enrollment_start)) return "upcoming";
  if (t <= Date.parse(league.enrollment_end)) return "enrolling";
  if (t < Date.parse(league.start_time)) return "starting";
  if (t <= Date.parse(league.end_time)) return "in progress";
  return "ended";
}

const PHASE_TONES: Record<LeaguePhase, BadgeTone> = {
  upcoming: "neutral",
  enrolling: "accent",
  starting: "warn",
  "in progress": "success",
  ended: "neutral",
};

/**
 * Sponsoring is OFF until the panel can sign from an operator's own wallet.
 *
 * The rule below and the whole path behind it are correct and stay: the league
 * check, the dialog, the endpoint, and the LeagueSponsored listener that credits
 * the pool. What is wrong is the custody model — the BACKEND holds the key and
 * pays, and the same is true of every admin action that needs a real
 * admin/maintainer transaction or real funds (issue #263). The panel should
 * build the transaction and have an operator sign it.
 *
 * The button stays visible and disabled rather than hidden, so the capability is
 * discoverable and the reason is one hover away.
 */
const SPONSOR_NEEDS_A_WALLET =
  "Sponsoring needs an operator wallet to sign from — see issue 263";

/** A league can be topped up while it is live on chain and has not ended. */
export function canSponsor(league: AdminLeagueRow): boolean {
  return (
    league.contract_league_id !== null &&
    Date.parse(league.end_time) > Date.now()
  );
}

/** The roles a Discord-gated league asks for, for the badge's tooltip. */
function discordGateTitle(gate: AdminDiscordGate): string {
  return gate.role_names.length > 0
    ? `Members with: ${gate.role_names.join(", ")}`
    : "Any server member";
}

/**
 * The league columns, taking the row actions as arguments.
 *
 * Hiding is the reason `leagues.hidden` exists: an operator deleted four rows
 * by hand on production to stop showing duplicates, which orphaned their
 * on-chain leagues. Display only — it never reaches scoring, resolution,
 * distribution or a claim.
 *
 * Sponsoring sits here, next to the shortfall badge, because any league can be
 * topped up after it starts (owner, 2026-09-11) — a shortfall is a state of one
 * league, so the answer to it belongs on that league's row.
 */
function leagueColumns(
  onToggleHidden: (league: AdminLeagueRow) => void,
  onSponsor: (league: AdminLeagueRow) => void,
  busyId: string | null,
): DataTableColumn<AdminLeagueRow>[] {
  return [
    {
      key: "name",
      header: "League",
      sortValue: (league) => league.name,
      cell: (league) => (
        <div className="flex flex-col items-start gap-1">
          <Link
            to={`/leagues/${league.id}`}
            className="font-medium text-accent hover:underline"
          >
            {league.name}
          </Link>
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-text-secondary">
            <span>{league.league_type}</span>
            <span title={league.deployment_id}>
              <Badge tone="neutral">{league.chain_name}</Badge>
            </span>
            {league.discord_gate ? (
              <span title={discordGateTitle(league.discord_gate)}>
                <Badge tone="brand">
                  Discord: {league.discord_gate.guild_name}
                </Badge>
              </span>
            ) : null}
            {league.min_xp ? (
              <Badge tone="brand">{xpGateLabel(league.min_xp)}</Badge>
            ) : null}
            {league.unlisted ? <Badge tone="neutral">Unlisted</Badge> : null}
          </div>
        </div>
      ),
    },
    {
      key: "phase",
      header: "Phase",
      sortValue: (league) => leaguePhase(league),
      cell: (league) => {
        const phase = leaguePhase(league);
        return <Badge tone={PHASE_TONES[phase]}>{phase}</Badge>;
      },
    },
    {
      key: "money",
      header: "Entry / pool",
      align: "right",
      nowrap: true,
      sortValue: (league) => league.entry_fee,
      cell: (league) => (
        <div className="flex flex-col items-end">
          <span className="text-text">{league.entry_fee_decimal}</span>
          <span className="text-xs text-text-secondary">
            {league.prize_pool_decimal}
          </span>
        </div>
      ),
    },
    {
      key: "sponsor_shortfall",
      header: "Seed",
      align: "right",
      // The alarm. A league that asked the treasury for a seed and did not get
      // all of it opened advertising a prize pool the chain never received, and
      // players joined on the strength of that number. The scheduler degrades
      // to unseeded rather than reverting — that trade is right — but the
      // degradation used to be a WARN nobody was reading.
      sortValue: (league) => league.sponsor_shortfall,
      cell: (league) => {
        if (league.sponsor_requested_usdt === 0) {
          return <span className="text-text-secondary">—</span>;
        }
        if (league.sponsor_shortfall === 0) {
          return (
            <span className="text-text-secondary">
              {league.sponsor_amount_usdt_decimal}
            </span>
          );
        }
        return (
          <span
            title={`asked ${league.sponsor_requested_usdt_decimal}, got ${league.sponsor_amount_usdt_decimal}`}
          >
            <Badge tone="danger">
              short {league.sponsor_shortfall_decimal}
            </Badge>
          </span>
        );
      },
    },
    {
      key: "participant_count",
      header: "Players",
      align: "right",
      sortValue: (league) => league.participant_count,
      cell: (league) => (
        <span className="text-text">{league.participant_count}</span>
      ),
    },
    {
      key: "window",
      header: "Starts / ends",
      nowrap: true,
      sortValue: (league) => league.start_time,
      cell: (league) => (
        <div className="flex flex-col">
          <span className="text-text-secondary">
            {formatDateTime(league.start_time)}
          </span>
          <span className="text-xs text-text-muted">
            {formatDateTime(league.end_time)}
          </span>
        </div>
      ),
    },
    {
      key: "contract_league_id",
      header: "On-chain",
      align: "right",
      sortValue: (league) => league.contract_league_id,
      cell: (league) =>
        league.contract_league_id === null ? (
          <Badge tone="warn">none</Badge>
        ) : (
          <span className="text-text-secondary">
            #{league.contract_league_id}
          </span>
        ),
    },
    {
      key: "hidden",
      header: "",
      align: "right",
      cell: (league) => (
        <div className="flex items-center justify-end gap-2">
          {league.hidden && <Badge tone="warn">hidden</Badge>}
          <Button
            variant="ghost"
            size="sm"
            disabled={busyId === league.id}
            onClick={() => onToggleHidden(league)}
          >
            {league.hidden ? "Show" : "Hide"}
          </Button>
          {canSponsor(league) && (
            <span title={SPONSOR_NEEDS_A_WALLET}>
              <Button
                variant="ghost"
                size="sm"
                disabled
                onClick={() => onSponsor(league)}
              >
                Sponsor
              </Button>
            </span>
          )}
        </div>
      ),
    },
  ];
}

const pendingColumns: DataTableColumn<AdminPendingLeagueRow>[] = [
  {
    key: "name",
    header: "Name",
    sortValue: (pending) => pending.name,
    cell: (pending) => <span className="text-text">{pending.name}</span>,
  },
  {
    key: "league_type",
    header: "Type",
    sortValue: (pending) => pending.league_type,
    cell: (pending) => (
      <span className="text-text-secondary">{pending.league_type}</span>
    ),
  },
  {
    key: "chain",
    header: "Chain",
    sortValue: (pending) => pending.chain_name,
    cell: (pending) => (
      <span className="text-text-secondary">{pending.chain_name ?? "—"}</span>
    ),
  },
  {
    key: "entry_fee",
    header: "Entry fee",
    align: "right",
    sortValue: (pending) => pending.entry_fee,
    cell: (pending) => (
      <span className="text-text">{pending.entry_fee_decimal}</span>
    ),
  },
  {
    key: "created_at",
    header: "Created",
    nowrap: true,
    sortValue: (pending) => pending.created_at,
    cell: (pending) => (
      <span className="text-text-secondary">
        {formatDateTime(pending.created_at)}
      </span>
    ),
  },
];
/**
 * Ask for the amount, in whole payment tokens.
 *
 * The operator types dollars because that is what a prizepool is quoted in; the
 * wire carries cents, like every other league amount (invariant 2 formats only
 * at the UI edge).
 */
function SponsorDialog({
  league,
  pending,
  problem,
  onConfirm,
  onCancel,
}: {
  league: AdminLeagueRow;
  pending: boolean;
  problem: string | null;
  onConfirm: (amountCents: number) => void;
  onCancel: () => void;
}) {
  const [amount, setAmount] = useState("50");
  const cents = Math.round(Number(amount) * 100);
  const valid = Number.isFinite(cents) && cents > 0;

  return (
    <Modal open onClose={onCancel} title={`Sponsor ${league.name}`}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-text-secondary">
          Adds to this league&apos;s on-chain prizepool from the platform
          wallet. The players already in it keep the prize they joined for, and
          it grows.
        </p>
        <Input
          label="Amount (USDC)"
          type="number"
          min="0"
          step="0.01"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <p className="text-sm text-text-secondary">
          Current pool {league.prize_pool_decimal}
          {league.sponsor_amount_usdt_decimal !== "0" &&
            `, of which ${league.sponsor_amount_usdt_decimal} is sponsored`}
          .
        </p>
        {problem && <p className="text-sm text-danger">{problem}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onCancel} disabled={pending}>
            Cancel
          </Button>
          <Button
            onClick={() => onConfirm(cents)}
            disabled={!valid || pending}
            loading={pending}
          >
            Sponsor
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function LeaguesPage() {
  const [offset, setOffset] = useState(0);

  // Searched on the SERVER, unlike SchedulesPage and ReferralsPage which hold
  // their whole list. This one is paginated, so a filter over the loaded rows
  // would search 50 of 200-odd leagues and call the rest absent.
  const [query, setQuery] = useState("");
  const [leagueType, setLeagueType] = useState("");
  const [chain, setChain] = useState("");
  const deployments = useQuery(deploymentsQuery());
  // The search runs against the whole table, so the page the operator was on
  // no longer means anything once the needle changes.
  const applied = {
    q: query.trim(),
    league_type: leagueType,
    ...(chain === "" ? {} : { chain }),
  };
  const searching = applied.q !== "" || leagueType !== "" || chain !== "";
  const [problem, setProblem] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [formProblem, setFormProblem] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [sponsoring, setSponsoring] = useState<AdminLeagueRow | null>(null);
  const [sponsorProblem, setSponsorProblem] = useState<string | null>(null);
  const leagues = useQuery(
    leaguesQuery({ limit: PAGE_SIZE, offset, ...applied }),
  );
  const queryClient = useQueryClient();

  const open = useMutation({
    mutationFn: async (body: OneOffLeagueBody) => {
      const result = await adminApi.createOneOffLeague(body);
      if (!result.ok) throw new ApiError(result.error, result.status);
      return result.data;
    },
    onMutate: () => setFormProblem(null),
    onSuccess: (data) => {
      setOpening(false);
      setOpened(
        data.opens_at === null
          ? `${data.league_name} opens within about a minute.`
          : `${data.league_name} opens at ${formatDateTimeUTC(data.opens_at)} UTC. Until then it is on the Schedules tab, where you can delete it.`,
      );
      return queryClient.invalidateQueries({
        queryKey: adminQueryKeys.leagues.list(),
      });
    },
    onError: (error: Error) => setFormProblem(error.message),
  });

  const hide = useMutation({
    mutationFn: async (league: AdminLeagueRow) => {
      const result = await adminApi.setLeagueHidden(league.id, !league.hidden);
      if (!result.ok) throw new ApiError(result.error, result.status);
      return result.data;
    },
    onMutate: () => setProblem(null),
    // Returned, not fired and forgotten: an un-awaited invalidate clears
    // isPending before the refetch lands, so the row flickers its old state.
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: adminQueryKeys.leagues.list(),
      }),
    onError: (error: Error) => setProblem(error.message),
  });

  const sponsor = useMutation({
    mutationFn: async (vars: { league: AdminLeagueRow; cents: number }) => {
      const result = await adminApi.sponsorLeague(vars.league.id, vars.cents);
      if (!result.ok) throw new ApiError(result.error, result.status);
      return result.data;
    },
    onMutate: () => setSponsorProblem(null),
    onSuccess: () => {
      setSponsoring(null);
      return queryClient.invalidateQueries({
        queryKey: adminQueryKeys.leagues.list(),
      });
    },
    onError: (error: Error) => setSponsorProblem(error.message),
  });

  const total = leagues.data?.total ?? 0;
  // While a new search loads, the rows and total belong to the last one.
  // Paging waits, so it does not step from a total that no longer applies.
  const stale = leagues.isPlaceholderData;
  const hasPrev = !stale && offset > 0;
  const hasNext = !stale && offset + PAGE_SIZE < total;
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + PAGE_SIZE, total);

  if (leagues.isPending) {
    return (
      <Card title="Leagues">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </Card>
    );
  }
  if (leagues.isError) {
    return (
      <Card title="Leagues">
        <ErrorState
          message={`Leagues failed to load: ${leagues.error.message}`}
          onRetry={() => void leagues.refetch()}
        />
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Created but never confirmed on-chain — a stuck league sits exactly
          here, which is why this card leads when it has rows and disappears
          entirely when it does not (the healthy state). */}
      {leagues.data.pending_leagues.length > 0 && (
        <Card title="Pending on-chain confirmation">
          <DataTable
            columns={pendingColumns}
            rows={leagues.data.pending_leagues}
            rowKey={(pending) => pending.id}
            minWidth="sm"
            label="Leagues awaiting on-chain confirmation"
          />
        </Card>
      )}
      <Card
        title="Leagues"
        action={
          <Button
            size="sm"
            onClick={() => {
              setFormProblem(null);
              setOpened(null);
              setOpening(true);
            }}
          >
            New league
          </Button>
        }
      >
        {opened !== null && (
          <p className="mb-4 rounded-md bg-surface-raised px-3 py-2 text-sm text-text">
            {opened}
          </p>
        )}
        {problem !== null && (
          <p className="mb-3 text-sm text-danger">{problem}</p>
        )}
        <div className="mb-4 flex flex-col gap-3 sm:flex-row">
          <div className="flex-1">
            <Input
              type="search"
              label="Search leagues"
              placeholder="League name"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setOffset(0);
              }}
            />
          </div>
          <div className="sm:w-48">
            <Select
              label="Type"
              value={leagueType}
              onChange={(event) => {
                setLeagueType(event.target.value);
                setOffset(0);
              }}
              options={[
                { value: "", label: "All" },
                { value: "scheduled", label: "Scheduled" },
                { value: "custom", label: "Custom" },
              ]}
            />
          </div>
          <div className="sm:w-48">
            <Select
              label="Chain"
              value={chain}
              onChange={(event) => {
                setChain(event.target.value);
                setOffset(0);
              }}
              options={[
                { value: "", label: "All chains" },
                ...(deployments.data?.chains ?? []).map((row) => ({
                  value: row.key,
                  label: row.name,
                })),
              ]}
            />
          </div>
        </div>
        {total === 0 ? (
          <EmptyState
            title={searching ? "No leagues match" : "No leagues"}
            description={
              searching
                ? "Clear the search, the type or the chain filter to see them all."
                : "No confirmed leagues exist yet."
            }
          />
        ) : (
          <div className="flex flex-col gap-6">
            <DataTable
              columns={leagueColumns(
                (league) => hide.mutate(league),
                (league) => {
                  setSponsorProblem(null);
                  setSponsoring(league);
                },
                // The mutation already knows which row it is working on, so
                // "busy" cannot disagree with "in flight".
                hide.isPending ? (hide.variables?.id ?? null) : null,
              )}
              rows={leagues.data.leagues}
              rowKey={(league) => league.id}
              minWidth="md"
              label="Leagues"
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

      {opening && (
        <NewLeagueForm
          pending={open.isPending}
          problem={formProblem}
          onCancel={() => setOpening(false)}
          onSubmit={(body) => open.mutate(body)}
        />
      )}

      {sponsoring && (
        <SponsorDialog
          league={sponsoring}
          pending={sponsor.isPending}
          problem={sponsorProblem}
          onCancel={() => setSponsoring(null)}
          onConfirm={(cents) => sponsor.mutate({ league: sponsoring, cents })}
        />
      )}
    </div>
  );
}
