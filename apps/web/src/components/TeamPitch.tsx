import {
  type CoinDirection,
  type CoinMarketMap,
  canSwapSlots,
  type DraftCoin,
  formatPercentChange,
  type Roster,
  type RosterSlot,
  sameSlot,
  shortCoinsOf,
  type TeamParticipation,
} from "@leaguefun/core";
import { cx, ErrorState, glassSurface, Skeleton } from "@leaguefun/ui";
import type { DragEvent } from "react";
import { CoinAvatar } from "./CoinAvatar";
import { Crown } from "./Crown";

/**
 * The roster on a pitch, in two modes.
 *
 * View mode draws the formation: the captain alone up top under a crown, the
 * starters in one row below the halfway line, and a dimmed reserve row along
 * the bottom edge when the team has one. Edit mode draws the same formation
 * with every slot as a real button that a player can drag or tap.
 *
 * The three rows are ABSOLUTELY placed inside a ratio-locked box rather than
 * stacked in a flex column. A percentage top under a locked ratio means one
 * set of numbers holds at every width, so the formation scales with the field
 * instead of drifting off it.
 */

/**
 * The shape both this component and the Matches tab read a team query
 * through. Structural, not TanStack's `UseQueryResult`, so a test can pass a
 * plain object.
 */
export type TeamQueryLike = {
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  data: TeamParticipation | undefined;
  refetch: () => unknown;
};

/**
 * The `dataTransfer` type a dragged slot travels on.
 *
 * A custom type, not `text/plain`: Firefox starts a drag only when the
 * `dataTransfer` carries something, and a text or URL payload dropped outside a
 * slot is read as a link. That navigates the SPA off the league and takes the
 * unsaved draft with it. Any type starts the drag; only text and URL types
 * navigate.
 */
export const SLOT_DRAG_TYPE = "application/x-leaguefun-slot";

/**
 * Edit mode. The draft is what the pitch draws; the held slot and the drag
 * target are the two highlights. Both input paths report through the same
 * callbacks, so the state model does not know a tap from a drag.
 */
export interface PitchEdit {
  draft: Roster;
  held: RosterSlot | null;
  dragTarget: RosterSlot | null;
  /** A save is in flight, so the draft it captured must not move under it. */
  locked: boolean;
  /**
   * Native drag is on offer. False on a coarse pointer, where `draggable`
   * captures the pan gesture and a swipe meant to scroll the bench into view
   * becomes a drag. Select-then-select serves that pointer.
   */
  draggable: boolean;
  /** A tap, a click, or Enter on a slot. */
  onActivate: (slot: RosterSlot) => void;
  onDragStart: (slot: RosterSlot) => void;
  /**
   * Whether a drop on this slot is legal, read from the drag itself rather
   * than from `held`. `dragover` can fire before React commits what
   * `dragstart` set, and a `dragover` that does not preventDefault refuses the
   * drop for the rest of the gesture.
   */
  isDropTarget: (slot: RosterSlot) => boolean;
  onDragOver: (slot: RosterSlot) => void;
  onDragLeave: (slot: RosterSlot) => void;
  onDrop: (slot: RosterSlot) => void;
  onDragEnd: () => void;
}

export interface TeamPitchProps {
  query: TeamQueryLike;
  coinsById: ReadonlyMap<string, DraftCoin>;
  market: CoinMarketMap | undefined;
  edit?: PitchEdit;
}

