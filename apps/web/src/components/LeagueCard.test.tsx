import {
  type League,
  type LeagueLeaderboardEntry,
  type LeagueSummary,
  type Reward,
  summarizeLeague,
} from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletedLeagueRow, LeagueCard, LiveLeagueCard } from "./LeagueCard";

/**
 * The card's call to action, and the fact that it is a LINK.
 *
 * Joining a league is two clicks, and this is the first of them — "Pick your
 * team", straight to `/leagues/:id/draft`. A dialog opened inside the card's
 * own glass panel cannot work: a `backdrop-filter` ancestor becomes the
 * containing block for a `fixed` descendant, so a modal's viewport layer
 * becomes a box inside a card root with `overflow: hidden` and its buttons
 * are clipped away. `packages/ui`'s `dialogPortal` owns that mechanism (and
 * its own tests), and the geometry is measured for real in
 * `tests/e2e/join.spec.ts` on the dialog that IS on this journey.
 *
 * What is pinned here is what a click does — a real anchor, the right href,
 * the overlay state every other CTA on this card carries — and that it opens
 * nothing.
 */

/*
 * Two subjects share this file: the join CTA (above) and the two "your live
 * position" rows a JOINED, RUNNING league gains — the one thing on the card
 * that costs a request, so those tests count fetches as well as reading the
 * DOM. The providers in `renderCard` exist for that second subject.
 */

const authMock = vi.hoisted(() => ({
  did: null as string | null,
  walletAddress: null as `0x${string}` | null,
  isAuthenticated: false,
  login: vi.fn(),
  host: {},
}));
vi.mock("../host/AuthProvider", () => ({ useAuth: () => authMock }));

function summary(overrides: Partial<League> = {}): LeagueSummary {
  const now = Date.now();
  const hours = (n: number) => new Date(now + n * 3_600_000).toISOString();
  return summarizeLeague(
    {
      chain: "eip155:8453",
      chain_name: "Base",
      deployment_id: "base-deployment",
      id: "l1",
      name: "Local League '26 - #1",
      entry_code: null,
      enrollment_start: hours(-1),
      enrollment_end: hours(4),
      start_time: hours(4),
      end_time: hours(52),
      entry_fee: 500,
      supported_coins: [],
      league_type: "scheduled",
      sponsor_amount_usdt: 0,
      super_subs: null,
      joined: false,
      revealed: false,
      participant_count: 0,
      prize_pool: "0",
      ...overrides,
    },
    now,
  );
}

/** Reports the `leagueOverlay` state a navigation landed with. */
function DraftProbe() {
  const location = useLocation();
  const overlay =
    typeof location.state === "object" &&
    location.state !== null &&
    "leagueOverlay" in location.state
      ? (location.state as { leagueOverlay: { pathname: string } })
          .leagueOverlay
      : null;
  return (
    <div data-testid="draft-route" data-overlay-pathname={overlay?.pathname} />
  );
}

function renderCard(overrides: Partial<League> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/leagues"]}>
          <Routes>
            <Route
              path="/leagues"
              element={
                <ul>
                  <LeagueCard summary={summary(overrides)} nowMs={Date.now()} />
                </ul>
              }
            />
            <Route path="/leagues/:id/draft" element={<DraftProbe />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  authMock.did = null;
  authMock.walletAddress = null;
  authMock.isAuthenticated = false;
  vi.unstubAllGlobals();
  cleanup();
});

/** A league that is mid-run: enrollment closed, end time still ahead. */
const RUNNING: Partial<League> = {
  joined: true,
  revealed: false,
  enrollment_end: new Date(Date.now() - 3_600_000).toISOString(),
  start_time: new Date(Date.now() - 3_600_000).toISOString(),
  end_time: new Date(Date.now() + 7_200_000).toISOString(),
  participant_count: 20,
};

