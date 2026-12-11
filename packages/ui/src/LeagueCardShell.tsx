import type { ReactNode } from "react";
import { cx } from "./cx";
import { Title } from "./Title";

/**
 * The league card: a cover photo that fades into a liquid pane.
 *
 *   cover   the photo, with the tags over its top edge
 *   title   uppercase, over the photo's lower edge, where the fade holds it
 *   body    the numbers and the action
 *
 * The card fixes the cover's height only. The body sizes to its content, so
 * the anatomy holds from 320px up.
 */

export interface LeagueCoverProps {
  /** From `leagueCoverUrl(league.id)` in @leaguefun/core. */
  url: string;
  /**
   * Set on the page's Largest Contentful Paint image, and on no other.
   *
   * A lazy image is not requested until layout has run, which puts the one
   * request LCP is measured on behind the first layout pass.
   * `fetchpriority="high"` queues it ahead of the other covers, and a
   * synchronous decode presents it on the same frame. A dozen competing
   * high-priority photos are slower than one, so this is opt-in.
   */
  priority?: boolean;
  className?: string;
}

/**
 * A league's cover art. A real `<img>`, not a background: `src` takes a
 * runtime URL with no inline style. The art is decorative, because the league
 * name sits beside it.
 */
export function LeagueCover({
  url,
  priority = false,
  className,
}: LeagueCoverProps) {
  return (
    <img
      src={url}
      alt=""
      aria-hidden="true"
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : undefined}
      decoding={priority ? "sync" : "async"}
      data-slot="league-cover"
      className={cx("object-cover object-center", className)}
    />
  );
}

/**
 * The card's edge and its pointer answer, shared by every league surface.
 *
 * A hover lifts the card 2px and lights its edge. The lift is the `translate`
 * property, so a card at rest carries no transform and does not become the
 * containing block for a `fixed` descendant.
 */
export const leagueSurfaceClasses = cx(
  "overflow-hidden rounded-lg border border-line",
  // The pane: an open ground, the sheen over the deep wash, and a blurred,
  // saturated backdrop. The ambient light of the page shows through it.
  "bg-panel-glass bg-glass-liquid-league",
  "backdrop-blur-glass backdrop-saturate-(--lf-glass-saturate)",
  "transition-[translate,border-color,box-shadow] duration-300",
  "hover:-translate-y-0.5 hover:border-accent/50",
);

export interface LeagueCardShellProps {
  coverUrl: string;
  title: ReactNode;
  /** Tags over the cover's top-left corner: league type, chain, status. */
  tags?: ReactNode;
  /** One tag over the cover's top-right corner: the countdown. */
  corner?: ReactNode;
  /** The numbers and the action. */
  children: ReactNode;
  /** A completed league adds the prize glow. */
  completed?: boolean;
  priority?: boolean;
  className?: string;
}

export function LeagueCardShell({
  coverUrl,
  title,
  tags,
  corner,
  children,
  completed = false,
  priority = false,
  className,
}: LeagueCardShellProps) {
  return (
    <div
      className={cx(
        // flex h-full: a grid row stretches the <li>, and a block child does
        // not fill a stretched parent on its own.
        "group/card relative flex h-full flex-col",
        leagueSurfaceClasses,
        // One box-shadow utility per state. Two utilities do not add up: the
        // later rule wins, so a hover glow would replace the prize glow.
        completed
          ? "shadow-card-completed hover:shadow-card-completed-hover"
          : "shadow-card hover:shadow-card-hover",
        className,
      )}
    >
      <div className="relative h-44 shrink-0 sm:h-52">
        <LeagueCover
          url={coverUrl}
          priority={priority}
          className="absolute inset-0 size-full transition-transform duration-700 ease-out group-hover/card:scale-105"
        />
        {/* The fade into the pane. Its top holds the tags and its foot holds
            the title on a bright cover. */}
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-linear-to-b from-bg-deep/45 via-surface/20 to-surface/95"
        />
        {tags || corner ? (
          <div className="absolute inset-x-4 top-3 flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap gap-1.5">{tags}</div>
            {corner ? <div className="shrink-0">{corner}</div> : null}
          </div>
        ) : null}
        <Title
          as="h3"
          level="card"
          className="absolute inset-x-4 bottom-1 line-clamp-2"
        >
          {title}
        </Title>
      </div>

      <div
        data-slot="league-card-panel"
        className="flex flex-1 flex-col gap-4 p-4 pt-3"
      >
        {children}
      </div>
    </div>
  );
}
