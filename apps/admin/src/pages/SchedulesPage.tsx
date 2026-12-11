import { formatDateTimeUTC, xpGateLabel } from "@leaguefun/core";
import {
  Badge,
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
  Switch,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
  adminApi,
  type ScheduleBody,
  type ScheduleRow,
  type WaveSplitRefusal,
} from "../lib/api";
import { MAX_BOTS, scheduleBotProblem } from "../lib/bots";
import { adminQueryKeys, schedulesQuery } from "../lib/queries";
import { CronComposer } from "./CronComposer";
import { DeploymentSelect } from "./DeploymentSelect";
import { DiscordGateFields } from "./DiscordGateFields";
import { FixedPrizeSplitFields } from "./FixedPrizeSplitFields";
import {
  MinXpField,
  minXpProblem,
  WaveExclusionSwitch,
  withFreeLeagueWaves,
  withMinXp,
} from "./MinXpField";
import { NextRuns } from "./NextRuns";
import { PayoutShape } from "./PayoutShape";

/**
 * The operator's schedule surface.
 *
 * Two columns exist because of the streak, not because they look useful. A
 * league's "#N" comes from the job's own counter, and a player's streak counts
 * waves through `leagues.wave_id` — so "Next league" and "Wave" are what let an
 * operator see, before saving, that an edit is about to renumber a league or
 * move a job out of the wave its siblings are in. The API refuses the second
 * one outright; this page is where the refusal is read and answered.
 */

const HOUR = 3600;

/** Seconds as the operator thinks of them: hours, unless it is not whole. */
function asHours(seconds: number): string {
  if (seconds === 0) return "—";
  const hours = seconds / HOUR;
  return Number.isInteger(hours) ? `${hours}h` : `${Math.round(seconds / 60)}m`;
}

/**
 * What this schedule does, in the words the row can honestly claim.
 *
 * A one-shot carries an interval only because the interval kind's CHECK needs
 * an anchor and a period; it retires on its first claim and the period is never
 * used for a second fire. Rendering it said "every 36h" about a league that runs
 * once — the value was enrollment + league duration added together, which is an
 * implementation detail, not a cadence.
 */
function cadenceOf(row: ScheduleRow): string {
  if (row.one_shot) return "one-off";
  if (row.kind === "cron") return row.cron_expr ?? "cron";
  return `every ${asHours(row.interval_seconds)}`;
}

function money(cents: number): string {
  return cents === 0 ? "free" : `$${(cents / 100).toFixed(2)}`;
}

/** Why the number is not a field: it continues what the name already carries. */
function nameHint(name: string): string {
  return `Leagues are named "${name || "Name"} - #N". The number continues whatever this name already carries, across both the current and the retired naming — it is never typed.`;
}

/** Why the key matters: it is the grouping a player's streak counts. */
const WAVE_KEY_HINT =
  "Schedules that share a key and a period form one wave, and a player's streak counts waves. Give a different cadence its own key.";

/** An empty draft, in the shape the form edits. */
function blankDraft(): ScheduleBody {
  return {
    display_name: "",
    comment: "",
    kind: "interval",
    anchor_at: new Date().toISOString().slice(0, 19) + "Z",
    interval_seconds: 24 * HOUR,
    wave_key: "default",
    enrollment_seconds: 12 * HOUR,
    league_seconds: 24 * HOUR,
    round_seconds: 12 * HOUR,
    announce_lead_seconds: 0,
    coin_pool_size: 0,
    one_shot: false,
    // Stated, not defaulted: there is no platform default any more, and a form
    // that starts blank makes an operator guess at a number they cannot read.
    winner_share_bps: 3000,
    payout_alpha_bps: 6500,
    fixed_prize_split_bps: [],
    entry_fee_cents: 500,
    sponsor_amount_cents: 0,
    bot_count: 0,
    enabled: false,
    discord_gate: null,
    unlisted: false,
    min_xp: 0,
    exclude_from_waves: false,
  };
}

