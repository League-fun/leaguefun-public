import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  joinedLeagueFrom,
  joinedLeagueState,
  useRevealJoinedLeague,
} from "./useRevealJoinedLeague";

describe("joinedLeagueFrom", () => {
  it("reads back what joinedLeagueState writes", () => {
    expect(joinedLeagueFrom(joinedLeagueState("l1"))).toBe("l1");
  });

  it.each([
    null,
    undefined,
    "l1",
    {},
    { joinedLeagueId: "" },
    { joinedLeagueId: 7 },
  ])("answers null for %j", (state) => {
    expect(joinedLeagueFrom(state)).toBeNull();
  });
});

describe("useRevealJoinedLeague", () => {
  const scrolled: Element[] = [];
  const seen: { state: unknown } = { state: undefined };

  beforeEach(() => {
    scrolled.length = 0;
    // jsdom has no layout, so it has no scrollIntoView either.
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
  });

  afterEach(() => {
    cleanup();
  });

  function List({ ready }: { ready: boolean }) {
    useRevealJoinedLeague(ready);
    seen.state = useLocation().state;
    return (
      <ul>
        <li data-league-id="l1" />
        <li data-league-id="l2" />
      </ul>
    );
  }

  function renderList(state: unknown, ready = true) {
    return render(
      <MemoryRouter initialEntries={[{ pathname: "/leagues", state }]}>
        <List ready={ready} />
      </MemoryRouter>,
    );
  }

  it("scrolls the joined league's card into view, and only that one", () => {
    renderList(joinedLeagueState("l2"));

    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]?.getAttribute("data-league-id")).toBe("l2");
  });

  it("clears the state, so Back to this entry does not scroll again", () => {
    renderList(joinedLeagueState("l2"));

    expect(seen.state).toBeNull();
  });

  it("waits for the list before it scrolls", () => {
    const { rerender } = renderList(joinedLeagueState("l2"), false);
    expect(scrolled).toHaveLength(0);

    rerender(
      <MemoryRouter
        initialEntries={[
          { pathname: "/leagues", state: joinedLeagueState("l2") },
        ]}
      >
        <List ready />
      </MemoryRouter>,
    );

    expect(scrolled).toHaveLength(1);
  });

  it("reveals a second arrival carrying a different league, same mount", () => {
    // The latch is keyed by the league, not a bare flag. A flag would make the
    // first join the only one a mounted list ever scrolls to, which is not what
    // "the joined league" means.
    function Harness() {
      const navigate = useNavigate();
      useRevealJoinedLeague(true);
      return (
        <>
          <button
            type="button"
            onClick={() =>
              navigate("/leagues", { state: joinedLeagueState("l1") })
            }
          >
            arrive again
          </button>
          <ul>
            <li data-league-id="l1" />
            <li data-league-id="l2" />
          </ul>
        </>
      );
    }
    const revealedIds = () =>
      scrolled.map((el) => el.getAttribute("data-league-id"));

    render(
      <MemoryRouter
        initialEntries={[
          { pathname: "/leagues", state: joinedLeagueState("l2") },
        ]}
      >
        <Harness />
      </MemoryRouter>,
    );
    expect(revealedIds()).toEqual(["l2"]);

    fireEvent.click(screen.getByRole("button", { name: "arrive again" }));

    expect(revealedIds()).toEqual(["l2", "l1"]);
  });

  it("does nothing on an ordinary visit", () => {
    renderList(null);

    expect(scrolled).toHaveLength(0);
  });
});
