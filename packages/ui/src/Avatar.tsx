import { useState } from "react";
import { cx } from "./cx";

/**
 * Avatar — a player's picture.
 *
 * League.fun profile pictures are an index into a fixed set (`pfp_index`), not
 * an uploaded URL, so the generated mark — an initial over a hue derived from
 * that index — is always available with no network request and stays the
 * unconditional fallback. The hue keeps avatars distinguishable in a
 * leaderboard with no image at all.
 *
 * A caller that can resolve `pfp_index` to a real image passes it as
 * `imageUrl`; this renders that and falls back to the generated mark on a
 * failed load. This package stays asset-agnostic and never hardcodes a mascot
 * path (see `CoinAvatar` / `cryptoIcon.ts` in apps/web).
 */

const sizeClasses = {
  sm: "size-8 text-xs",
  md: "size-10 text-sm",
  lg: "size-14 text-lg",
  // The profile's 100px portrait (Figma 1055:658), 80px on a phone.
  xl: "size-20 text-3xl sm:size-[100px] sm:text-4xl",
} as const;

/**
 * Six tints across the brand palette. Tokens only: a computed `hsl()` would
 * put a raw color in the component, which invariant 3 forbids.
 */
const tintClasses = [
  "bg-brand text-text",
  "bg-accent text-text-inverse",
  "bg-rank-rookie text-text-inverse",
  "bg-rank-master text-text-inverse",
  "bg-brand-deep text-text",
  "bg-surface-raised text-accent",
] as const;

export interface AvatarProps {
  /** The API's `pfp_index`. Any integer; wrapped into the palette. */
  pfpIndex?: number;
  /** Used for the initial and the accessible name. */
  username?: string;
  /**
   * A resolved image for `pfpIndex`, or `null`/`undefined` when there is none
   * to try. Resolving `pfpIndex` to a URL is the caller's job.
   */
  imageUrl?: string | null;
  size?: keyof typeof sizeClasses;
  className?: string;
}

export function Avatar({
  pfpIndex = 0,
  username,
  imageUrl,
  size = "md",
  className,
}: AvatarProps) {
  // Keyed by URL, so a recycled list row reused for a different player does
  // not keep showing the previous one's broken state.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(imageUrl) && imageUrl !== failedUrl;

  const tint =
    tintClasses[
      ((Math.trunc(pfpIndex) % tintClasses.length) + tintClasses.length) %
        tintClasses.length
    ] ?? tintClasses[0];
  const initial = (username?.trim()[0] ?? "?").toUpperCase();

  const classes = cx(
    "inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full font-display font-bold",
    sizeClasses[size],
    showImage ? undefined : tint,
    className,
  );

  // Two concrete branches rather than conditional ARIA attributes: a lone
  // `aria-label` on a role-less span is invalid, and static markup is what the
  // a11y linter and a screen reader can reason about.
  if (!username) {
    // Decorative — the caller is already showing the name next to it.
    return (
      <span aria-hidden="true" className={classes}>
        {showImage ? (
          <img
            src={imageUrl as string}
            alt=""
            className="size-full object-cover"
            onError={() => setFailedUrl(imageUrl as string)}
          />
        ) : null}
      </span>
    );
  }

  if (showImage) {
    return (
      <span className={classes}>
        <img
          src={imageUrl as string}
          alt={`${username}'s avatar`}
          className="size-full object-cover"
          onError={() => setFailedUrl(imageUrl as string)}
        />
      </span>
    );
  }

  return (
    <span role="img" aria-label={`${username}'s avatar`} className={classes}>
      {initial}
    </span>
  );
}
