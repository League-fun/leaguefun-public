import { cx, Skeleton } from "@leaguefun/ui";
import { useState } from "react";
import { isPodiumRank, positionArtUrl } from "../lib/positionArt";

/**
 * A standings rank on its position plate (`public/position/`). One component
 * for every surface, so a rank looks the same wherever it appears.
 *
 * The plate is an `<img>` under the number rather than a CSS background:
 * invariant 3 bans the inline style a per-rank background URL needs, and an
 * `<img>` gets an `onError` fallback a background cannot detect.
 */
/**
 * Two sizes rather than two components: the winners reveal leads with the same
 * plate the standings rows use, and a hero rank at row scale reads as a table
 * cell.
 */
const SIZE_CLASSES = {
  row: "h-[30px] w-[76px] text-sm",
  hero: "h-[52px] w-[132px] text-2xl",
} as const;

export interface RankBadgeProps {
  rank: number;
  /**
   * Some boards have no ranking yet (every LP is 0 before scoring). Show an em
   * dash rather than crowning an arbitrary row #1.
   */
  unranked?: boolean;
  /** The rank is still being read. */
  loading?: boolean;
  size?: keyof typeof SIZE_CLASSES;
  className?: string;
}

export function RankBadge({
  rank,
  unranked,
  loading,
  size = "row",
  className,
}: RankBadgeProps) {
  const art = positionArtUrl(rank);
  // The failed URL, not a boolean: standings re-sort, so one instance renders
  // rank 4's shared plate and then rank 3's bronze one, and a boolean would
  // latch on the first failure for the life of that row.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = failedUrl === art;
  const podium = isPodiumRank(rank);
  const label = unranked ? "—" : `#${rank}`;

  // The plate owns its placeholder, so the two boxes cannot drift. A caller
  // that draws its own copies these sizes, and keeps the old box on the day
  // the plate is resized here.
  if (loading) {
    return (
      <Skeleton className={cx(SIZE_CLASSES[size], className)} shape="full" />
    );
  }

  return (
    <span
      className={cx(
        "relative inline-flex shrink-0 items-center justify-center",
        SIZE_CLASSES[size],
        // Only when the plate is unavailable, so the artwork is never doubled
        // up behind a solid fill.
        failed && "rounded-full bg-surface-bright",
        className,
      )}
    >
      {failed ? null : (
        <img
          src={art}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 size-full"
          onError={() => setFailedUrl(art)}
        />
      )}
      <span
        className={cx(
          "relative font-bold tabular-nums",
          // Dark ink over gold, silver and bronze; light over the plain plate.
          !failed && podium ? "text-text-inverse" : "text-text",
        )}
      >
        {label}
      </span>
    </span>
  );
}
