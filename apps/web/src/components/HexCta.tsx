import { cx } from "@leaguefun/ui";
import type { MouseEventHandler, ReactNode } from "react";
import { Link, type To } from "react-router";

/**
 * The brand's hexagonal CTA: the primary action of a league surface and of
 * the marketing page. An acid-green fill with pointed ends.
 *
 * The `clip-path` sits on the FILL, never on the link: it would also clip the
 * focus ring and the element's own box-shadow, so the halo is a sibling behind
 * the fill rather than a shadow on it.
 *
 * It skips `buttonClasses`, which starts with `rounded-full`. The fill still
 * uses the primary variant's tokens, so the colors cannot drift even though
 * the silhouette does.
 */

const sizeClasses = {
  /** A header bar, beside the logo. The fill is 36px, and 40px from `sm`:
   * a 44px fill outweighs the wordmark. The link around it keeps the 44px
   * touch target (`shellClasses`). */
  xs: "h-9 px-4 text-xs sm:h-10 sm:px-6 sm:text-sm",
  /** A banner: 44px, the touch minimum. */
  sm: "min-h-11 px-5 text-sm sm:px-7",
  /** A card's action: 48px, clears the 44px touch minimum. */
  md: "min-h-12 px-6 text-sm sm:px-8",
  /** A page's one hero action. */
  lg: "min-h-[54px] min-w-56 px-7 text-base sm:min-w-72 sm:px-10 sm:text-lg",
} as const;

interface HexSurfaceOptions {
  size?: keyof typeof sizeClasses;
  /** The green halo behind the fill. For the one hero action on a page. */
  halo?: boolean;
  fullWidth?: boolean;
  /** Margins and placement only — the silhouette is not configurable. */
  className?: string;
  children: ReactNode;
}

function shellClasses({ fullWidth, className }: HexSurfaceOptions): string {
  return cx(
    // 44px for the link, whatever the fill's height.
    "group relative min-h-11 items-center rounded-sm",
    fullWidth ? "flex w-full" : "inline-flex",
    "transition-transform active:scale-[0.98]",
    "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent",
    className,
  );
}

function HexSurface({
  size = "lg",
  halo = true,
  fullWidth = false,
  children,
}: HexSurfaceOptions) {
  return (
    <>
      {/* The halo. Not a box-shadow on the fill: clip-path would cut it. */}
      <span
        aria-hidden="true"
        className={cx(
          "pointer-events-none absolute -inset-3 -z-10 rounded-full bg-accent/35 blur-xl",
          // A hero action's halo breathes. A card's appears under the pointer.
          halo
            ? "animate-(--lf-anim-breathe)"
            : "opacity-0 transition-opacity duration-300 group-hover:opacity-100",
        )}
      />
      <span
        className={cx(
          "relative inline-flex items-center justify-center overflow-hidden",
          fullWidth && "w-full",
          sizeClasses[size],
          "whitespace-nowrap bg-accent font-display font-bold uppercase tracking-wide text-text-inverse",
          "transition-colors group-hover:bg-accent-bright",
          "[clip-path:polygon(18px_0,calc(100%_-_18px)_0,100%_50%,calc(100%_-_18px)_100%,18px_100%,0_50%)]",
        )}
      >
        {/* A sheen crosses the fill once per hover. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 hidden w-1/4 bg-text/45 blur-md group-hover:block group-hover:animate-(--lf-anim-sheen)"
        />
        <span className="relative">{children}</span>
      </span>
    </>
  );
}

export interface HexCtaProps extends HexSurfaceOptions {
  to: To;
  /** Router state, such as the draft overlay's background location. */
  state?: unknown;
  /** Can cancel the navigation, as `useLandingCta` does to sign in first. */
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  "data-signin-intent"?: true;
}

export function HexCta({
  to,
  state,
  onClick,
  "data-signin-intent": signInIntent,
  ...rest
}: HexCtaProps) {
  return (
    <Link
      to={to}
      state={state}
      onClick={onClick}
      data-signin-intent={signInIntent}
      className={shellClasses(rest)}
    >
      <HexSurface {...rest} />
    </Link>
  );
}

/** The same silhouette for an action that is not a navigation. */
export function HexButton({
  onClick,
  ...rest
}: HexSurfaceOptions & { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={shellClasses(rest)}>
      <HexSurface {...rest} />
    </button>
  );
}
