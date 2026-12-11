import {
  type CoinMarketMap,
  canSwapSlots,
  changedActiveSlots,
  type DraftCoin,
  type EditAvailability,
  editRequest,
  type Roster,
  type RosterSlot,
  type SwapAvailability,
  type SwapUnavailableReason,
  sameSlot,
  swapSlots,
  swapTeamMutation,
} from "@leaguefun/core";
import { Button, Title, useToast } from "@leaguefun/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { apiClient } from "../lib/api";
import { type PitchEdit, TeamPitch, type TeamQueryLike } from "./TeamPitch";

/**
 * The Team tab: the heading with **Edit team** opposite it, one line of
 * explanation, then the pitch.
 *
 * The edit happens ON the pitch, like v1's Edit team. A move is a swap of two
 * slot values, so the coin set and the reserve count survive by construction —
 * core's `swapSlots` owns that rule and this component renders it.
 *
 * Two input paths reach one state model. Native drag and drop serves a fine
 * pointer. Select-then-select serves touch and the keyboard, because HTML5 drag
 * events never fire on Android and the browser gate runs a touch viewport.
 *
 * Edit team stays rendered when the league ends, disabled. A control that
 * vanishes leaves no way to tell a missing feature from a closed window. The
 * bench notice below still explains a shut bench; edit mode opens without one,
 * because a captain switch needs no reserves.
 */
export interface TeamEditorProps {
  leagueId: string;
  query: TeamQueryLike;
  coinsById: ReadonlyMap<string, DraftCoin>;
  market: CoinMarketMap | undefined;
  swap: SwapAvailability;
  edit: EditAvailability;
  /**
   * The Team tab is the one in front. The panel stays mounted behind another
   * tab to keep an unsaved draft, so this is what tells a held slot and the
   * document listeners that the pitch is out of reach.
   */
  active: boolean;
}

export function TeamEditor({
  leagueId,
  query,
  coinsById,
  market,
  swap,
  edit,
  active,
}: TeamEditorProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const mutation = useMutation(
    swapTeamMutation(apiClient, leagueId, queryClient),
  );
  /** Names the scoring notice, so Confirm can point at it. */
  const noticeId = useId();

  const team = query.data;
  /** The draft is also the mode: null is view mode. */
  const [draft, setDraft] = useState<Roster | null>(null);

  const move = (from: RosterSlot, to: RosterSlot) => {
    // The request left with the draft it captured, so a later move would edit
    // a pitch the save cannot carry and success would discard it.
    if (!draft || mutation.isPending) return;
    // The alert describes the lineup that failed. A new one makes it wrong.
    if (mutation.isError) mutation.reset();
    const next = swapSlots(draft, from, to);
    if (next) setDraft(next);
  };

  const slots = useSlotInput(move, mutation.isPending, active);

  /**
   * A coarse pointer gets no `draggable`: it captures the pan gesture, so a
   * swipe that starts on a slot would drag the coin instead of scrolling the
   * page. The media query, never a user agent string — invariant 6.
   */
  const finePointer = useMediaQuery("(pointer: fine)");

  /**
   * A save invalidates the whole league subtree, and another tab can edit the
   * same team, so a new roster can land under an open draft. The draft names
   * slots on the roster it was seeded from, so it goes when that roster does.
   * State-adjust-during-render, not an effect: there is no DOM work here,
   * and the drop must land before `pitchEdit` and `request` read the draft.
   */
  const rosterKey = team
    ? [team.captain, ...team.players, ...(team.reserves ?? [])].join("|")
    : "";
  const [seenRoster, setSeenRoster] = useState(rosterKey);
  const rosterChanged = seenRoster !== rosterKey;
  if (rosterChanged) {
    setSeenRoster(rosterKey);
    setDraft(null);
    slots.clear();
  }

  const request = team && draft ? editRequest(team, draft) : null;
  const restarts = team && draft ? changedActiveSlots(team, draft).length : 0;

  const clearDraft = () => {
    setDraft(null);
    slots.clear();
  };

  const startEdit = () => {
    if (!team) return;
    mutation.reset();
    setDraft({
      captain: team.captain,
      players: team.players,
      reserves: team.reserves,
    });
    slots.clear();
  };

  const cancelEdit = () => {
    mutation.reset();
    clearDraft();
  };

  const confirm = () => {
    if (!request) return;
    mutation.mutate(request, {
      onSuccess: () => {
        toast({ message: "Team updated." });
        clearDraft();
      },
    });
  };

  const pitchEdit: PitchEdit | undefined = draft
    ? slots.pitchEdit(draft, finePointer)
    : undefined;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Title as="h2" level="section">
          Your team
        </Title>
        <div className="flex flex-wrap items-center gap-2">
          {draft ? (
            /* `md`, not `sm`: on a phone the header wraps and this pair is a
               line of its own, so each control is the whole target and owes
               the 44px minimum. See packages/ui/CLAUDE.md. */
            <>
              <Button
                variant="ghost"
                size="md"
                onClick={cancelEdit}
                disabled={mutation.isPending}
              >
                Cancel
              </Button>
              <Button
                size="md"
                onClick={confirm}
                /* `canEdit` can go false under an open draft: `useNow` ticks
                   past `end_time` and the API would answer 400. */
                disabled={!request || !edit.canEdit}
                loading={mutation.isPending}
                aria-describedby={restarts > 0 ? noticeId : undefined}
              >
                Confirm choice
              </Button>
            </>
          ) : (
            /* `ghost` is Figma's "Secondary" pill, and `Button` already lays
               out the gap between its children. */
            <Button
              variant="ghost"
              size="sm"
              onClick={startEdit}
              disabled={!edit.canEdit}
              data-slot="edit-team"
            >
              <PersonGlyph />
              Edit team
            </Button>
          )}
        </div>
      </div>

      {draft ? (
        <EditHint hasBench={(draft.reserves ?? []).length > 0} />
      ) : (
        /* "When it's open" rather than "any time": the bench is not always
           open — see `SwapNotice`. The captain switch needs no bench. */
        <p className="text-sm text-text-secondary">
          Manage your team. Name a new captain or, when your bench is open, swap
          a reserve in at any time, on the pitch.
        </p>
      )}

      <TeamPitch
        query={query}
        coinsById={coinsById}
        market={market}
        edit={pitchEdit}
      />

      {restarts > 0 ? <ScoringNotice id={noticeId} slots={restarts} /> : null}
      {mutation.isError ? (
        <SwapErrorPanel message={mutation.error.message} />
      ) : null}
      <SwapNotice reason={swap.reason} />
    </div>
  );
}

