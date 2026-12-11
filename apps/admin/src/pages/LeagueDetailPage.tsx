import { formatDateTime } from "@leaguefun/core";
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
import { Fragment, type ReactNode } from "react";
import { Link, useParams } from "react-router";
import type {
  AdminChain,
  AdminLeagueLeaderboardRow,
  AdminLeagueMatch,
  AdminLeagueParticipant,
  AdminLeagueReward,
} from "../lib/api";
import { chainOf, explorerUrl } from "../lib/chains";
import { deploymentsQuery, leagueDetailQuery } from "../lib/queries";
import { BotsCard } from "./BotsCard";
import { leaguePhase } from "./LeaguesPage";

/** A link to the league's own chain explorer, or plain text when it has none. */
function ExplorerLink({
  template,
  value,
  children,
}: {
  template: string | undefined;
  value: string;
  children: ReactNode;
}) {
  const href = explorerUrl(template, value);
  if (href === null) {
    return (
      <span className="text-text" title={value}>
        {children}
      </span>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-accent hover:underline"
      title={value}
    >
      {children}
    </a>
  );
}

function shortHash(hash: string): string {
  return hash.length > 12 ? `${hash.slice(0, 10)}…` : hash;
}

function shortWallet(address: string): string {
  return address.length > 12
    ? `${address.slice(0, 6)}…${address.slice(-4)}`
    : address;
}

/** Username when the users row resolved; the DID otherwise (never blank). */
function displayName(row: { username: string; user_id: string }): string {
  return row.username || row.user_id;
}

/**
 * "↓" after a coin the player runs Down. Only Down is marked: Up is the
 * default, and marking it too would widen the roster columns to say nothing.
 * The word beside the arrow is for a screen reader.
 */
function DownMark({
  participant,
  coinId,
}: {
  participant: AdminLeagueParticipant;
  coinId: string;
}) {
  if (!participant.short_coins?.includes(coinId)) return null;
  return (
    <>
      <span aria-hidden="true" className="text-danger">
        ↓
      </span>
      <span className="sr-only"> down</span>
    </>
  );
}

function matchResult(match: AdminLeagueMatch): string {
  if (
    match.participants.length === 0 ||
    match.participants.some((p) => p.points === null)
  )
    return "Pending";
  const [first, second] = match.participants;
  if (match.is_automatic_win) {
    return match.participants.length === 1 && first?.points === 1
      ? `${displayName(first)} — bye win`
      : "Unknown result";
  }
  if (match.participants.length !== 2 || !first || !second)
    return "Unknown result";
  if (first.points === 1 && second.points === 0)
    return `${displayName(first)} won`;
  if (second.points === 1 && first.points === 0)
    return `${displayName(second)} won`;
  if (first.points === 0.5 && second.points === 0.5) return "Draw";
  return "Unknown result";
}

const matchColumns: DataTableColumn<AdminLeagueMatch>[] = [
  {
    key: "round",
    header: "Round",
    sortValue: (match) => match.round_number,
    cell: (match) => match.round_number,
  },
  {
    key: "time",
    header: "Time",
    sortValue: (match) => match.match_time,
    cell: (match) => formatDateTime(match.match_time),
  },
  {
    key: "players",
    header: "Players and scores",
    sortValue: (match) =>
      match.participants.map((p) => displayName(p)).join(" "),
    cell: (match) => (
      <div className="flex flex-col gap-1">
        {match.participants.map((p) => (
          <span key={p.user_id}>
            {displayName(p)}:{" "}
            {p.score === null ? "Pending" : `${(p.score * 100).toFixed(2)}%`} (
            {p.points ?? "—"} pts)
          </span>
        ))}
      </div>
    ),
  },
  {
    key: "result",
    header: "Result",
    sortValue: (match) => matchResult(match),
    cell: (match) => matchResult(match),
  },
];

const participantColumns = (
  chain: AdminChain | undefined,
): DataTableColumn<AdminLeagueParticipant>[] => [
  {
    key: "username",
    header: "Player",
    sortValue: (participant) => displayName(participant),
    cell: (participant) => (
      <span className="flex items-center gap-2">
        <span className="font-medium text-text">
          {displayName(participant)}
        </span>
        {participant.is_bot ? <Badge tone="neutral">bot</Badge> : null}
      </span>
    ),
  },
  {
    key: "wallet_address",
    header: "Wallet",
    nowrap: true,
    // This panel answers "did this player get paid", and the answer lives on
    // the league's chain explorer.
    sortValue: (participant) => participant.wallet_address,
    cell: (participant) => (
      <ExplorerLink
        template={chain?.explorer_address}
        value={participant.wallet_address}
      >
        <code>{shortWallet(participant.wallet_address)}</code>
      </ExplorerLink>
    ),
  },
  {
    key: "captain",
    header: "Captain",
    sortValue: (participant) => participant.captain,
    cell: (participant) => (
      <span className="text-text">
        {participant.captain}
        <DownMark participant={participant} coinId={participant.captain} />
      </span>
    ),
  },
  {
    key: "players",
    header: "Team",
    sortValue: (participant) => participant.players.join(", "),
    cell: (participant) => (
      <span className="text-text-secondary">
        {/* Fragments, not wrapper spans, so the ids and their separators stay
            direct text of this one cell and it still reads as one list. */}
        {participant.players.map((coinId, index) => (
          <Fragment key={coinId}>
            {index === 0 ? "" : ", "}
            {coinId}
            <DownMark participant={participant} coinId={coinId} />
          </Fragment>
        ))}
      </span>
    ),
  },
  {
    key: "joined_at",
    header: "Joined",
    nowrap: true,
    sortValue: (participant) => participant.joined_at,
    cell: (participant) => (
      <span className="text-text-secondary">
        {formatDateTime(participant.joined_at)}
      </span>
    ),
  },
];

const leaderboardColumns: DataTableColumn<AdminLeagueLeaderboardRow>[] = [
  {
    key: "rank",
    header: "Rank",
    align: "right",
    sortValue: (row) => row.rank,
    cell: (row) => <span className="text-text">{row.rank}</span>,
  },
  {
    key: "username",
    header: "Player",
    sortValue: (row) => displayName(row),
    cell: (row) => (
      <span className="font-medium text-text">{displayName(row)}</span>
    ),
  },
  {
    key: "total_points",
    header: "Points",
    align: "right",
    sortValue: (row) => row.total_points,
    cell: (row) => <span className="text-text">{row.total_points}</span>,
  },
  {
    key: "lp_earned",
    header: "LP earned",
    align: "right",
    sortValue: (row) => row.lp_earned,
    cell: (row) => <span className="text-text">{row.lp_earned}</span>,
  },
];

const rewardColumns = (
  chain: AdminChain | undefined,
): DataTableColumn<AdminLeagueReward>[] => [
  {
    key: "rank",
    header: "Rank",
    align: "right",
    sortValue: (reward) => reward.rank,
    cell: (reward) => <span className="text-text">{reward.rank ?? "—"}</span>,
  },
  {
    key: "username",
    header: "Winner",
    sortValue: (reward) => displayName(reward),
    cell: (reward) => (
      <span className="font-medium text-text">
        {displayName(reward) || "—"}{" "}
        {reward.kind === "refund" ? <Badge tone="neutral">Refund</Badge> : null}
      </span>
    ),
  },
  {
    key: "wallet_address",
    header: "Wallet",
    nowrap: true,
    // The rewards table's own wallet column — the same link, because this is
    // the row an operator is actually on when they ask who was paid.
    sortValue: (reward) => reward.wallet_address,
    cell: (reward) => (
      <ExplorerLink
        template={chain?.explorer_address}
        value={reward.wallet_address}
      >
        <code>{shortWallet(reward.wallet_address)}</code>
      </ExplorerLink>
    ),
  },
  {
    key: "amount",
    header: "Amount",
    align: "right",
    sortValue: (reward) => BigInt(reward.amount),
    cell: (reward) => (
      <span className="text-text">{reward.amount_decimal}</span>
    ),
  },
  {
    key: "claimed",
    header: "Claimed",
    sortValue: (reward) => reward.claimed,
    cell: (reward) =>
      reward.claimed ? (
        <Badge tone="success">✓ claimed</Badge>
      ) : (
        <Badge tone="warn">✗ unclaimed</Badge>
      ),
  },
  {
    key: "claimed_at",
    header: "Claimed at",
    nowrap: true,
    sortValue: (reward) => reward.claimed_at,
    cell: (reward) => (
      <span className="text-text-secondary">
        {reward.claimed_at === null ? "—" : formatDateTime(reward.claimed_at)}
      </span>
    ),
  },
  {
    key: "claimed_tx_hash",
    header: "Tx",
    nowrap: true,
    sortValue: (reward) => reward.claimed_tx_hash,
    cell: (reward) =>
      reward.claimed_tx_hash === null ? (
        <span className="text-text-secondary">—</span>
      ) : (
        <ExplorerLink
          template={chain?.explorer_tx}
          value={reward.claimed_tx_hash}
        >
          {shortHash(reward.claimed_tx_hash)}
        </ExplorerLink>
      ),
  },
];

function HeaderFact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs font-medium uppercase tracking-wide text-text-muted">
        {label}
      </span>
      <span className="text-sm text-text">{value}</span>
    </div>
  );
}