function stubBoard(rows: Partial<LeagueLeaderboardEntry>[]) {
  const entries = rows.map((row, i) => ({
    id: `did:privy:p${i}`,
    username: `p${i}`,
    x_handle: null,
    pfp_index: 0,
    captain: "bitcoin",
    players: [],
    lp: 0,
    rank: i + 1,
    expected_payout_usdt: "0",
    expected_payout_usdt_decimal: "0",
    claimed_badge: null,
    ...row,
  }));
  const fetchMock = vi.fn(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(entries),
      text: () => Promise.resolve(JSON.stringify(entries)),
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The per-card cost. The chain list the badge reads is one read per app. */
function boardCalls(fetchMock: ReturnType<typeof stubBoard>): unknown[] {
  return fetchMock.mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes("/leaderboard"),
  );
}

/**
 * The two rows that cost a request.
 *
 * What is asserted here is not only that they render, but WHEN they are
 * allowed to: `GET /leagues` carries no rank and no payout, so every card
 * showing them pays for its own `GET /leagues/:id/leaderboard`. A card that
 * fetched one while signed out, or for a league the player is only browsing,
 * would turn a dashboard of a dozen leagues into a dozen extra requests for
 * numbers nobody can read — so the guard is asserted by counting fetches, not
 * only by looking at the DOM.
 */
describe("LeagueCard — your live position", () => {
  it("prints the rank out of the field and what it currently pays", async () => {
    authMock.did = "did:privy:me";
    stubBoard([
      { id: "did:privy:leader", expected_payout_usdt: "30000000" },
      { id: "did:privy:me", expected_payout_usdt: "12500000" },
      { id: "did:privy:tail" },
    ]);
    renderCard(RUNNING);

    expect(await screen.findByText("#2/3")).toBeTruthy();
    expect(screen.getByText("$12.50")).toBeTruthy();
    expect(screen.getByText("Your position")).toBeTruthy();
    expect(screen.getByText("Expected win")).toBeTruthy();
  });

  it("cuts sub-cent dust from the expected win, as the claim does", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:me", expected_payout_usdt: "13395000" }]);
    renderCard(RUNNING);

    expect(await screen.findByText("$13.39")).toBeTruthy();
    expect(screen.queryByText("$13.40")).toBeNull();
  });

  it("costs nothing on a league the player has not joined", async () => {
    authMock.did = "did:privy:me";
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderCard({ ...RUNNING, joined: false });

    await screen.findByText("Enrollment closed");
    expect(
      screen.queryByRole("button", { name: "Enrollment closed" }),
    ).toBeNull();
    expect(boardCalls(fetchMock)).toHaveLength(0);
    expect(screen.queryByText("Your position")).toBeNull();
  });

  it("costs nothing before a league starts — everyone is tied at #1 then", async () => {
    authMock.did = "did:privy:me";
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderCard({ joined: true });

    await screen.findByRole("link", { name: "View your team" });
    expect(boardCalls(fetchMock)).toHaveLength(0);
    expect(screen.queryByText("Your position")).toBeNull();
  });

  it("costs nothing with no DID to look up", async () => {
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderCard(RUNNING);

    await screen.findByRole("link", { name: "View your team" });
    expect(boardCalls(fetchMock)).toHaveLength(0);
    expect(screen.queryByText("Your position")).toBeNull();
  });

  it("drops both rows rather than inventing a rank when the board has no row for you", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:someone-else" }]);
    renderCard(RUNNING);

    await screen.findByRole("link", { name: "View your team" });
    await waitFor(() => expect(screen.queryByText("Your position")).toBeNull());
    expect(screen.queryByText("Expected win")).toBeNull();
  });
});

