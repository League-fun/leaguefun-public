import type { DraftCoin, TeamParticipation } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { stubMatchMedia } from "../test/matchMedia";
import { TeamEditor } from "./TeamEditor";
import { SLOT_DRAG_TYPE, type TeamPitchProps } from "./TeamPitch";

/**
 * Edit team on the pitch.
 *
 * The roster arithmetic is core's (`swapSlots`, `editRequest`,
 * `changedActiveSlots`, covered in swap.test.ts). What is only checkable here:
 * both input paths reach the same payload, an illegal pair changes nothing,
 * the scoring notice counts the slots the backend will re-baseline, and the
 * ONE backend refusal that is a wait rather than a fault gets copy that says
 * so. `HandleSwapTeam` answers 503 "no price snapshot available for X" when
 * the coin poller hasn't produced a swap-moment price yet, and it refuses
 * BEFORE mutating anything.
 *
 * jsdom has no layout and no DataTransfer, so the drag path is driven with a
 * stub. The browser suite is where geometry is measured.
 */

const swapMock = vi.hoisted(() => ({
  result: { ok: true, data: null } as
    | { ok: true; data: null }
    | { ok: false; error: string; status: number },
  bodies: [] as unknown[],
  /** Never answer, so the save stays in flight for as long as a test needs. */
  hang: false,
}));

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

vi.mock("../lib/api", () => ({
  apiClient: {
    swapTeam: (_id: string, body: unknown) => {
      swapMock.bodies.push(body);
      if (swapMock.hang) return new Promise(() => {});
      return Promise.resolve(swapMock.result);
    },
  },
}));

/**
 * How many times the pitch has drawn, which is how many times the editor has
 * rendered. `dragover` fires many times a second, so the count over one hover
 * is the only way to see the state bail-out that keeps a drag cheap. The real
 * component draws underneath, so every other test is unaffected.
 */
const pitchRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("./TeamPitch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./TeamPitch")>();
  return {
    ...actual,
    TeamPitch: (props: TeamPitchProps) => {
      pitchRenders.count += 1;
      return <actual.TeamPitch {...props} />;
    },
  };
});

function team(overrides: Partial<TeamParticipation> = {}): TeamParticipation {
  return {
    captain: "bitcoin",
    players: ["ethereum", "solana", "dogecoin", "cardano"],
    reserves: ["ripple", "tron", "polkadot"],
    ...overrides,
  } as TeamParticipation;
}

const COINS: ReadonlyMap<string, DraftCoin> = new Map(
  [
    ["bitcoin", "BTC"],
    ["ethereum", "ETH"],
    ["solana", "SOL"],
    ["dogecoin", "DOGE"],
    ["cardano", "ADA"],
    ["ripple", "XRP"],
    ["tron", "TRX"],
    ["polkadot", "DOT"],
  ].map(([id, label]) => [
    id as string,
    { id: id as string, label: label as string, name: label as string },
  ]),
);

const query = (data: TeamParticipation | undefined, errored = false) => ({
  isPending: false,
  isError: errored,
  error: errored ? new Error("network down") : null,
  data,
  refetch: vi.fn(),
});

/**
 * `ended` is the league that was already over on the first paint. `errored` is
 * a refetch that failed under a roster the query still holds, `canEdit` is the
 * window closing under an open draft, and `active` is another tab coming in
 * front — all three arrive on a rerender, so they belong to `ui` rather than to
 * the first render. `finePointer` is the media query, which is stubbed once
 * before the first render.
 */
type EditorOptions = {
  ended?: boolean;
  errored?: boolean;
  canEdit?: boolean;
  active?: boolean;
  finePointer?: boolean;
};