/**
 * A click landing this soon after a drop is that drop's own click, not a tap.
 * 300ms covers the gap browsers leave between the two events.
 */
const CLICK_AFTER_DROP_MS = 300;

/**
 * The hold and the drag highlight: the state both input paths write, plus the
 * rules that keep a pointer from moving a coin twice.
 *
 * The move itself belongs to the draft, so the caller passes it in, and
 * `locked` with it — only the editor knows a save is in flight.
 */
function useSlotInput(
  move: (from: RosterSlot, to: RosterSlot) => void,
  locked: boolean,
  active: boolean,
) {
  const [held, setHeld] = useState<RosterSlot | null>(null);
  const [dragTarget, setDragTarget] = useState<RosterSlot | null>(null);
  /**
   * The slot a NATIVE drag is carrying. `held` is the same value for
   * rendering, but the browser can fire `dragover` and even `drop` before
   * React commits it, and a `dragover` that does not preventDefault refuses
   * the drop for the whole gesture. So the two decisions taken inside drag
   * events — may this slot accept a drop, and what was dropped — read this.
   */
  const dragging = useRef<RosterSlot | null>(null);
  /** When the last drop completed, as `Date.now()`. */
  const droppedAt = useRef(0);

  const clear = () => {
    setHeld(null);
    setDragTarget(null);
  };

  /*
   * A hold belongs to the pitch the player is looking at. Another tab in front
   * leaves this panel mounted, so release the hold rather than let it outlive
   * its screen. State-adjust during render, as the roster guard does.
   */
  if (held && !active) setHeld(null);

  /*
   * The listeners a hold arms on the document, and only while the Team tab is
   * in front. DOM lifecycle, not data — invariant 4 is about server state.
   *
   * Escape releases the hold from anywhere, not only from the slot that owns
   * it: the next controls a player tabs to are Cancel and Confirm, and a hold
   * they cannot drop is a stuck screen. It suppresses no default, because a
   * sheet open above the pitch owns Escape through `useDialogSurface`.
   *
   * A drop that misses the pitch is swallowed here. The browser's own default
   * for a dropped payload is to open it, which would leave the league and
   * destroy the draft.
   */
  useEffect(() => {
    if (!held || !active) return;
    const release = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHeld(null);
    };
    const refuse = (event: DragEvent) => {
      event.preventDefault();
      if (event.type === "dragover" && event.dataTransfer) {
        event.dataTransfer.dropEffect = "none";
      }
    };
    document.addEventListener("keydown", release);
    document.addEventListener("dragover", refuse);
    document.addEventListener("drop", refuse);
    return () => {
      document.removeEventListener("keydown", release);
      document.removeEventListener("dragover", refuse);
      document.removeEventListener("drop", refuse);
    };
  }, [held, active]);

  const activate = (slot: RosterSlot) => {
    // Some browsers fire a click on the drop target after a completed drop.
    // Taking the hold there makes the player's next tap a second swap.
    if (Date.now() - droppedAt.current < CLICK_AFTER_DROP_MS) return;
    if (!held) return setHeld(slot);
    if (sameSlot(held, slot)) return setHeld(null);
    // An illegal target takes the hold instead of refusing it, so a player who
    // picked the wrong coin is never stuck.
    if (!canSwapSlots(held, slot)) return setHeld(slot);
    move(held, slot);
    setHeld(null);
  };

  /*
   * `dragover` fires many times a second over one slot. A fresh object each
   * time re-renders the editor and every slot for the length of the drag, so
   * the current one is returned when it already names this slot and React
   * bails out of the update.
   */
  const over = (slot: RosterSlot) =>
    setDragTarget((current) =>
      current && sameSlot(current, slot) ? current : slot,
    );

  const leave = (slot: RosterSlot) =>
    setDragTarget((current) =>
      current && sameSlot(current, slot) ? null : current,
    );

  const drop = (slot: RosterSlot) => {
    droppedAt.current = Date.now();
    const from = dragging.current ?? held;
    if (from && canSwapSlots(from, slot)) move(from, slot);
    dragging.current = null;
    clear();
  };

  const start = (slot: RosterSlot) => {
    dragging.current = slot;
    setHeld(slot);
    setDragTarget(null);
  };

  return {
    clear,
    pitchEdit: (draft: Roster, draggable: boolean): PitchEdit => ({
      draft,
      held,
      dragTarget,
      locked,
      draggable,
      onActivate: activate,
      onDragStart: start,
      isDropTarget: (slot: RosterSlot) =>
        dragging.current !== null && canSwapSlots(dragging.current, slot),
      onDragOver: over,
      onDragLeave: leave,
      onDrop: drop,
      /*
       * The hold survives an abandoned drag. A click that travels a few pixels
       * becomes a drag the browser then swallows the click for, so clearing
       * here would make the player's tap do nothing at all. A tap on the coin,
       * a legal target, or Escape is what releases it.
       */
      onDragEnd: () => {
        dragging.current = null;
        setDragTarget(null);
      },
    }),
  };
}

