import {
  BADGE_LADDER,
  type BadgeRung,
  type BadgeTier,
  type BadgeTileStatus,
  badgeTileHeldWithoutStreak,
  badgeTileStatus,
  claimBadgeMutation,
  formatMultiplier,
  streakQuery,
  tierDisplayName,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  CheckIcon,
  cx,
  ErrorState,
  glassSurface,
  Progress,
  RankGem,
  Skeleton,
  Title,
  useToast,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useState } from "react";
import { apiClient } from "../lib/api";
import { BuyProModal } from "./BuyProModal";
import { StreaksBadgesInfoModal } from "./StreaksBadgesInfoModal";

/**
 * The profile's streak counter and badge ladder (Figma 1055:724).
 *
 * Every threshold, multiplier and tile state comes from `@leaguefun/core`'s
 * `BADGE_LADDER` and `badgeTileStatus`, so the tiles cannot state a rung the
 * backend does not grant. The ladder itself is DEFERRED (docs/DECISIONS.md,
 * 2026-09-01, deferred #3): this is layout, not a change to tiers, thresholds
 * or artwork.
 */

export interface StreaksAndBadgesProps {
  /** The page's /users/self claimed tier; decides the PRO button and nothing else. */
  claimedBadge: BadgeTier | null;
  isAuthenticated: boolean;
}

export function StreaksAndBadges({
  claimedBadge,
  isAuthenticated,
}: StreaksAndBadgesProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const streak = useQuery(streakQuery(apiClient, isAuthenticated));
  const claim = useMutation(claimBadgeMutation(apiClient, queryClient));

  // `fetchStatus !== "idle"` separates loading from a disabled query, which
  // would otherwise hold four skeletons forever.
  if (streak.isPending && streak.fetchStatus !== "idle") {
    return (
      <Section claimedBadge={claimedBadge} busy>
        <TileGrid>
          {BADGE_LADDER.map((rung) => (
            <Skeleton key={rung.tier} className="h-40" shape="lg" />
          ))}
        </TileGrid>
      </Section>
    );
  }

  // A disabled query stays `pending`, and `refetch()` ignores `enabled`, so a
  // Retry here would send a request that cannot succeed and the message would
  // never change. The read has settled on "nothing to show", the same call
  // `PastLeagueCard` makes for a card with no DID.
  if (streak.isPending) {
    return (
      <Section claimedBadge={claimedBadge}>
        <ErrorState message="Streak unavailable right now." />
      </Section>
    );
  }

  if (streak.isError || !streak.data) {
    return (
      <Section claimedBadge={claimedBadge}>
        <ErrorState
          message="Streak unavailable right now."
          onRetry={() => void streak.refetch()}
        />
      </Section>
    );
  }

  const status = streak.data;

  return (
    <Section claimedBadge={claimedBadge}>
      <div className="flex flex-col gap-3 lg:flex-row lg:gap-4">
        <StreakCounter value={status.current_streak} />
        <TileGrid>
          {BADGE_LADDER.map((rung) => (
            <BadgeTile
              key={rung.tier}
              rung={rung}
              currentStreak={status.current_streak}
              status={badgeTileStatus(rung.tier, status)}
              anyPending={claim.isPending}
              claiming={claim.isPending && claim.variables === rung.tier}
              error={
                claim.isError && claim.variables === rung.tier
                  ? claim.error.message
                  : null
              }
              onClaim={() =>
                claim.mutate(rung.tier, {
                  onSuccess: () =>
                    toast({
                      message: `${rung.tier.toUpperCase()} badge claimed.`,
                    }),
                })
              }
            />
          ))}
        </TileGrid>
      </div>
    </Section>
  );
}

/**
 * The heading, the panel and the two actions under it, around whichever body
 * the streak read produced.
 *
 * The actions are here rather than in the success branch because neither reads
 * `streak.data`: a failed or disabled read must not take the PRO purchase and
 * the explainer down with it.
 */
function Section({
  claimedBadge,
  busy,
  children,
}: {
  claimedBadge: BadgeTier | null;
  busy?: boolean;
  children: ReactNode;
}) {
  const [infoOpen, setInfoOpen] = useState(false);
  const [proOpen, setProOpen] = useState(false);

  return (
    <section className="flex flex-col gap-5">
      <Title as="h2" level="section">
        Streaks and badges
      </Title>

      <div
        aria-busy={busy}
        className={cx(
          "flex flex-col gap-4 rounded-lg border border-line-strong p-4 sm:gap-5 sm:p-5",
          glassSurface.shell,
        )}
      >
        {children}

        {/* A row at the panel's end from `sm`. Below it the purchase is on
            top. The 44px height is the touch minimum. */}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button variant="ghost" size="md" onClick={() => setInfoOpen(true)}>
            More info
          </Button>
          {claimedBadge === "pro" ? null : (
            <Button size="md" onClick={() => setProOpen(true)}>
              Become a PRO now
            </Button>
          )}
        </div>
      </div>

      {/* One instance each for the whole section, whichever body renders. */}
      <BuyProModal open={proOpen} onClose={() => setProOpen(false)} />
      <StreaksBadgesInfoModal
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
      />
    </section>
  );
}