function renderEditor(
  custom = team(),
  options: EditorOptions = {},
): {
  ui: (t: TeamParticipation, extra?: EditorOptions) => ReactElement;
  rerender: (ui: ReactElement) => void;
} {
  // A mouse by default: the drag tests below need `(pointer: fine)` to match,
  // and jsdom's own `matchMedia` answers false to everything.
  stubMatchMedia(options.finePointer ?? true);
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const ui = (t: TeamParticipation, extra: EditorOptions = {}) => {
    const merged = { ...options, ...extra };
    const canEdit = merged.canEdit ?? !merged.ended;
    return (
      <QueryClientProvider client={client}>
        <ToastProvider>
          <TeamEditor
            leagueId="l1"
            query={query(t, merged.errored)}
            coinsById={COINS}
            market={undefined}
            swap={
              merged.ended
                ? { canSwap: false, reason: "league_ended" }
                : { canSwap: true, reason: null }
            }
            edit={
              canEdit
                ? { canEdit: true, reason: null }
                : { canEdit: false, reason: "league_ended" }
            }
            active={merged.active ?? true}
          />
        </ToastProvider>
      </QueryClientProvider>
    );
  };
  const view = render(ui(custom));
  return { ui, rerender: view.rerender };
}

/** The one control that leaves view mode. */
const editButton = () => screen.getByRole("button", { name: "Edit team" });
const confirmButton = () =>
  screen.getByRole("button", { name: "Confirm choice" });
const slot = (name: string) => screen.getByRole("button", { name });

function enterEditMode(custom = team(), options: EditorOptions = {}) {
  const view = renderEditor(custom, options);
  fireEvent.click(editButton());
  return view;
}

/**
 * jsdom implements no DataTransfer, so a drag needs one supplied. `dropEffect`
 * is the answer a handler writes back, and reading it is how a test tells a
 * refused drop from an accepted one.
 */
const dataTransfer = (): {
  setData: ReturnType<typeof vi.fn>;
  dropEffect?: string;
} => ({ setData: vi.fn() });

/**
 * A `dragleave` that names where the pointer went. jsdom builds the event from
 * `Event`, which drops `relatedTarget`, so it is attached by hand — and
 * `relatedTarget` is the whole subject of the test below.
 */
function dragLeave(target: Element, relatedTarget: Node | null) {
  const event = createEvent.dragLeave(target, { dataTransfer: dataTransfer() });
  Object.defineProperty(event, "relatedTarget", { value: relatedTarget });
  fireEvent(target, event);
}

afterEach(() => {
  swapMock.result = { ok: true, data: null };
  swapMock.bodies = [];
  swapMock.hang = false;
  pitchRenders.count = 0;
  authSession.reset();
  cleanup();
  vi.unstubAllGlobals();
});

