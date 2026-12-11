import { formatDateTimeUTC } from "@leaguefun/core";
import { Badge, ErrorState, Skeleton } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { type ScheduleBody, schedulePreviewQuery } from "../lib/queries";

/**
 * What this schedule actually does, before it is saved.
 *
 * The dates come from the API, which plans them with the same `NextFire` the
 * tick uses, so the panel cannot promise a calendar the engine will not keep.
 *
 * The wave column is here for the streak. A player's streak counts waves
 * through `leagues.wave_id`, and a cron schedule that straddles a wave-window
 * boundary splits its runs across waves — the one honest limitation of the wave
 * derivation. Seeing the repeat before saving is what makes it a choice.
 */
export function NextRuns({ draft }: { draft: ScheduleBody }) {
  const preview = useQuery(schedulePreviewQuery(draft));

  if (preview.isPending) {
    return <Skeleton className="h-24 w-full" />;
  }
  if (preview.isError) {
    return (
      <ErrorState
        message={`Cannot plan this schedule: ${preview.error.message}`}
      />
    );
  }
  const runs = preview.data.runs;
  if (runs.length === 0) {
    return (
      <p className="text-sm text-text-secondary">
        {preview.data.note ?? "This schedule produces no run."}
      </p>
    );
  }

  // One colour per distinct wave, so a split reads at a glance rather than by
  // comparing uuids.
  const waves = [
    ...new Set(
      runs.flatMap((run) => (run.wave_id === null ? [] : [run.wave_id])),
    ),
  ];

  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs text-text-secondary">
        The next {runs.length} runs. Times are UTC.
      </span>
      <ul className="flex flex-col gap-1">
        {runs.map((run) => (
          <li
            key={run.fire_at}
            className="flex items-center justify-between gap-3 text-sm"
          >
            <span className="text-text">{formatDateTimeUTC(run.fire_at)}</span>
            <span className="flex flex-col text-text-secondary text-xs">
              <span>
                joinable until {formatDateTimeUTC(run.enrollment_end)}
              </span>
              <span>ends {formatDateTimeUTC(run.end_time)}</span>
            </span>
            {run.wave_id !== null && (
              <Badge
                tone={waves.indexOf(run.wave_id) === 0 ? "neutral" : "warn"}
              >
                wave {waves.indexOf(run.wave_id) + 1}
              </Badge>
            )}
          </li>
        ))}
      </ul>
      {waves.length > 1 && (
        <span className="text-xs text-text-secondary">
          These runs fall in {waves.length} waves. A player's streak counts
          waves, so runs in one wave count once.
        </span>
      )}
    </div>
  );
}