export function TeamPitch({ query, coinsById, market, edit }: TeamPitchProps) {
  if (query.isPending) {
    return (
      <div className="flex flex-col gap-2" aria-busy="true">
        {[0, 1, 2, 3, 4].map((index) => (
          <Skeleton key={index} className="h-12" shape="md" />
        ))}
      </div>
    );
  }
  /*
   * A failed refetch keeps the roster the last read delivered. The error state
   * replaces the pitch only when there is nothing to draw, because the editor
   * keeps its draft either way — and a player must never confirm a lineup the
   * screen has stopped showing them.
   */
  if (!query.data) {
    return (
      <ErrorState
        message={`Couldn't load your team: ${query.error?.message ?? "unknown error"}`}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const roster: Roster = edit?.draft ?? query.data;
  const reserves = roster.reserves ?? [];
  // A direction belongs to the coin, not the slot, and it is fixed at draft
  // time — so it is read off the saved team by coin id, never off the draft
  // being arranged. A move permutes slots; the badge follows the coin, and
  // the request the move produces carries no direction at all.
  const shortCoins = new Set(shortCoinsOf(query.data));
  const direction = (coinId: string): CoinDirection =>
    shortCoins.has(coinId) ? "down" : "up";
  const slotProps = (coinId: string) => ({
    coinId,
    label: coinsById.get(coinId)?.label ?? coinId.toUpperCase(),
    name: coinsById.get(coinId)?.name,
    image: coinsById.get(coinId)?.image,
    change: market?.[coinId]?.change24h,
    direction: direction(coinId),
    edit,
  });

  return (
    <div
      data-slot="team-pitch"
      className={cx(
        "rounded-lg border border-line p-3 sm:p-6",
        glassSurface.modal,
      )}
    >
      {/*
       * Square on a phone, 912:490 from `sm` up: at the wide ratio a
       * phone-width pitch is barely 140px tall, which is not enough room for
       * three rows of avatars with labels under them.
       *
       * `overflow-hidden` is load-bearing: it clips a row that outgrows the
       * pitch at the touchline instead of pushing the PAGE into a horizontal
       * scroll (the browser suite's 320px check).
       */}
      <div className="relative mx-auto aspect-square w-full max-w-[900px] overflow-hidden rounded-md bg-pitch-surface sm:aspect-[912/490] sm:w-[86%]">
        <PitchLines />

        {/* Captain, nudged down from the dead centre of the top third so the
            captain+starters group reads as one balanced cluster instead of
            the captain floating near the top edge (owner, 2026-09-09). */}
        <div className="-translate-x-1/2 -translate-y-1/2 absolute top-[22%] left-1/2 z-10">
          <PitchSlot
            slot={{ kind: "captain" }}
            {...slotProps(roster.captain)}
          />
        </div>

        {/*
         * `inset-x-0` rather than a centered shrink-wrap: the row is bounded
         * by the pitch, so labels wider than the field get squeezed inside it
         * instead of hanging over both touchlines. Centred in the middle
         * third of the field.
         */}
        <ul
          className="-translate-y-1/2 absolute inset-x-0 top-1/2 z-10 flex justify-center gap-1 px-2 sm:gap-5"
          aria-label="Starters"
        >
          {/*
           * Keyed by SLOT, not by coin. A swap moves two coins between two
           * slots; a coin key would unmount both buttons and remount them
           * elsewhere, which drops the keyboard user's focus off the page.
           * `CoinAvatar` resets its own load state when `coinId` changes, so
           * one button can hold a new coin.
           */}
          {roster.players.map((id, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the index IS the identity here — it names the slot, and the coin in it is what changes.
            <li key={`player-${index}`}>
              <PitchSlot slot={{ kind: "player", index }} {...slotProps(id)} />
            </li>
          ))}
        </ul>

        {reserves.length > 0 ? (
          <>
            {/* Separates who is scoring from who is waiting, at the boundary
                between the middle and bottom thirds. */}
            <div
              aria-hidden="true"
              data-slot="bench-divider"
              className="absolute inset-x-0 top-2/3 z-10 h-px bg-linear-to-r from-transparent via-brand to-transparent"
            />
            {/* Dimmed, not hidden: a reserve is still on the team, just not
                scoring. Edit mode lifts the dimming, because the bench is
                where the move a player came for starts. Centred in the
                bottom third, under the divider. */}
            <ul
              className={cx(
                "-translate-y-1/2 absolute inset-x-0 top-5/6 z-10 flex justify-center gap-1 px-2 transition-opacity sm:gap-5",
                edit ? "opacity-100" : "opacity-70",
              )}
              aria-label="Reserves"
            >
              {/* Keyed by slot, for the reason the starters row gives. */}
              {reserves.map((id, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the index names the slot, as it does in the starters row above.
                <li key={`reserve-${index}`}>
                  <PitchSlot
                    slot={{ kind: "reserve", index }}
                    {...slotProps(id)}
                  />
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}

interface PitchSlotProps {
  slot: RosterSlot;
  coinId: string;
  label: string;
  name?: string;
  image?: string;
  change?: number;
  direction: CoinDirection;
  edit?: PitchEdit;
}

/**
 * One position on the pitch: presentational in view mode, a real button in
 * edit mode.
 *
 * A button rather than a `div` with handlers, so the keyboard and a screen
 * reader reach the same move a mouse does. `aria-label` names the slot as well
 * as the coin, because "BTC" alone does not say what a player is about to
 * move.
 */
function PitchSlot({ slot, edit, ...coin }: PitchSlotProps) {
  const figure = <PitchCoin {...coin} kind={slot.kind} />;
  if (!edit) return figure;

  const held = edit.held !== null && sameSlot(edit.held, slot);
  const under = edit.dragTarget !== null && sameSlot(edit.dragTarget, slot);
  const legal = edit.held !== null && canSwapSlots(edit.held, slot);

  const startDrag = (event: DragEvent<HTMLButtonElement>) => {
    event.dataTransfer.setData(SLOT_DRAG_TYPE, JSON.stringify(slot));
    event.dataTransfer.effectAllowed = "move";
    edit.onDragStart(slot);
  };
  const dragOver = (event: DragEvent<HTMLButtonElement>) => {
    // `edit.isDropTarget`, not the `legal` above: that one is the rendered
    // highlight and reads `held` from the last commit, which the first
    // dragover of a drag can beat.
    if (!edit.isDropTarget(slot)) return;
    // Only a prevented dragover accepts a drop, so an illegal slot refuses
    // one without any code of its own.
    event.preventDefault();
    // The editor refuses every drop on `document` while a slot is held. This
    // slot is the exception, so the event stops here rather than reaching that
    // handler, which would answer the move cursor with not-allowed.
    event.stopPropagation();
    edit.onDragOver(slot);
  };
  const drop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    edit.onDrop(slot);
  };
  const dragLeave = (event: DragEvent<HTMLButtonElement>) => {
    // The avatar and the ticker are hit targets of their own, so a pointer
    // moving inside the slot fires `dragleave` on the button. Clearing the
    // target there makes the highlight flicker on every child crossing.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
      return;
    }
    edit.onDragLeave(slot);
  };

  return (
    <button
      type="button"
      draggable={edit.draggable && !edit.locked}
      disabled={edit.locked}
      aria-pressed={held}
      aria-label={slotName(coin.label, slot)}
      onClick={() => edit.onActivate(slot)}
      onDragStart={startDrag}
      onDragOver={dragOver}
      onDragLeave={dragLeave}
      onDrop={drop}
      onDragEnd={edit.onDragEnd}
      className={cx(
        "cursor-grab rounded-md border-2 p-1 transition-transform",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        // Mutually exclusive: two border-color utilities on one element
        // resolve by stylesheet order, not class order.
        legal ? "border-accent border-dashed" : "border-transparent",
        held || under ? "scale-110 shadow-glow-accent" : null,
      )}
    >
      {figure}
    </button>
  );
}

/** The accessible name of a slot: the ticker, then what the slot is. */
function slotName(label: string, slot: RosterSlot): string {
  if (slot.kind === "captain") return `${label}, captain`;
  const role = slot.kind === "player" ? "starter" : "super sub";
  return `${label}, ${role} ${slot.index + 1}`;
}

/** The figure in a slot: crown (captain only), avatar, ticker, 24h move. */
function PitchCoin({
  coinId,
  label,
  name,
  image,
  change,
  direction,
  kind,
}: {
  coinId: string;
  label: string;
  name?: string;
  image?: string;
  change?: number;
  direction: CoinDirection;
  kind: RosterSlot["kind"];
}) {
  return (
    <div
      data-slot="pitch-coin"
      className="flex flex-col items-center gap-1.5 text-center"
    >
      <span className="relative inline-flex">
        {kind === "captain" ? <Crown /> : null}
        {/* One SIZE for every slot — captain, starter and reserve read as
            the same coin token on the pitch. The crown marks the captain,
            and the reserves row's own dimmed opacity marks the bench;
            neither differentiator is a size change (owner correction,
            2026-09-09: "there is no difference between the captain, team
            and reserves' icons, they are all exactly the same"). */}
        <CoinAvatar
          coinId={coinId}
          label={label}
          imageUrl={image}
          size="pitchCoin"
          direction={direction}
        />
      </span>
      {/*
       * Ticker and move on ONE line. On a pitch the vertical budget is the
       * scarce one: four labels two lines tall push the starters row into the
       * reserves at phone height. `whitespace-nowrap` keeps a label from
       * wrapping mid-percentage when the row is squeezed.
       */}
      <span className="flex items-baseline gap-1 whitespace-nowrap font-semibold text-[0.6rem] leading-none sm:text-xs">
        <span className="text-text">
          {label}
          {/* The full name as sr-only text rather than `title`: `title`
              never surfaces on touch and is unreliable for screen readers. */}
          {name ? <span className="sr-only"> ({name})</span> : null}
        </span>
        {/* Decoration: an absent price renders nothing rather than a
            misleading 0.0%. */}
        {change === undefined ? null : (
          <span
            className={cx(
              "tabular-nums",
              change >= 0 ? "text-accent" : "text-danger",
            )}
          >
            {formatPercentChange(change)}
          </span>
        )}
      </span>
      {/* The crown and the dimmed row say this visually; this is for anyone
          not reading pixels. */}
      {kind === "captain" ? (
        <span className="sr-only">2× Captain</span>
      ) : kind === "reserve" ? (
        <span className="sr-only">Reserve</span>
      ) : null}
    </div>
  );
}

/**
 * The pitch markings, stretched to the pitch box.
 *
 * An `<img>`, not inline markup: the path is 900 characters of geometry, and
 * `apps/web/public` is where this app keeps art it does not recolor.
 */
function PitchLines() {
  return (
    <>
      {/*
        Two drawings, one per pitch box. The phone's box is square and the
        landscape markings carry preserveAspectRatio="none", so they used to
        be stretched 1.86x into it — a centre circle rendered as a tall
        ellipse (owner's report). `pitch-portrait.svg` is the same path
        rotated a quarter turn and CROPPED to the square rather than
        squashed, so its circle is round; each file's own header carries the
        detail.

        Both are decorative and `aria-hidden`, so the one the width hides
        costs the accessibility tree nothing. Non-scaling strokes keep the
        line-art 1px in both.
      */}
      <img
        src="/pitch-portrait.svg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 size-full sm:hidden"
      />
      <img
        src="/pitch.svg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 hidden size-full sm:block"
      />
    </>
  );
}