describe("TeamEditor", () => {
  it("turns Edit team into an edit mode on the pitch", () => {
    renderEditor();
    expect(
      screen.getByText(/Manage your team\. Name a new captain/),
    ).toBeTruthy();

    fireEvent.click(editButton());

    expect(screen.getByText(/Drag a coin onto the slot/)).toBeTruthy();
    expect(screen.getByText(/Drag a super sub onto the starter/)).toBeTruthy();
    expect(confirmButton()).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    // The slots are real buttons now, named by ticker and position.
    expect(slot("BTC, captain")).toBeTruthy();
    expect(slot("SOL, starter 2")).toBeTruthy();
    expect(slot("TRX, super sub 2")).toBeTruthy();
  });

  it("lets a Farcaster account on the web edit its team", () => {
    authSession.farcaster = FARCASTER_ACCOUNT;
    renderEditor();

    fireEvent.click(editButton());
    expect(confirmButton()).toBeTruthy();
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  it("names a starter captain on two taps, and says two slots restart", async () => {
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    expect(slot("SOL, starter 2").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot("BTC, captain"));

    expect(confirmButton()).toHaveProperty("disabled", false);
    expect(
      screen.getByText(/2 slots restart scoring when you confirm/),
    ).toBeTruthy();

    fireEvent.click(confirmButton());

    await waitFor(() => {
      expect(swapMock.bodies).toEqual([
        {
          captain: "solana",
          players: ["ethereum", "bitcoin", "dogecoin", "cardano"],
          reserves: ["ripple", "tron", "polkadot"],
        },
      ]);
    });
    // Success leaves edit mode and says so.
    expect(await screen.findByText("Team updated.")).toBeTruthy();
    await waitFor(() => expect(editButton()).toBeTruthy());
  });

  it("promotes a reserve straight to captain — one slot restarts", async () => {
    enterEditMode();

    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(slot("BTC, captain"));

    expect(
      screen.getByText(/1 slot restarts scoring when you confirm/),
    ).toBeTruthy();
    fireEvent.click(confirmButton());

    await waitFor(() => {
      expect(swapMock.bodies).toEqual([
        {
          captain: "tron",
          players: ["ethereum", "solana", "dogecoin", "cardano"],
          reserves: ["ripple", "bitcoin", "polkadot"],
        },
      ]);
    });
  });

  it("refuses a reorder: two starters, and two reserves", () => {
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("ADA, starter 4"));
    expect(confirmButton()).toHaveProperty("disabled", true);
    // The roster is untouched, so the same names still name the same slots.
    expect(slot("SOL, starter 2")).toBeTruthy();
    // An illegal target takes the hold, so release it before the next pair.
    fireEvent.keyDown(slot("ADA, starter 4"), { key: "Escape" });

    fireEvent.click(slot("XRP, super sub 1"));
    fireEvent.click(slot("DOT, super sub 3"));
    expect(confirmButton()).toHaveProperty("disabled", true);
    expect(slot("XRP, super sub 1")).toBeTruthy();
  });

  it("releases a held slot on a second tap and on Escape", () => {
    enterEditMode();

    const captain = () => slot("BTC, captain");
    fireEvent.click(captain());
    expect(captain().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(captain());
    expect(captain().getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(captain());
    expect(captain().getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(captain(), { key: "Escape" });
    expect(captain().getAttribute("aria-pressed")).toBe("false");
  });

  it("sends the same payload from a drag as from a tap", async () => {
    enterEditMode();

    const source = slot("SOL, starter 2");
    fireEvent.dragStart(source, { dataTransfer: dataTransfer() });
    const target = slot("TRX, super sub 2");
    fireEvent.dragOver(target, { dataTransfer: dataTransfer() });
    expect(target.className).toMatch(/scale-110/);
    fireEvent.drop(target, { dataTransfer: dataTransfer() });

    fireEvent.click(confirmButton());
    await waitFor(() => {
      expect(swapMock.bodies).toEqual([
        {
          captain: "bitcoin",
          players: ["ethereum", "tron", "dogecoin", "cardano"],
          reserves: ["ripple", "solana", "polkadot"],
        },
      ]);
    });
  });

  it("carries the slot on a custom drag type, never on text/plain", () => {
    enterEditMode();

    const transfer = dataTransfer();
    fireEvent.dragStart(slot("SOL, starter 2"), { dataTransfer: transfer });

    // A text or URL payload dropped on the page is read as a link, and the SPA
    // leaves the league with the draft on it.
    expect(transfer.setData).toHaveBeenCalledWith(
      SLOT_DRAG_TYPE,
      JSON.stringify({ kind: "player", index: 1 }),
    );
    const types = transfer.setData.mock.calls.map((call) => call[0]);
    expect(types).not.toContain("text/plain");
    expect(types).not.toContain("text/uri-list");
  });

  it("swallows a drop that misses the pitch", () => {
    enterEditMode();
    fireEvent.dragStart(slot("SOL, starter 2"), {
      dataTransfer: dataTransfer(),
    });

    const transfer = dataTransfer();
    const over = createEvent.dragOver(document.body, {
      dataTransfer: transfer,
    });
    fireEvent(document.body, over);
    const missed = createEvent.drop(document.body, {
      dataTransfer: dataTransfer(),
    });
    fireEvent(document.body, missed);

    // A prevented default is what stops the browser from opening the payload.
    expect(over.defaultPrevented).toBe(true);
    expect(missed.defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe("none");
    // Nothing moved, and the coin is still held.
    expect(slot("SOL, starter 2").getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the move cursor on a legal slot", () => {
    enterEditMode();
    fireEvent.dragStart(slot("SOL, starter 2"), {
      dataTransfer: dataTransfer(),
    });

    const transfer = dataTransfer();
    fireEvent.dragOver(slot("TRX, super sub 2"), { dataTransfer: transfer });

    // The slot stops the event, so the document's refusal never reaches it.
    expect(transfer.dropEffect).toBeUndefined();
    expect(slot("TRX, super sub 2").className).toMatch(/scale-110/);
  });

  it("draws the pitch once for a run of dragover on one slot", () => {
    enterEditMode();
    fireEvent.dragStart(slot("SOL, starter 2"), {
      dataTransfer: dataTransfer(),
    });
    const target = slot("TRX, super sub 2");

    pitchRenders.count = 0;
    for (const _ of [0, 1, 2]) {
      fireEvent.dragOver(target, { dataTransfer: dataTransfer() });
    }

    // The first event names the target. The two after it name the same slot,
    // so the state does not change and React draws nothing.
    expect(pitchRenders.count).toBe(1);
  });

  it("offers no native drag on a coarse pointer", () => {
    enterEditMode(team(), { finePointer: false });

    // `draggable` captures the pan gesture on a touch screen, so a swipe that
    // starts on a slot would drag the coin instead of scrolling the page.
    expect(slot("BTC, captain").getAttribute("draggable")).toBe("false");
    expect(slot("SOL, starter 2").getAttribute("draggable")).toBe("false");
    // Tap-then-tap is the path that stays.
    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    expect(slot("TRX, starter 2")).toBeTruthy();
  });

  it("offers native drag on a fine pointer", () => {
    enterEditMode();

    expect(slot("SOL, starter 2").getAttribute("draggable")).toBe("true");
  });

  it("releases the hold when another tab comes in front", () => {
    const view = enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(slot("ETH, starter 1"));
    expect(slot("ETH, starter 1").getAttribute("aria-pressed")).toBe("true");

    view.rerender(view.ui(team(), { active: false }));

    // The draft stays; the hold does not, because the pitch is out of reach.
    expect(slot("ETH, starter 1").getAttribute("aria-pressed")).toBe("false");
    expect(slot("TRX, starter 2")).toBeTruthy();
    expect(confirmButton()).toHaveProperty("disabled", false);

    // Escape now belongs to whatever is in front.
    const escapeKey = createEvent.keyDown(document, { key: "Escape" });
    fireEvent(document, escapeKey);
    expect(escapeKey.defaultPrevented).toBe(false);
  });

  it("keeps the coin held when a drag is abandoned", () => {
    enterEditMode();

    const source = slot("SOL, starter 2");
    fireEvent.dragStart(source, { dataTransfer: dataTransfer() });
    const target = slot("TRX, super sub 2");
    fireEvent.dragOver(target, { dataTransfer: dataTransfer() });
    expect(target.className).toMatch(/scale-110/);

    fireEvent.dragEnd(source);

    expect(slot("TRX, super sub 2").className).not.toMatch(/scale-110/);
    // A click that travels a few pixels becomes a drag, and the browser then
    // swallows the click. Releasing here would make the player's tap do
    // nothing at all, so the hold stays until they end it.
    expect(slot("SOL, starter 2").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(slot("TRX, super sub 2"));
    expect(slot("TRX, starter 2")).toBeTruthy();
  });

  it("keeps the drop highlight while the pointer crosses the slot's figure", () => {
    enterEditMode();

    fireEvent.dragStart(slot("SOL, starter 2"), {
      dataTransfer: dataTransfer(),
    });
    const target = slot("TRX, super sub 2");
    fireEvent.dragOver(target, { dataTransfer: dataTransfer() });
    expect(target.className).toMatch(/scale-110/);

    // The avatar and the ticker are hit targets of their own, so the pointer
    // moving onto one fires `dragleave` on the slot that contains it.
    dragLeave(target, target.querySelector('[data-slot="pitch-coin"]'));
    expect(slot("TRX, super sub 2").className).toMatch(/scale-110/);

    dragLeave(target, document.body);
    expect(slot("TRX, super sub 2").className).not.toMatch(/scale-110/);
  });

  it("ignores the click a completed drop leaves on its target", async () => {
    enterEditMode();

    fireEvent.dragStart(slot("SOL, starter 2"), {
      dataTransfer: dataTransfer(),
    });
    const target = slot("TRX, super sub 2");
    fireEvent.dragOver(target, { dataTransfer: dataTransfer() });
    fireEvent.drop(target, { dataTransfer: dataTransfer() });

    // Some browsers fire a click on the drop target after the drop. Taking the
    // hold there makes the player's next tap a second swap.
    fireEvent.click(slot("SOL, super sub 2"));
    expect(slot("SOL, super sub 2").getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(confirmButton());
    await waitFor(() => {
      expect(swapMock.bodies).toEqual([
        {
          captain: "bitcoin",
          players: ["ethereum", "tron", "dogecoin", "cardano"],
          reserves: ["ripple", "solana", "polkadot"],
        },
      ]);
    });
  });

  it("draws the pitch when a refetch fails under a roster it already has", () => {
    const view = enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));

    view.rerender(view.ui(team(), { errored: true }));

    // The editor keeps the draft either way, so hiding the pitch would let a
    // player confirm a lineup they cannot see.
    expect(slot("TRX, starter 2")).toBeTruthy();
    expect(screen.queryByText(/Couldn't load your team/)).toBeNull();
    expect(confirmButton()).toHaveProperty("disabled", false);
  });

  it("locks the slots while the save is in flight", async () => {
    swapMock.hang = true;
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(confirmButton());

    await waitFor(() =>
      expect(slot("TRX, starter 2")).toHaveProperty("disabled", true),
    );

    // The request left with the draft it captured, so a later move would edit
    // a pitch the save cannot carry.
    fireEvent.click(slot("ETH, starter 1"));
    fireEvent.click(slot("DOT, super sub 3"));
    expect(slot("ETH, starter 1")).toBeTruthy();
    expect(slot("DOT, super sub 3")).toBeTruthy();
    expect(swapMock.bodies).toHaveLength(1);
  });

  it("drops a failed save's alert on the next move", async () => {
    swapMock.result = {
      ok: false,
      status: 503,
      error: "no price snapshot available for tron; retry shortly",
    };
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(confirmButton());
    expect(await screen.findByRole("alert")).toBeTruthy();

    // The alert names the lineup that failed. This one is a different lineup.
    fireEvent.click(slot("ETH, starter 1"));
    fireEvent.click(slot("DOT, super sub 3"));

    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("disables Confirm when the edit window closes under an open draft", () => {
    const view = enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    expect(confirmButton()).toHaveProperty("disabled", false);

    // `useNow` ticks past `end_time`, and `HandleSwapTeam` answers 400.
    view.rerender(view.ui(team(), { canEdit: false }));

    expect(confirmButton()).toHaveProperty("disabled", true);
  });

  it("leaves focus on a slot button after a swap", () => {
    enterEditMode();

    const source = slot("SOL, starter 2");
    source.focus();
    fireEvent.click(source);
    const target = slot("TRX, super sub 2");
    target.focus();
    fireEvent.click(target);

    // The lists are keyed by slot, so the button a keyboard user activated is
    // the same element after the swap and focus stays on it.
    expect(document.activeElement).toBe(target);
    expect(target.getAttribute("aria-label")).toBe("SOL, super sub 2");
  });

  it("releases the hold on Escape with focus off the pitch", () => {
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    expect(slot("SOL, starter 2").getAttribute("aria-pressed")).toBe("true");

    // Cancel and Confirm are the next controls a player reaches.
    screen.getByRole("button", { name: "Cancel" }).focus();
    const escapeKey = createEvent.keyDown(document, { key: "Escape" });
    fireEvent(document, escapeKey);

    expect(slot("SOL, starter 2").getAttribute("aria-pressed")).toBe("false");
    // A sheet open above the pitch owns Escape, so nothing is suppressed here.
    expect(escapeKey.defaultPrevented).toBe(false);
  });

  it("gives Cancel and Confirm a 44px touch target", () => {
    enterEditMode();

    // The header wraps on a phone and this pair is a line of its own, so each
    // control is the whole target. See packages/ui/CLAUDE.md.
    expect(screen.getByRole("button", { name: "Cancel" }).className).toContain(
      "min-h-11",
    );
    expect(confirmButton().className).toContain("min-h-11");
  });

  it("names the scoring notice as Confirm's description", () => {
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("BTC, captain"));

    const describedBy = confirmButton().getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const notice = document.getElementById(describedBy as string);
    expect(notice?.getAttribute("role")).toBe("status");
    expect(notice?.textContent).toContain("restart scoring");
  });

  it("restores the roster on Cancel", () => {
    enterEditMode();

    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(slot("BTC, captain"));
    expect(slot("TRX, captain")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(editButton()).toBeTruthy();
    expect(screen.getByText(/Manage your team/)).toBeTruthy();
    expect(swapMock.bodies).toEqual([]);
  });

  it("reads a missing price snapshot as a wait, and keeps the draft", async () => {
    swapMock.result = {
      ok: false,
      status: 503,
      error: "no price snapshot available for tron; retry shortly",
    };
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(confirmButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Prices are catching up");
    // The handler bails before touching the row, so this is honest.
    expect(alert.textContent).toContain("Nothing changed");
    // Still in edit mode, still holding the change the player made.
    expect(slot("TRX, starter 2")).toBeTruthy();
    expect(confirmButton()).toHaveProperty("disabled", false);
  });

  it("passes any other refusal through in the API's own words", async () => {
    swapMock.result = {
      ok: false,
      status: 400,
      error: "Reserves count must match the original team",
    };
    enterEditMode();

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(confirmButton());

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The update didn't go through");
    expect(alert.textContent).toContain(
      "Reserves count must match the original team",
    );
  });

  it("drops an open draft when a new roster lands underneath", () => {
    // Another tab can edit the same team, and a save invalidates the whole
    // league subtree. The draft names slots on the roster it was seeded from.
    const view = enterEditMode();

    fireEvent.click(slot("TRX, super sub 2"));
    fireEvent.click(slot("BTC, captain"));
    expect(confirmButton()).toHaveProperty("disabled", false);

    view.rerender(
      view.ui(
        team({
          captain: "solana",
          players: ["bitcoin", "ethereum", "dogecoin", "cardano"],
        }),
      ),
    );

    expect(editButton()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Confirm choice" })).toBeNull();
  });

  it("disables Edit team once the league has ended", () => {
    renderEditor(team(), { ended: true });

    expect(editButton()).toHaveProperty("disabled", true);
    expect(screen.getByText(/This league is over/)).toBeTruthy();
  });
});

describe("TeamEditor — direction", () => {
  it("badges every slot with its coin's direction, in view and edit mode", () => {
    // A direction belongs to the coin: SOL is Down on the pitch before any
    // tap, and every other coin is Up.
    renderEditor(team({ short_coins: ["solana"] }));

    expect(document.querySelectorAll('[data-direction="down"]')).toHaveLength(
      1,
    );
    expect(document.querySelectorAll('[data-direction="up"]')).toHaveLength(7);

    fireEvent.click(editButton());

    // Edit mode draws the same coins, so the same count holds on buttons.
    expect(document.querySelectorAll('[data-direction="down"]')).toHaveLength(
      1,
    );
    expect(document.querySelectorAll('[data-direction="up"]')).toHaveLength(7);
  });

  it("moves the badge with the coin, and sends slots with no direction", async () => {
    enterEditMode(team({ short_coins: ["solana"] }));

    fireEvent.click(slot("SOL, starter 2"));
    fireEvent.click(slot("BTC, captain"));

    // The armband moved to SOL and the badge moved with it: one Down badge,
    // on the captain slot now.
    expect(document.querySelectorAll('[data-direction="down"]')).toHaveLength(
      1,
    );
    fireEvent.click(confirmButton());

    // A swap permutes slots and never flips a direction, so the request
    // carries coin ids only — no direction key to drift from the row.
    await waitFor(() => {
      expect(swapMock.bodies).toEqual([
        {
          captain: "solana",
          players: ["ethereum", "bitcoin", "dogecoin", "cardano"],
          reserves: ["ripple", "tron", "polkadot"],
        },
      ]);
    });
    for (const body of swapMock.bodies) {
      expect(body).not.toHaveProperty("short_coins");
      expect(body).not.toHaveProperty("direction");
    }
  });
});
