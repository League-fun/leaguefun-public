import { Input, Switch } from "@leaguefun/ui";

type WaveExclusionDraft = {
  min_xp: number;
  exclude_from_waves: boolean;
};

/**
 * Wave exclusion follows the XP gate on and off until the operator sets it.
 * An operator choice is never overridden.
 */
export function withMinXp<T extends WaveExclusionDraft>(
  draft: T,
  value: number,
  waveExclusionTouched: boolean,
): T {
  const gated = draft.min_xp > 0;
  const nextGated = value > 0;
  return {
    ...draft,
    min_xp: value,
    exclude_from_waves:
      !waveExclusionTouched && gated !== nextGated
        ? nextGated
        : draft.exclude_from_waves,
  };
}

/**
 * A free league never gets a wave, whatever the operator sets
 * (docs/DECISIONS.md, 2026-11-20, rows 15 and 23). The form sends what the
 * scheduler does.
 */
export function withFreeLeagueWaves<
  T extends { entry_fee_cents: number; exclude_from_waves: boolean },
>(draft: T): T {
  return draft.entry_fee_cents === 0
    ? { ...draft, exclude_from_waves: true }
    : draft;
}

/** The reason a minimum XP cannot be saved, or null. The API refuses the same values. */
export function minXpProblem(value: number): string | null {
  return Number.isInteger(value) && value >= 0
    ? null
    : "Minimum XP must be a whole number, 0 or more.";
}

export function MinXpField({
  value,
  onChange,
}: {
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <Input
      label="Minimum XP"
      type="number"
      min={0}
      step={1}
      value={String(value)}
      hint="Lifetime XP a player needs to enter. 0 lets every player in."
      onChange={(event) => onChange(Number(event.target.value))}
    />
  );
}

export function WaveExclusionSwitch({
  checked,
  entryFeeCents,
  onChange,
}: {
  checked: boolean;
  entryFeeCents: number;
  onChange: (value: boolean) => void;
}) {
  const free = entryFeeCents === 0;
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <div>
        <p className="text-sm font-semibold text-text">Exclude from waves</p>
        <p className="text-xs text-text-muted">
          {free
            ? "A free league never gets a wave, so it counts for no streak."
            : "No wave: these leagues do not count for streaks and send no streak reminders."}
        </p>
      </div>
      <Switch
        label="Exclude from waves"
        checked={free || checked}
        disabled={free}
        onChange={onChange}
      />
    </div>
  );
}
