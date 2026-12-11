import type { CoinDirection } from "@leaguefun/core";
import { cx } from "@leaguefun/ui";
import { useState } from "react";
import { resolveCoinLogoUrl } from "../lib/cryptoIcon";

/**
 * A coin, as a circle. Three stages, each falling through on a failed image
 * load:
 *
 *  1. the curated local set (`public/crypto-icons/`, `public/new_crypto/`) via
 *     `resolveCoinLogoUrl` — same-origin and service-worker cached, so an
 *     installed PWA draws it offline;
 *  2. `imageUrl`, CoinGecko's own logo off `SupportedCoin.image`, which covers
 *     the long tail a curated set cannot know about — third-party and uncached,
 *     hence second;
 *  3. the tinted ticker circle, always available, no network.
 *
 * `@web3icons/react` would cover stage 2 from a package instead, at ~1.5MB of
 * SVG metadata for at most 200 coins per screen. Stage 2 costs zero bundle
 * bytes and reads data the app already fetches.
 *
 * The tone is derived from the coin id, so a coin keeps the same color across
 * the picker, the slots and reloads.
 *
 * `direction` adds the Up/Down corner badge (`DirectionBadge` below). It is the
 * one direction indicator in the app, so the surfaces that draw a team cannot
 * disagree about what a coin bets on.
 */

const TONES = [
  "bg-brand-deep text-accent-bright",
  "bg-accent-soft text-accent",
  "bg-brand-soft text-text",
  "bg-surface-raised text-accent",
  "bg-surface-bright text-text-secondary",
  "bg-brand/30 text-accent-bright",
] as const;

/**
 * Sizes are semantic and carry their own breakpoints, so no caller branches on
 * viewport width in JS and grows a second markup tree.
 *
 * A caller names one of these; it does not pass a `size-*` class of its own.
 * `cx` joins classes and does not merge them, so two `size-*` utilities on
 * one element resolve by stylesheet order, and the caller's loses whenever
 * the table's value sorts later. `CoinAvatar.test.tsx` scans the call sites.
 */
const SIZES = {
  captain: "size-14 text-sm sm:size-[72px] sm:text-base",
  slot: "size-11 text-[0.6rem] sm:size-12 sm:text-xs",
  /**
   * The team pitch's captain/starter/reserve tokens — a size of its own
   * because all three read as the SAME coin token there (owner correction,
   * 2026-09-09: no size difference between captain, starters and reserves;
   * only the crown and the dimmed opacity differ), and the pitch wants that
   * token 20% bigger than `slot` elsewhere (draft screen, standings) without
   * dragging those other screens along. 53/58 is `slot`'s 44/48 × 1.2.
   */
  pitchCoin: "size-[53px] text-[0.72rem] sm:size-[58px] sm:text-[0.9rem]",
  row: "size-[30px] text-[0.55rem] sm:size-12 sm:text-xs",
  /**
   * Five coins under a player's name in a standings row. At 390px that row
   * has 121px for the lineup beside a payout, so five 20px coins at a 2px
   * gap (108px) is the largest that fits. 24px from `sm` up is v1's
   * leaderboard coin.
   */
  lineup: "size-5 text-[0.45rem] sm:size-6 sm:text-[0.5rem]",
  /** A side's five coins in a match card, sized to its `h-7 sm:h-9` cell. */
  matchCoin: "size-[26px] text-[0.5rem] sm:size-8 sm:text-[0.6rem]",
} as const;

type CoinAvatarSize = keyof typeof SIZES;

/** Stable, order-independent hash — same input, same tone, forever. */
function toneFor(id: string): string {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) {
    hash = (hash * 31 + id.charCodeAt(index)) % 100_000;
  }
  return TONES[hash % TONES.length] as string;
}

export interface CoinAvatarProps {
  /** CoinGecko id — drives the tone. */
  coinId: string;
  /** Uppercase ticker to print inside the circle. */
  label: string;
  /**
   * CoinGecko's logo URL (`SupportedCoin.image` / `DraftCoin.image`), used only
   * when the curated local set has no answer. Pass it at every call site, or a
   * coin outside the curated set silently loses stage 2.
   */
  imageUrl?: string | null;
  size?: CoinAvatarSize;
  className?: string;
  /** Which way this coin bets. Omit it where a coin is shown outside a team. */
  direction?: CoinDirection;
}

