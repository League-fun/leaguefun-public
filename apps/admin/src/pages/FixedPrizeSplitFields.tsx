import {
  FIXED_PRIZE_SPLIT_PRESETS,
  fixedPrizeSplitIssue,
  MAX_FIXED_PRIZE_PLACES,
  ordinal,
  wholePercentFieldValue,
  wholePercentToBps,
} from "@leaguefun/core";
import { Button, Input, Switch } from "@leaguefun/ui";

export function FixedPrizeSplitFields({
  value,
  onChange,
}: {
  value: number[];
  onChange: (value: number[]) => void;
}) {
  const enabled = value.length > 0;
  const issue = fixedPrizeSplitIssue(value);
  const setShare = (index: number, raw: string) => {
    const next = [...value];
    next[index] = wholePercentFieldValue(raw, value[index] ?? 0);
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-3 rounded-md border border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <span className="block text-sm font-medium text-text">
            Fixed paid places
          </span>
          <span className="block text-xs text-text-muted">
            Off uses the power-law ladder.
          </span>
        </span>
        <Switch
          checked={enabled}
          label="Use fixed paid places"
          onChange={(checked) =>
            onChange(checked ? [...FIXED_PRIZE_SPLIT_PRESETS.topThree] : [])
          }
        />
      </div>
      {enabled ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                onChange([...FIXED_PRIZE_SPLIT_PRESETS.winnerTakesAll])
              }
            >
              Winner takes all
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onChange([...FIXED_PRIZE_SPLIT_PRESETS.topThree])}
            >
              Top 3
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {value.map((bps, index) => (
              <Input
                key={ordinal(index + 1)}
                label={`${ordinal(index + 1)} place (%)`}
                inputMode="numeric"
                value={bps > 0 ? String(bps / 100) : ""}
                onChange={(event) => setShare(index, event.target.value)}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {value.length < MAX_FIXED_PRIZE_PLACES ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onChange([...value, wholePercentToBps(1)])}
              >
                Add paid place
              </Button>
            ) : null}
            {value.length > 1 ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onChange(value.slice(0, -1))}
              >
                Remove last place
              </Button>
            ) : null}
          </div>
          {issue ? <p className="text-xs text-danger">{issue}</p> : null}
        </>
      ) : null}
    </div>
  );
}