function draftOf(row: ScheduleRow): ScheduleBody {
  return {
    // The preview plans from this schedule's stored cursor, which is what the
    // engine plans from. Without it an edit previews the original grid.
    id: row.id,
    display_name: row.display_name,
    comment: row.comment,
    enabled: row.enabled,
    kind: row.kind,
    cron_expr: row.cron_expr,
    timezone: row.timezone,
    anchor_at: row.anchor_at,
    interval_seconds: row.interval_seconds,
    announce_lead_seconds: row.announce_lead_seconds,
    coin_pool_size: row.coin_pool_size,
    one_shot: row.one_shot,
    winner_share_bps: row.winner_share_bps,
    payout_alpha_bps: row.payout_alpha_bps,
    fixed_prize_split_bps: row.fixed_prize_split_bps ?? [],
    wave_key: row.wave_key,
    wave_window_seconds: row.wave_window_seconds,
    enrollment_seconds: row.enrollment_seconds,
    league_seconds: row.league_seconds,
    round_seconds: row.round_seconds,
    entry_fee_cents: row.entry_fee_cents,
    sponsor_amount_cents: row.sponsor_amount_cents,
    bot_count: row.bot_count ?? 0,
    deployment_id: row.deployment_id,
    discord_gate: row.discord_gate ?? null,
    unlisted: row.unlisted ?? false,
    min_xp: row.min_xp ?? 0,
    exclude_from_waves: row.exclude_from_waves,
  };
}

/** The 409 the wave guard answers with, if that is what this error carries. */
function waveSplitOf(thrown: unknown): WaveSplitRefusal | null {
  const body = (thrown as { body?: unknown })?.body;
  if (body && typeof body === "object" && "splits_from" in body) {
    return body as WaveSplitRefusal;
  }
  return null;
}

/** The message of whatever a mutation threw: the failure result, or an Error. */
function messageOf(thrown: unknown): string {
  const failure = thrown as { error?: unknown };
  if (typeof failure?.error === "string") return failure.error;
  return thrown instanceof Error ? thrown.message : String(thrown);
}