export function LeagueDetailPage() {
  const { leagueId } = useParams<{ leagueId: string }>();
  const detail = useQuery(leagueDetailQuery(leagueId ?? ""));
  // Explorer links degrade to plain text while this loads or if it fails.
  const deployments = useQuery(deploymentsQuery());

  if (detail.isPending) {
    return (
      <Card title="League">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </Card>
    );
  }
  if (detail.isError) {
    return (
      <Card title="League">
        <ErrorState
          message={`League failed to load: ${detail.error.message}`}
          onRetry={() => void detail.refetch()}
        />
      </Card>
    );
  }

  const { league, participants, leaderboard, rewards, matches } = detail.data;
  const phase = leaguePhase(league);
  const chain = chainOf(deployments.data?.chains, league.chain);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link to="/leagues" className="text-sm text-accent hover:underline">
          ← All leagues
        </Link>
      </div>

      <Card>
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-display text-2xl font-semibold text-text">
              {league.name}
            </h1>
            <Badge tone={phase === "ended" ? "neutral" : "accent"}>
              {phase}
            </Badge>
            <Badge tone="neutral">{league.league_type}</Badge>
            <Badge tone="neutral">{league.chain_name}</Badge>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            <HeaderFact label="Entry fee" value={league.entry_fee_decimal} />
            <HeaderFact label="Prize pool" value={league.prize_pool_decimal} />
            <HeaderFact
              label="Sponsor seed"
              value={league.sponsor_amount_usdt_decimal}
            />
            <HeaderFact
              label="Players"
              value={String(league.participant_count)}
            />
            <HeaderFact
              label="Enrollment"
              value={`${formatDateTime(league.enrollment_start)} – ${formatDateTime(league.enrollment_end)}`}
            />
            <HeaderFact
              label="Runs"
              value={`${formatDateTime(league.start_time)} – ${formatDateTime(league.end_time)}`}
            />
            <HeaderFact
              label="On-chain id"
              value={
                league.contract_league_id === null
                  ? "not confirmed"
                  : `#${league.contract_league_id}`
              }
            />
            <HeaderFact label="Entry code" value={league.entry_code ?? "—"} />
            <HeaderFact label="Deployment" value={league.deployment_id} />
          </div>
        </div>
      </Card>

      <BotsCard gameMode="league" competitionId={league.id} />

      <Card title="Participants">
        {participants.length === 0 ? (
          <EmptyState
            title="No participants"
            description="Nobody has a confirmed join in this league."
          />
        ) : (
          <DataTable
            columns={participantColumns(chain)}
            rows={participants}
            rowKey={(participant) => participant.user_id}
            minWidth="md"
            label="League participants"
          />
        )}
      </Card>

      <Card title="Matches">
        {matches.length === 0 ? (
          <EmptyState
            title="No matches yet"
            description="Matches appear when round pairings are generated."
          />
        ) : (
          <DataTable
            columns={matchColumns}
            rows={matches}
            rowKey={(match) => match.id}
            minWidth="md"
            label="League matches and results"
          />
        )}
      </Card>

      <Card title="Leaderboard">
        {leaderboard.length === 0 ? (
          <EmptyState
            title="Not finalized"
            description="The leaderboard is written when the league is scored."
          />
        ) : (
          <DataTable
            columns={leaderboardColumns}
            rows={leaderboard}
            rowKey={(row) => row.user_id}
            minWidth="sm"
            label="League leaderboard"
          />
        )}
      </Card>

      <Card title="Winners & claims">
        {rewards.length === 0 ? (
          <EmptyState
            title="No rewards"
            description="No prize distribution has been recorded for this league."
          />
        ) : (
          <DataTable
            columns={rewardColumns(chain)}
            rows={rewards}
            rowKey={(reward) => reward.user_id}
            minWidth="md"
            label="League rewards and claim state"
          />
        )}
      </Card>
    </div>
  );
}