/**
 * The streak figure. A row above the tiles below `lg`. From `lg` the four
 * tiles share one row, and the counter is a column beside them at their
 * height, so no empty space is left under the number.
 */
function StreakCounter({ value }: { value: number }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-line bg-bg-deep/30 px-4 py-3 lg:w-36 lg:shrink-0 lg:flex-col lg:items-start lg:justify-center lg:gap-1 lg:p-5">
      <span className="text-sm text-text-secondary">My streak</span>
      <span className="font-display text-3xl font-semibold leading-none tabular-nums text-text lg:text-5xl">
        {value}
      </span>
    </div>
  );
}

/**
 * Two columns from 360px, which is every phone in use (375 SE, 390 iPhone
 * 12-15, 393 Pixel): the 2x2 shows all four rungs at once.
 *
 * 320px keeps ONE column. Two columns fit, but the tier name ends up 1px from
 * the tile's edge, which is one longer tier name away from clipping.
 */
function TileGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid flex-1 grid-cols-1 gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4">
      {children}
    </div>
  );
}

interface BadgeTileProps {
  rung: BadgeRung;
  currentStreak: number;
  status: BadgeTileStatus;
  /** Any tier claiming — one claim at a time, so the others go inert. */
  anyPending: boolean;
  claiming: boolean;
  error: string | null;
  onClaim: () => void;
}

function BadgeTile({
  rung,
  currentStreak,
  status,
  anyPending,
  claiming,
  error,
  onClaim,
}: BadgeTileProps) {
  const name = tierDisplayName(rung.tier);
  const held =
    status === "claimed" &&
    badgeTileHeldWithoutStreak(rung.tier, currentStreak);

  return (
    <div
      className={cx(
        "flex min-w-0 flex-col gap-3 rounded-lg bg-bg-deep/30 p-4",
        status === "claimable"
          ? // The one tile with an action pops on arrival, so the eye finds it
            // without reading all four.
            "animate-(--lf-anim-pop) border border-brand bg-glass-card-selected shadow-glow-accent"
          : "border border-line",
      )}
    >
      <div>
        {/* One height for the gem row and the PRO pill, so the lines under
            them sit level across the four tiles. */}
        <div className="flex min-h-7 items-center gap-2">
          {/* Figma draws the PRO tag (1056:1019) where the other tiers draw a
              gem, so PRO takes the pill and no gem. */}
          {rung.tier === "pro" ? (
            <Badge tone="pro">{name}</Badge>
          ) : (
            <>
              <RankGem tier={rung.tier} size={20} className="shrink-0" />
              <span className="truncate text-base font-semibold text-text">
                {name}
              </span>
            </>
          )}
        </div>
        <p className="mt-1 text-sm text-text-secondary">
          {formatMultiplier(rung.multiplier)} XP multiplier
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <Progress
          value={held ? rung.streak : currentStreak}
          max={rung.streak}
          tone="brand"
          label={`${name} badge progress`}
        />
        {held ? (
          <p className="text-xs text-text-muted">Held</p>
        ) : (
          /* Clamped: a rung the player is past reads "2/2", not "20/2". */
          <p className="text-xs tabular-nums text-text-muted">
            {Math.min(currentStreak, rung.streak)}/{rung.streak} leagues streak
          </p>
        )}
      </div>

      <div className="mt-auto flex flex-col gap-2">
        <TileFooter
          name={name}
          status={status}
          anyPending={anyPending}
          claiming={claiming}
          onClaim={onClaim}
        />
        {error ? (
          <p role="alert" className="text-xs text-danger">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The tile's last row. `min-h-10` rather than `h-10` because the Claim button
 * is 44px, which is the touch minimum. A status that is not an action is
 * quiet text, so the Claim button is the one loud thing in the ladder.
 */
function TileFooter({
  name,
  status,
  anyPending,
  claiming,
  onClaim,
}: Pick<BadgeTileProps, "status" | "anyPending" | "claiming" | "onClaim"> & {
  name: string;
}) {
  if (status === "claimed") {
    return (
      <p className="flex min-h-10 items-center gap-1.5 text-sm font-semibold text-accent">
        <CheckIcon className="size-4 shrink-0" />
        Claimed
      </p>
    );
  }

  if (status === "claimable") {
    return (
      <div className="flex min-h-10 items-center">
        {/* Named per tier: two claimable tiles are two "Claim" buttons to a
            screen reader otherwise. */}
        <Button
          size="md"
          fullWidth
          aria-label={`Claim ${name}`}
          loading={claiming}
          disabled={anyPending}
          onClick={onClaim}
        >
          Claim
        </Button>
      </div>
    );
  }

  return (
    <p className="flex min-h-10 items-center text-sm text-text-muted">
      Still grinding
    </p>
  );
}