export function SchedulesPage() {
  const queryClient = useQueryClient();
  const schedules = useQuery(schedulesQuery());
  const [editing, setEditing] = useState<ScheduleRow | null>(null);

  // Client-side search and state filter, the same shape ReferralsPage uses:
  // this endpoint returns the whole list, so the loaded rows ARE the rows, and
  // a filter over them cannot lie about what it searched. LeaguesPage is
  // server-paginated and does this on the server for that reason.
  const [query, setQuery] = useState("");
  const [state, setState] = useState("");
  const [draft, setDraft] = useState<ScheduleBody | null>(null);
  const [split, setSplit] = useState<WaveSplitRefusal | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // True while a modal is open, so the page-level banner stands down and the
  // form shows the refusal instead.
  const formProblem = draft === null ? null : problem;

  const invalidate = () =>
    void queryClient.invalidateQueries({
      queryKey: adminQueryKeys.schedules.list(),
    });

  const closeForm = () => {
    setDraft(null);
    setEditing(null);
    setSplit(null);
    setProblem(null);
  };

  const save = useMutation({
    mutationFn: async (body: ScheduleBody) => {
      const result = editing
        ? await adminApi.updateSchedule(editing.id, body)
        : await adminApi.createSchedule(body);
      if (!result.ok) throw result;
      return result.data;
    },
    onSuccess: () => {
      invalidate();
      closeForm();
    },
    onError: (error) => {
      const refusal = waveSplitOf(error);
      // A split is not a failure — it is a decision the operator has to make
      // knowing who it separates. Anything else is an ordinary error.
      if (refusal) setSplit(refusal);
      else setProblem(messageOf(error));
    },
  });

  const toggle = useMutation({
    mutationFn: async (row: ScheduleRow) => {
      const result = await adminApi.setScheduleEnabled(row.id, !row.enabled);
      if (!result.ok) throw result;
      return result.data;
    },
    onSuccess: invalidate,
    onError: (error) => setProblem(messageOf(error)),
  });

  const remove = useMutation({
    mutationFn: async (row: ScheduleRow) => {
      const result = await adminApi.deleteSchedule(row.id);
      if (!result.ok) throw result;
      return result.data;
    },
    onSuccess: invalidate,
    onError: (error) => setProblem(messageOf(error)),
  });

  // Matches what the row SHOWS, not the raw record: an operator searching
  // "every 36h" or "one-off" is reading the cadence cell, so cadenceOf is what
  // the needle is tested against.
  const visible = useMemo(() => {
    const rows = schedules.data ?? [];
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (state === "running" && !row.enabled) return false;
      if (state === "paused" && row.enabled) return false;
      if (needle === "") return true;
      return (
        row.display_name.toLowerCase().includes(needle) ||
        (row.comment ?? "").toLowerCase().includes(needle) ||
        row.wave_key.toLowerCase().includes(needle) ||
        cadenceOf(row).toLowerCase().includes(needle)
      );
    });
  }, [schedules.data, query, state]);

  const columns: DataTableColumn<ScheduleRow>[] = [
    {
      key: "display_name",
      header: "Schedule",
      sortValue: (row) => row.display_name,
      cell: (row) => (
        <div className="flex max-w-xs flex-col gap-0.5">
          <span className="text-text">{row.display_name}</span>
          <span className="text-xs text-text-secondary">
            {cadenceOf(row)} · {money(row.entry_fee_cents)}
            {row.sponsor_amount_cents > 0
              ? ` · seeded ${money(row.sponsor_amount_cents)}`
              : ""}
            {row.min_xp ? ` · ${xpGateLabel(row.min_xp)}` : ""}
            {row.bot_count > 0 ? ` · ${row.bot_count} bots` : ""}
            {row.exclude_from_waves ? " · no wave" : ""}
          </span>
          {row.comment !== "" && (
            <span
              className="line-clamp-2 text-xs text-text-muted"
              title={row.comment}
            >
              {row.comment}
            </span>
          )}
        </div>
      ),
    },
    {
      key: "enabled",
      header: "State",
      sortValue: (row) => (row.enabled ? "running" : "paused"),
      cell: (row) => (
        <Badge tone={row.enabled ? "success" : "neutral"}>
          {row.enabled ? "running" : "paused"}
        </Badge>
      ),
    },
    {
      key: "chain",
      header: "Chain",
      sortValue: (row) => row.chain_name,
      cell: (row) => (
        <span className="text-text-secondary" title={row.deployment_id}>
          {row.chain_name}
        </span>
      ),
    },
    {
      key: "next_league_name",
      header: "Next league",
      sortValue: (row) => row.next_league_name,
      cell: (row) => (
        <div className="flex flex-col">
          <code className="text-text">{row.next_league_name}</code>
          <span className="text-xs text-text-secondary">
            {row.fire_count} fired
          </span>
        </div>
      ),
    },
    {
      key: "next_fire_at",
      header: "Next fire",
      sortValue: (row) => row.next_fire_at,
      cell: (row) => (
        <span className="text-text-secondary">
          {row.next_fire_at === null
            ? "—"
            : `${formatDateTimeUTC(row.next_fire_at)} UTC`}
        </span>
      ),
    },
    {
      key: "next_wave_id",
      header: "Wave",
      sortValue: (row) => row.wave_key,
      cell: (row) => (
        <div className="flex flex-col">
          <code className="text-xs text-text-secondary">
            {row.next_wave_id === null
              ? "—"
              : `${row.next_wave_id.slice(0, 8)}…`}
          </code>
          <span className="text-xs text-text-secondary">
            key {row.wave_key}
          </span>
        </div>
      ),
    },
    {
      key: "winner_share_bps",
      header: "Prize ladder",
      sortValue: (row) => row.payout_summary,
      cell: (row) => (
        <span className="text-text-secondary text-xs">
          {row.payout_summary}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      align: "right",
      cell: (row) => (
        <div className="flex justify-end gap-2">
          {/* A one-shot has no calendar to edit: it fires once and retires. */}
          {!row.one_shot && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditing(row);
                setDraft(draftOf(row));
                setSplit(null);
                setProblem(null);
              }}
            >
              Edit
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            disabled={toggle.isPending}
            onClick={() => toggle.mutate(row)}
          >
            {row.enabled ? "Pause" : "Resume"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            // A job that has fired keeps its rows: they are what refuse a
            // replay. The API refuses too; this only stops the pointless trip.
            disabled={!row.deletable || remove.isPending}
            title={
              row.deletable
                ? "Delete this schedule"
                : "This schedule has fired. Pause it instead — its fire rows are what stop a replay re-minting its leagues."
            }
            onClick={() => remove.mutate(row)}
          >
            Delete
          </Button>
        </div>
      ),
    },
  ];

  return (
    <Card
      title="Schedules"
      action={
        <div className="flex gap-2">
          <Button
            size="sm"
            onClick={() => {
              setEditing(null);
              setDraft(blankDraft());
              setSplit(null);
              setProblem(null);
            }}
          >
            New schedule
          </Button>
        </div>
      }
    >
      {/* Pause and delete act on a row with no modal open, so their failure
          belongs here. A SAVE failure goes into the form — a banner behind an
          open modal is a message nobody reads. */}
      {problem !== null && formProblem === null && (
        <p className="mb-4 rounded-md bg-surface-raised px-3 py-2 text-sm text-text">
          {problem}
        </p>
      )}
      {schedules.isPending ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : schedules.isError ? (
        <ErrorState
          message={`Schedules failed to load: ${schedules.error.message}`}
          onRetry={() => void schedules.refetch()}
        />
      ) : schedules.data.length === 0 ? (
        <EmptyState
          title="No schedules"
          description="Nothing is scheduled to mint. Create one to start a recurring league."
        />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-3 sm:flex-row">
            <div className="flex-1">
              <Input
                type="search"
                label="Search schedules"
                placeholder="Name, comment, cadence or wave key"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="sm:w-48">
              <Select
                label="State"
                value={state}
                onChange={(event) => setState(event.target.value)}
                options={[
                  { value: "", label: "All" },
                  { value: "running", label: "Running" },
                  { value: "paused", label: "Paused" },
                ]}
              />
            </div>
          </div>
          {visible.length === 0 ? (
            <EmptyState
              title="No schedules match"
              description="Clear the search or the state filter to see them all."
            />
          ) : (
            <DataTable
              columns={columns}
              rows={visible}
              rowKey={(row) => row.id}
              minWidth="lg"
              label="Scheduled leagues"
            />
          )}
        </div>
      )}

      {draft !== null && (
        <ScheduleForm
          draft={draft}
          editing={editing !== null}
          split={split}
          problem={formProblem}
          pending={save.isPending}
          onChange={setDraft}
          onCancel={closeForm}
          onSubmit={(acknowledge) =>
            save.mutate({
              ...withFreeLeagueWaves(draft),
              acknowledge_wave_split: acknowledge,
            })
          }
        />
      )}
    </Card>
  );
}