describe("LeagueCard — the join CTA", () => {
  it("asks a signed-out visitor to sign in before a gated draft", () => {
    renderCard({
      discordGate: {
        guildName: "League.fun Club",
        roleNames: [],
        inviteUrl: "https://discord.gg/leaguefun",
      },
    });

    expect(screen.getByText("Sign in to check eligibility")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });

  it("gates an XP-only league and shows its XP minimum", () => {
    renderCard({ discordGate: null, min_xp: 100 });

    expect(screen.getByText("100+ XP")).toBeTruthy();
    expect(screen.getByText("Sign in to check eligibility")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });

  it("links a signed-in player to a gated draft with no eligibility request", () => {
    authMock.did = "did:privy:me";
    authMock.isAuthenticated = true;
    const fetchMock = vi.fn((_input: string) =>
      Promise.reject(new Error("no fetch")),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderCard({ discordGate: null, min_xp: 100 });

    const cta = screen.getByRole("link", { name: "Pick your team" });
    expect(cta.getAttribute("href")).toBe("/leagues/l1/draft");
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("eligibility"),
      ),
    ).toEqual([]);
  });

  it("links straight to the draft screen, with no dialog in between", () => {
    renderCard();

    const cta = screen.getByRole("link", { name: "Pick your team" });
    expect(cta.getAttribute("href")).toBe("/leagues/l1/draft");
    // The second layer is gone: nothing to open, nothing to dismiss.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: /join/i })).toBeNull();
  });

  it("carries the overlay state, so the draft still draws over the grid", async () => {
    // Every other CTA on this card is a `<Link state={overlayState}>`; the
    // join one has to be too, or a wide viewport would replace the grid it was
    // opened from instead of layering over it.
    renderCard();

    fireEvent.click(screen.getByRole("link", { name: "Pick your team" }));

    const probe = await screen.findByTestId("draft-route");
    expect(probe.dataset.overlayPathname).toBe("/leagues");
  });

  it("says the same thing for a FREE league", () => {
    // The price belongs on the click that spends it (the draft screen's own
    // "Join for free" / "Join for $5"). This card already says "Free" in its
    // Entry fee row, so the CTA is about what the player does next.
    renderCard({ entry_fee: 0 });

    expect(screen.getByRole("link", { name: "Pick your team" })).toBeTruthy();
    expect(screen.getByText("Free")).toBeTruthy();
  });

  it("sends a JOINED league to its own page instead", () => {
    renderCard({ joined: true });

    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "View your team" }).getAttribute("href"),
    ).toBe("/leagues/l1");
  });

  it("sends a player to Rewards for a cancelled league's refund", () => {
    renderCard({ joined: true, cancelled_at: new Date().toISOString() });

    expect(
      screen.getByRole("link", { name: "Claim refund" }).getAttribute("href"),
    ).toBe("/rewards");
    expect(screen.queryByRole("link", { name: "View your team" })).toBeNull();
  });

  it("offers nothing to join on a cancelled league", () => {
    renderCard({ cancelled_at: new Date().toISOString() });

    expect(screen.getByText("League cancelled")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });

  it("explains an unjoinable league as plain copy — no button, no link, nothing to press", () => {
    // The reason is static text rather than a disabled button: a card in
    // this branch never unlocks by anything the player does here, so
    // "there is something to finish first" would be a false promise. The
    // join link is also absent, which is the half this file owns.
    renderCard({
      enrollment_start: new Date(Date.now() + 3_600_000).toISOString(),
      enrollment_end: new Date(Date.now() + 7_200_000).toISOString(),
    });

    expect(screen.getByText("Not open yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Not open yet" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Pick your team" })).toBeNull();
  });
});

describe("LeagueCard — the prize", () => {
  it("names XP as the prize of a free public league, not $0", () => {
    renderCard({ entry_fee: 0 });

    expect(screen.queryByText("Total prize")).toBeNull();
    expect(screen.getByText("Prize")).toBeTruthy();
    expect(screen.getByText("XP")).toBeTruthy();
    expect(screen.queryByText("$0.00")).toBeNull();
  });

  it("keeps the dollar prize on a sponsored or a paid league", () => {
    renderCard({ entry_fee: 0, sponsor_amount_usdt: 15_000 });
    expect(screen.getByText("Total prize")).toBeTruthy();
    cleanup();

    renderCard({ entry_fee: 500 });
    expect(screen.getByText("Total prize")).toBeTruthy();
    expect(screen.queryByText("XP")).toBeNull();
  });

  it("names XP on the live card too", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ul>
            <LiveLeagueCard
              summary={summary({ entry_fee: 0 })}
              nowMs={Date.now()}
            />
          </ul>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText("XP")).toBeTruthy();
  });

  it("names XP on the finished-league row", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ul>
            <CompletedLeagueRow
              summary={summary({ entry_fee: 0 })}
              nowMs={Date.now()}
              rewards={null}
            />
          </ul>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Prize")).toBeTruthy();
    expect(screen.getByText("XP")).toBeTruthy();
    expect(screen.queryByText("Prize pool")).toBeNull();
  });

  it("shows no expected win on a running XP-only league", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:me" }]);
    renderCard({ ...RUNNING, entry_fee: 0 });

    expect(await screen.findByText("#1/1")).toBeTruthy();
    expect(screen.queryByText("Expected win")).toBeNull();
  });
});

/* --------------------------- the finished-league row ------------------------ */

/** A league the player joined that ended an hour ago. */
const FINISHED: Partial<League> = {
  joined: true,
  revealed: false,
  enrollment_start: new Date(Date.now() - 48 * 3_600_000).toISOString(),
  enrollment_end: new Date(Date.now() - 47 * 3_600_000).toISOString(),
  start_time: new Date(Date.now() - 47 * 3_600_000).toISOString(),
  end_time: new Date(Date.now() - 3_600_000).toISOString(),
  participant_count: 3,
};

function prizeRow(over: Partial<Reward> = {}): Reward {
  return {
    league_id: "l1",
    user_id: "did:privy:me",
    wallet_address: "0x00000000000000000000000000000000000000aa",
    amount_bps: 5000,
    amount_usdt: "4750000",
    amount_usdt_decimal: "4.75",
    claimed: false,
    claimed_at: null,
    claimed_tx_hash: null,
    ...over,
  };
}