export function CoinAvatar({
  coinId,
  label,
  imageUrl,
  size = "row",
  className,
  direction,
}: CoinAvatarProps) {
  const curated = resolveCoinLogoUrl({ coinId, symbol: label });
  const remote = imageUrl && imageUrl.length > 0 ? imageUrl : null;
  // A set, not a single "last failed" url: the two stages fail independently,
  // and one slot would let a stage-1 failure be forgotten when stage 2 failed
  // too, looping back to the local guess instead of settling on the circle.
  //
  // Keyed on the coin identity and reset during render when it changes: a
  // `DraftTeamPanel` slot keeps one avatar instance while its coin changes
  // underneath it, and the previous coin's failure must not send the new one
  // straight to the circle. Setting state during render is React's own pattern
  // for state derived from props, and unlike a `key` a new call site cannot
  // forget it.
  const identity = `${coinId}\u0000${remote ?? ""}`;
  const [tracked, setTracked] = useState<{
    identity: string;
    failed: ReadonlySet<string>;
  }>(() => ({ identity, failed: new Set<string>() }));
  if (tracked.identity !== identity) {
    setTracked({ identity, failed: new Set<string>() });
  }
  const failed =
    tracked.identity === identity ? tracked.failed : new Set<string>();
  const markFailed = (url: string) =>
    setTracked((prev) => ({
      identity,
      failed: new Set(prev.identity === identity ? prev.failed : []).add(url),
    }));
  const src = [curated, remote].find((url) => url && !failed.has(url));

  const avatar = src ? (
    <span
      aria-hidden="true"
      data-slot="coin-avatar"
      className={cx(
        "inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-line bg-surface-raised",
        SIZES[size],
        className,
      )}
    >
      {/* Lazy: the draft list draws every coin in the pool. */}
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        className="size-full object-cover"
        onError={() => markFailed(src)}
      />
    </span>
  ) : (
    <span
      aria-hidden="true"
      data-slot="coin-avatar"
      className={cx(
        "inline-flex shrink-0 items-center justify-center rounded-full border border-line font-display font-bold uppercase leading-none tracking-tight",
        SIZES[size],
        toneFor(coinId),
        className,
      )}
    >
      {/* Four characters is the most that stays legible in the 24px slot. */}
      {label.slice(0, 4)}
    </span>
  );

  if (!direction) return avatar;
  return <DirectionBadge direction={direction}>{avatar}</DirectionBadge>;
}

/**
 * The direction badge: a small arrow in the avatar's bottom-right corner,
 * green ↗ for Up and red ↘ for Down.
 *
 * A badge, not a ring: the captain owns the ring, and two rings on one circle
 * fight for one edge. It sits inside the avatar's box because the league pitch
 * clips at the touchline with `overflow-hidden`. Its size is a percentage of
 * the avatar so every entry in `SIZES` keeps it in step; `min-w-2.5` is the
 * floor, where it reads as a colored dot. The `sr-only` word sits
 * outside the `aria-hidden` avatar so the direction is never color alone.
 */
function DirectionBadge({
  direction,
  children,
}: {
  direction: CoinDirection;
  children: React.ReactNode;
}) {
  const down = direction === "down";
  return (
    <span
      data-slot="coin-direction"
      data-direction={direction}
      className="relative inline-flex shrink-0"
    >
      {children}
      <span
        aria-hidden="true"
        className={cx(
          "pointer-events-none absolute right-0 bottom-0 inline-flex aspect-square w-[38%] min-w-2.5 items-center justify-center rounded-full border border-bg",
          down ? "bg-danger text-text" : "bg-accent text-text-inverse",
        )}
      >
        <DirectionArrow down={down} />
      </span>
      <span className="sr-only">{down ? "Down" : "Up"}</span>
    </span>
  );
}

function DirectionArrow({ down }: { down: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-[62%]"
    >
      {down ? (
        <path d="M6 6l12 12M18 8v10H8" />
      ) : (
        <path d="M6 18 18 6M8 6h10v10" />
      )}
    </svg>
  );
}
