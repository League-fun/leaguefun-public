import { Button, Input, Modal, Select, Switch } from "@leaguefun/ui";
import { useState } from "react";
import type { OneOffLeagueBody } from "../lib/api";
import {
  formatInZone,
  OPENING_ZONES,
  type OpeningZone,
  wallTimeToInstant,
} from "../lib/opensAt";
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
import { PayoutShape } from "./PayoutShape";

/**
 * Open ONE league, now or at a set time.
 *
 * There is no calendar in this form, and that is the point (owner,
 * 2026-09-11): an operator asking for a single league is not writing a
 * schedule, and asking them for an anchor, a period and a wave key to get one
 * was confusing. The API fills in the scheduling the engine needs. The opening
 * time is the one exception, and it is optional.
 *
 * It is still a `one_shot` schedule underneath, because the engine's claim,
 * voucher and nonce sequence are what make a mint safe and a second mint path
 * beside them is how two of them come to disagree.
 */

const HOUR = 3600;

function blankLeague(): OneOffLeagueBody {
  return {
    name: "",
    comment: "",
    enrollment_seconds: 12 * HOUR,
    league_seconds: 24 * HOUR,
    round_seconds: 12 * HOUR,
    entry_fee_cents: 500,
    sponsor_amount_cents: 0,
    coin_pool_size: 0,
    winner_share_bps: 3000,
    payout_alpha_bps: 6500,
    fixed_prize_split_bps: [],
    discord_gate: null,
    unlisted: false,
    min_xp: 0,
    exclude_from_waves: false,
  };
}

/** When the league opens, as the operator typed it. */
interface Opening {
  later: boolean;
  wall: string;
  zone: OpeningZone;
}

/** The instant the opening names, or the reason it names none. */
function resolveOpening(opening: Opening): {
  instant: Date | null;
  problem: string | null;
} {
  if (!opening.later) return { instant: null, problem: null };
  if (opening.wall === "") {
    return { instant: null, problem: "Set the opening date and time." };
  }
  const instant = wallTimeToInstant(opening.wall, opening.zone);
  if (instant === null) {
    return {
      instant: null,
      problem:
        "That time does not exist in this time zone. The clocks go forward.",
    };
  }
  if (instant.getTime() <= Date.now()) {
    return { instant: null, problem: "The opening time is in the past." };
  }
  return { instant, problem: null };
}

/** The league window on both clocks, so the operator can check the zone. */
function OpeningSummary({
  opensAt,
  enrollmentSeconds,
  leagueSeconds,
}: {
  opensAt: Date;
  enrollmentSeconds: number;
  leagueSeconds: number;
}) {
  const starts = new Date(opensAt.getTime() + enrollmentSeconds * 1000);
  const ends = new Date(starts.getTime() + leagueSeconds * 1000);
  const both = (instant: Date) =>
    `${formatInZone(instant, "UTC")} UTC (${formatInZone(instant, "Europe/Rome")} in Italy)`;
  return (
    <p className="text-xs text-text-muted">
      Players can join from {both(opensAt)}. Play starts {both(starts)} and ends{" "}
      {both(ends)}.
    </p>
  );
}

export interface NewLeagueFormProps {
  pending: boolean;
  problem: string | null;
  onCancel: () => void;
  onSubmit: (body: OneOffLeagueBody) => void;
}