function renderRow(
  rewards: readonly Reward[] | null,
  overrides: Partial<League> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/leagues?chain=base"]}>
        <ul>
          <CompletedLeagueRow
            summary={summary({ ...FINISHED, ...overrides })}
            nowMs={Date.now()}
            rewards={rewards}
          />
        </ul>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function revealCalls(fetchMock: ReturnType<typeof stubBoard>): unknown[] {
  return fetchMock.mock.calls.filter((call: unknown[]) =>
    String(call[0]).endsWith("/leagues/l1/reveal"),
  );
}

describe("CompletedLeagueRow — result, view and claim", () => {
  it("shows the final position, and opens the reveal in place from View and Claim", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:x" }, { id: "did:privy:me" }, {}]);
    renderRow([prizeRow()]);

    expect(await screen.findByText("#2/3")).toBeTruthy();
    expect(screen.getByText("Final position")).toBeTruthy();
    expect(screen.getByText("Prize to claim")).toBeTruthy();
    // The amount is the reveal's foil to uncover, not the card's to print.
    expect(screen.queryByText(/4\.75/)).toBeNull();

    // Both stay on the dashboard and keep its own search parameters.
    const view = screen.getByRole("link", {
      name: "View final standings of Local League '26 - #1",
    });
    const claim = screen.getByRole("link", { name: "Claim" });
    expect(view.getAttribute("href")).toBe("/leagues?chain=base&reveal=l1");
    expect(claim.getAttribute("href")).toBe("/leagues?chain=base&reveal=l1");
  });

  it("disables Claim when the league paid nothing, and says so beside it", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:me" }]);
    renderRow([]);

    expect(await screen.findByText("#1/1")).toBeTruthy();
    expect(screen.getByText("No prize")).toBeTruthy();
    const claim = screen.getByRole("button", { name: "Claim" });
    expect(claim.hasAttribute("disabled")).toBe(true);
  });

  it("disables Claim on a claimed prize, and names it", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:me" }]);
    renderRow([prizeRow({ claimed: true })]);

    expect(await screen.findByText("#1/1")).toBeTruthy();
    const claimed = screen.getByRole("button", { name: "Claimed" });
    expect(claimed.hasAttribute("disabled")).toBe(true);
  });

  it("says a prize is paying out when the standings pay and the row has not landed", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:me", expected_payout_usdt: "4750000" }]);
    renderRow([]);

    expect(await screen.findByText("Paying out")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Claim" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("keeps Claim live while the reward list is unknown: a failed read must not lock a winner out", async () => {
    authMock.did = "did:privy:me";
    stubBoard([{ id: "did:privy:me" }]);
    renderRow(null);

    expect(await screen.findByText("#1/1")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Claim" })).toBeTruthy();
  });

  it("records the reveal once the final position paints", async () => {
    authMock.did = "did:privy:me";
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderRow([]);

    expect(await screen.findByText("#1/1")).toBeTruthy();
    await waitFor(() => expect(revealCalls(fetchMock)).toHaveLength(1));
  });

  it("records nothing while the prize is paying out: the winner's card must stay", async () => {
    // No reward row yet, so recording now would hide a winner's card until
    // the row lands (2026-09-07 #2 keeps only a card WITH an unclaimed row).
    authMock.did = "did:privy:me";
    const fetchMock = stubBoard([
      { id: "did:privy:me", expected_payout_usdt: "4750000" },
    ]);
    renderRow([]);

    expect(await screen.findByText("Paying out")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(revealCalls(fetchMock)).toHaveLength(0);
  });

  it("records nothing while the reward list is unknown", async () => {
    authMock.did = "did:privy:me";
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderRow(null);

    expect(await screen.findByText("#1/1")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(revealCalls(fetchMock)).toHaveLength(0);
  });

  it("records nothing for a league already revealed", async () => {
    authMock.did = "did:privy:me";
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderRow([], { revealed: true });

    expect(await screen.findByText("#1/1")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(revealCalls(fetchMock)).toHaveLength(0);
  });

  it("records nothing while the position cannot paint: no DID, no rank", async () => {
    const fetchMock = stubBoard([{ id: "did:privy:me" }]);
    renderRow([prizeRow()]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(revealCalls(fetchMock)).toHaveLength(0);
    expect(boardCalls(fetchMock)).toHaveLength(0);
  });

  it("keeps a cancelled league's refund on Rewards, with no View or Claim", () => {
    renderRow([], { cancelled_at: new Date().toISOString() });
    expect(
      screen.getByRole("link", { name: "Claim refund" }).getAttribute("href"),
    ).toBe("/rewards");
    expect(screen.queryByRole("link", { name: /^View/ })).toBeNull();
  });
});