/** How to move a coin, in the two ways the pitch accepts. */
function EditHint({ hasBench }: { hasBench: boolean }) {
  return (
    <p className="text-sm text-text-secondary">
      Drag a coin onto the slot you want it in, or tap a coin and then its new
      slot. Drop a coin on the captain slot to make it captain.
      {hasBench
        ? " Drag a super sub onto the starter it should replace."
        : null}
    </p>
  );
}

/**
 * What confirming costs.
 *
 * The backend writes one swap event per ACTIVE slot whose occupant changed,
 * and each event re-baselines that slot, so the count is the only honest
 * measure of the change. v1 said nothing at all.
 *
 * A live region AND Confirm's description: the count changes with every move,
 * and a screen reader must not reach the button without hearing the price.
 */
function ScoringNotice({ id, slots }: { id: string; slots: number }) {
  return (
    <div id={id} role="status" className="rounded-md bg-warn/10 p-3">
      <p className="text-xs text-text-secondary">
        <span className="font-semibold text-warn">Heads up: </span>
        {slots === 1
          ? "1 slot restarts scoring when you confirm."
          : `${slots} slots restart scoring when you confirm.`}{" "}
        A swapped-in coin scores from that moment. A new captain scores double
        from that moment, and the old one stops.
      </p>
    </div>
  );
}

/**
 * Why "Edit team" is disabled. The verdict is core's; these are the words.
 * `not_participating` cannot be true here — this panel renders only for a
 * participant — so it gets no copy.
 */
function SwapNotice({ reason }: { reason: SwapUnavailableReason | null }) {
  if (reason === null || reason === "not_participating") return null;
  return (
    <p data-slot="swap-notice" className="text-xs text-text-muted">
      {reason === "league_ended"
        ? "This league is over — lineups are final."
        : "No bench on this team, so there's nobody to swap in. Reserves are set when you draft."}
    </p>
  );
}

/**
 * A failed team update.
 *
 * `HandleSwapTeam` answers 503 when it has no price snapshot at or before the
 * change moment, and it refuses before mutating anything, so that one is a wait
 * rather than a fault and earns its own sentence.
 *
 * Everything else keeps the API's own sentence: the remaining refusals are
 * roster-shape violations core's `swapSlots` makes unreachable from this UI.
 */
function SwapErrorPanel({ message }: { message: string }) {
  const noSnapshot = /price snapshot/i.test(message);
  return (
    <div role="alert" className="rounded-md bg-danger-soft p-3">
      <p className="text-sm font-semibold text-text">
        {noSnapshot ? "Prices are catching up" : "The update didn't go through"}
      </p>
      <p className="mt-1 text-xs text-text-secondary">
        {noSnapshot
          ? "We need a price for both coins at the moment of the change, and one hasn't landed yet. Nothing changed — try again in a minute."
          : message}
      </p>
    </div>
  );
}

/**
 * The person mark on "Edit team", drawn as a path so this file needs no icon
 * dependency. Decorative: the button's own label names it.
 */
function PersonGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4 shrink-0"
    >
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}