export function NewLeagueForm({
  pending,
  problem,
  onCancel,
  onSubmit,
}: NewLeagueFormProps) {
  const [draft, setDraft] = useState<OneOffLeagueBody>(blankLeague());
  const [waveExclusionTouched, setWaveExclusionTouched] = useState(false);
  const [opening, setOpening] = useState<Opening>({
    later: false,
    wall: "",
    zone: "UTC",
  });
  const { instant: opensAt, problem: openingProblem } = resolveOpening(opening);

  function set<K extends keyof OneOffLeagueBody>(
    key: K,
    value: OneOffLeagueBody[K],
  ) {
    if (key === "min_xp") {
      setDraft(withMinXp(draft, Number(value), waveExclusionTouched));
      return;
    }
    setDraft({ ...draft, [key]: value });
  }

  /** A duration field, in hours, stored as seconds. */
  function hours(
    key: "enrollment_seconds" | "league_seconds" | "round_seconds",
    label: string,
  ) {
    return (
      <Input
        label={label}
        type="number"
        min={1}
        value={String(Math.round(draft[key] / HOUR))}
        onChange={(event) => set(key, Number(event.target.value) * HOUR)}
      />
    );
  }

  const blocker =
    draft.name.trim() === ""
      ? "Name the league to open it."
      : draft.discord_gate && draft.discord_gate.guild_id === ""
        ? "Choose the Discord server, or turn the gate off."
        : (minXpProblem(draft.min_xp) ?? openingProblem);

  return (
    <Modal open onClose={onCancel} title="New league" wide>
      <div className="flex flex-col gap-4">
        <div className="grid gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-4">
            <Input
              label="Name"
              value={draft.name}
              placeholder="Friday Night Special"
              hint="Players see this with a run number: “Friday Night Special - #1”."
              onChange={(event) => set("name", event.target.value)}
            />

            <Input
              label="What it is"
              value={draft.comment}
              placeholder="One-off for the Base launch stream."
              hint="For operators. Players never see it."
              onChange={(event) => set("comment", event.target.value)}
            />

            <DeploymentSelect
              value={draft.deployment_id}
              hint="Where the league lives. The sponsor seed comes from this chain's treasury."
              onChange={(id) => set("deployment_id", id)}
            />

            <Select
              label="Opens"
              value={opening.later ? "later" : "now"}
              options={[
                { value: "now", label: "Now" },
                { value: "later", label: "At a set date and time" },
              ]}
              onChange={(event) =>
                setOpening({
                  ...opening,
                  later: event.target.value === "later",
                })
              }
            />

            {opening.later ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Input
                    label="Opening date and time"
                    type="datetime-local"
                    value={opening.wall}
                    onChange={(event) =>
                      setOpening({ ...opening, wall: event.target.value })
                    }
                  />
                  <Select
                    label="Time zone"
                    value={opening.zone}
                    options={OPENING_ZONES}
                    onChange={(event) =>
                      setOpening({
                        ...opening,
                        zone: event.target.value as OpeningZone,
                      })
                    }
                  />
                </div>
                {opensAt !== null ? (
                  <OpeningSummary
                    opensAt={opensAt}
                    enrollmentSeconds={draft.enrollment_seconds}
                    leagueSeconds={draft.league_seconds}
                  />
                ) : null}
              </>
            ) : null}

            <div className="grid grid-cols-3 gap-3">
              {hours("enrollment_seconds", "Joinable for (hours)")}
              {hours("league_seconds", "Runs for (hours)")}
              {hours("round_seconds", "Round every (hours)")}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <Input
                label="Entry fee (cents)"
                type="number"
                min={0}
                value={String(draft.entry_fee_cents)}
                hint="0 makes it free."
                onChange={(event) =>
                  set("entry_fee_cents", Number(event.target.value))
                }
              />
              <Input
                label="Sponsor seed (cents)"
                type="number"
                min={0}
                value={String(draft.sponsor_amount_cents)}
                hint="Drawn from the chosen chain's treasury. It opens unseeded if the treasury is short."
                onChange={(event) =>
                  set("sponsor_amount_cents", Number(event.target.value))
                }
              />
            </div>

            <Input
              label="Coin pool size"
              type="number"
              min={0}
              value={String(draft.coin_pool_size)}
              hint="How many of the top coins this league draws from. 0 uses the platform default of 200."
              onChange={(event) =>
                set("coin_pool_size", Number(event.target.value))
              }
            />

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

            <div className="flex min-h-11 items-center justify-between gap-3">
              <div>
                <p className="text-sm font-semibold text-text">Unlisted</p>
                <p className="text-xs text-text-muted">
                  Hide this league from public lists and waves.
                </p>
              </div>
              <Switch
                label="Unlisted"
                checked={draft.unlisted}
                onChange={(value) => set("unlisted", value)}
              />
            </div>
          </div>

          <div className="flex flex-col gap-4">
            <DiscordGateFields
              value={draft.discord_gate}
              onChange={(value) => set("discord_gate", value)}
            />

            <FixedPrizeSplitFields
              value={draft.fixed_prize_split_bps}
              onChange={(value) => set("fixed_prize_split_bps", value)}
            />

            <div className="flex flex-col gap-2">
              {draft.fixed_prize_split_bps.length > 0 ? (
                <p className="text-xs text-text-muted">
                  The fixed split replaces the winner share and payout
                  steepness.
                </p>
              ) : null}
              <div className="grid grid-cols-2 gap-3">
                <Input
                  label="Winner share (bps)"
                  type="number"
                  min={100}
                  max={10000}
                  disabled={draft.fixed_prize_split_bps.length > 0}
                  value={String(draft.winner_share_bps)}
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
                  disabled={draft.fixed_prize_split_bps.length > 0}
                  value={String(draft.payout_alpha_bps)}
                  hint="6500 is an exponent of 0.65. Higher pays rank 1 more and the tail less."
                  onChange={(event) =>
                    set("payout_alpha_bps", Number(event.target.value))
                  }
                />
              </div>
            </div>

            <PayoutShape
              winnerShareBps={draft.winner_share_bps}
              payoutAlphaBps={draft.payout_alpha_bps}
              fixedPrizeSplitBps={draft.fixed_prize_split_bps}
            />
          </div>
        </div>

        {problem !== null && (
          <p className="rounded-md bg-surface-raised px-3 py-2 text-sm text-danger">
            {problem}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-end gap-3">
          <p className="mr-auto text-xs text-text-secondary">
            {blocker ??
              (opensAt === null
                ? "The league opens within about a minute. It runs once."
                : `The league opens at ${formatInZone(opensAt, "UTC")} UTC. It runs once.`)}
          </p>
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={pending || blocker !== null}
            onClick={() =>
              onSubmit({
                ...withFreeLeagueWaves(draft),
                ...(opensAt === null
                  ? {}
                  : { opens_at: opensAt.toISOString() }),
              })
            }
          >
            {!opening.later
              ? pending
                ? "Opening…"
                : "Open the league"
              : pending
                ? "Scheduling…"
                : "Schedule the league"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