interface FormProps {
  draft: ScheduleBody;
  editing: boolean;
  split: WaveSplitRefusal | null;
  /** A refusal that is not a wave split: a bad duration, a bad bps, a 409 name. */
  problem: string | null;
  pending: boolean;
  onChange: (next: ScheduleBody) => void;
  onCancel: () => void;
  onSubmit: (acknowledgeWaveSplit: boolean) => void;
}

/** Local refusals that block Save before the API sees the draft. */
function scheduleFormLocalProblem(draft: ScheduleBody): string | null {
  return (
    minXpProblem(draft.min_xp) ??
    scheduleBotProblem({
      botCount: draft.bot_count ?? 0,
      entryFeeCents: draft.entry_fee_cents,
      sponsorAmountCents: draft.sponsor_amount_cents ?? 0,
      discordGated: draft.discord_gate != null,
    })
  );
}

function ScheduleForm({
  draft,
  editing,
  split,
  problem,
  pending,
  onChange,
  onCancel,
  onSubmit,
}: FormProps) {
  const [waveExclusionTouched, setWaveExclusionTouched] = useState(
    draft.min_xp > 0,
  );
  const set = <K extends keyof ScheduleBody>(
    key: K,
    value: ScheduleBody[K],
  ) => {
    if (key === "min_xp") {
      onChange(withMinXp(draft, Number(value), waveExclusionTouched));
      return;
    }
    onChange({ ...draft, [key]: value });
  };
  const localProblem = scheduleFormLocalProblem(draft);
  const shownProblem = localProblem ?? problem;
  const saveBlocked = localProblem !== null;
  // NextRuns still needs a whole min_xp when the typed value is fractional.
  const xpProblem = minXpProblem(draft.min_xp);

  const hours = (key: keyof ScheduleBody, label: string) => (
    <Input
      label={label}
      type="number"
      min={0}
      step={0.5}
      value={String((draft[key] as number) / HOUR)}
      onChange={(event) =>
        set(key, Math.round(Number(event.target.value) * HOUR) as never)
      }
    />
  );

  return (
    <Modal
      open
      onClose={onCancel}
      title={editing ? "Edit schedule" : "New schedule"}
      wide
    >
      <div className="flex flex-col gap-4">
        <Input
          label="Name"
          value={draft.display_name}
          placeholder="Degen Summer"
          hint={nameHint(draft.display_name)}
          onChange={(event) => set("display_name", event.target.value)}
        />

        <Input
          label="What it is"
          value={draft.comment ?? ""}
          placeholder="Slot 1 of the 108-hour wave. 5 USDC."
          hint="For operators, never shown to players. The display name has to be the league name they read, so it cannot also say what this schedule is for."
          onChange={(event) => set("comment", event.target.value)}
        />

        <DeploymentSelect
          value={draft.deployment_id}
          readOnly={editing}
          hint={
            editing
              ? "Fixed when the schedule was created. Create another schedule for another chain."
              : "Where its leagues live. The sponsor seed comes from this chain's treasury."
          }
          onChange={(id) => set("deployment_id", id)}
        />

        <DiscordGateFields
          value={draft.discord_gate}
          onChange={(value) => set("discord_gate", value)}
        />

        <div className="flex min-h-11 items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-text">Unlisted</p>
            <p className="text-xs text-text-muted">
              Hide minted leagues from public lists and waves.
            </p>
          </div>
          <Switch
            label="Unlisted"
            checked={draft.unlisted}
            onChange={(value) => set("unlisted", value)}
          />
        </div>

        <MinXpField
          value={draft.min_xp}
          onChange={(value) => set("min_xp", value)}
        />

        <WaveExclusionSwitch
          checked={draft.exclude_from_waves}
          entryFeeCents={draft.entry_fee_cents}
          onChange={(value) => {
            setWaveExclusionTouched(true);
            set("exclude_from_waves", value);
          }}
        />

        <Select
          label="Kind"
          value={draft.kind}
          options={[
            { value: "interval", label: "Interval (anchor plus period)" },
            { value: "cron", label: "Cron expression" },
          ]}
          onChange={(event) =>
            set("kind", event.target.value as "interval" | "cron")
          }
        />

        {draft.kind === "interval" ? (
          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Anchor (UTC)"
              value={draft.anchor_at ?? ""}
              onChange={(event) => set("anchor_at", event.target.value)}
            />
            {hours("interval_seconds", "Every")}
          </div>
        ) : (
          <CronComposer
            value={draft.cron_expr ?? ""}
            onChange={(expr) => set("cron_expr", expr)}
          />
        )}

        {/* What the schedule above actually does. It is here rather than at the
            end of the form because the durations below change the windows it
            draws, and an operator reads it while editing them. */}
        <div className="rounded-md border border-line p-3">
          {/* The API refuses a fractional min_xp; it does not change the fire times. */}
          <NextRuns draft={xpProblem ? { ...draft, min_xp: 0 } : draft} />
        </div>

        <div className="grid grid-cols-3 gap-3">
          {hours("enrollment_seconds", "Enrollment (hours)")}
          {hours("league_seconds", "League runs (hours)")}
          {hours("round_seconds", "Round every (hours)")}
        </div>

        <div className="grid grid-cols-2 gap-3">
          {hours("announce_lead_seconds", "Upcoming before open (hours)")}
          <Input
            label="Coin pool size"
            type="number"
            min={0}
            value={String(draft.coin_pool_size ?? 0)}
            hint="How many of the top coins this league draws from. 0 uses the platform default of 200."
            onChange={(event) =>
              set("coin_pool_size", Number(event.target.value))
            }
          />
        </div>

        <FixedPrizeSplitFields
          value={draft.fixed_prize_split_bps ?? []}
          onChange={(value) => set("fixed_prize_split_bps", value)}
        />

        <div className="flex flex-col gap-2">
          {(draft.fixed_prize_split_bps ?? []).length > 0 ? (
            <p className="text-xs text-text-muted">
              The fixed split replaces the winner share and payout steepness.
            </p>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Winner share (bps)"
              type="number"
              min={100}
              max={10000}
              disabled={(draft.fixed_prize_split_bps ?? []).length > 0}
              value={String(draft.winner_share_bps ?? 3000)}
              hint="How much of the leaderboard is paid. 3000 is the top 30%."
              onChange={(event) =>
                set("winner_share_bps", Number(event.target.value))
              }
            />
            <Input
              label="Payout steepness (alpha bps)"
              type="number"
              min={1}
              max={30000}
              disabled={(draft.fixed_prize_split_bps ?? []).length > 0}
              value={String(draft.payout_alpha_bps ?? 6500)}
              hint="6500 is an exponent of 0.65. Higher pays rank 1 more and the tail less."
              onChange={(event) =>
                set("payout_alpha_bps", Number(event.target.value))
              }
            />
          </div>
        </div>

        <PayoutShape
          winnerShareBps={draft.winner_share_bps ?? 3000}
          payoutAlphaBps={draft.payout_alpha_bps ?? 6500}
          fixedPrizeSplitBps={draft.fixed_prize_split_bps ?? []}
        />

        <div className="grid grid-cols-2 gap-3">
          <Input
            label="Entry fee (cents)"
            type="number"
            min={0}
            value={String(draft.entry_fee_cents)}
            onChange={(event) =>
              set("entry_fee_cents", Number(event.target.value))
            }
          />
          <Input
            label="Sponsor seed (cents)"
            type="number"
            min={0}
            value={String(draft.sponsor_amount_cents ?? 0)}
            onChange={(event) =>
              set("sponsor_amount_cents", Number(event.target.value))
            }
          />
        </div>

        <Input
          label="Bots per league"
          type="number"
          min={0}
          max={MAX_BOTS}
          value={String(draft.bot_count ?? 0)}
          hint="Planted on each minted league once it is on chain. 0 means none. Free, unsponsored schedules only."
          onChange={(event) => set("bot_count", Number(event.target.value))}
        />

        <Input
          label="Wave key"
          value={draft.wave_key ?? "default"}
          hint={WAVE_KEY_HINT}
          onChange={(event) => set("wave_key", event.target.value)}
        />

        {shownProblem !== null && split === null && (
          <p className="rounded-md bg-surface-raised px-3 py-2 text-sm text-danger">
            {shownProblem}
          </p>
        )}

        {split !== null && (
          <div className="flex flex-col gap-2 rounded-md bg-surface-raised px-3 py-3">
            <p className="text-sm text-text">
              This would leave the wave shared with{" "}
              <strong>{split.splits_from.join(", ")}</strong>.
            </p>
            <p className="text-xs text-text-secondary">{split.why}</p>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          {split !== null ? (
            <Button
              size="sm"
              disabled={pending || saveBlocked}
              onClick={() => onSubmit(true)}
            >
              Split the wave and save
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={pending || saveBlocked}
              onClick={() => onSubmit(false)}
            >
              {editing ? "Save" : "Create"}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
