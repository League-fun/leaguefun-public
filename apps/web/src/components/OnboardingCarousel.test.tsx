import { existsSync } from "node:fs";
import path from "node:path";
import { ONBOARDING_SLIDES, queryKeys, type User } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FirstRunOnboarding, OnboardingCarousel } from "./OnboardingCarousel";

/**
 * The first-run onboarding carousel (issue #61 A1).
 *
 * Four clauses, each with a test: once per account, the full
 * how-to-play content, over the dashboard on first login, and replayable.
 */

const ME = "did:privy:me";

const authMock = vi.hoisted(() => ({ isAuthenticated: true }));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.isAuthenticated ? ME : null,
    isAuthenticated: authMock.isAuthenticated,
  }),
}));

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: ME,
    username: "player_one",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    claimed_badge: null,
    claimed_at: null,
    pfp_index: 0,
    status: null,
    x_handle: null,
    rank_change: null,
    onboarded_at: null,
    total_volume: 0,
    xp: 0,
    global_rank: 1,
    leagues_won: 0,
    leagues_lost: 0,
    win_rate: null,
    ...overrides,
  };
}

/**
 * Records every request so assertions can be about what was SENT.
 *
 * Route lookup is by KEY PRESENCE, not by truthiness, and that is load-bearing
 * rather than fastidious: one of the tests below stubs `/users/self` as a
 * literal `null` body, which is what the API client produces for a 2xx it
 * cannot parse. A `??` chain treats that stub as "no route" and substitutes an
 * error object, so the test would pass while exercising the opposite of what
 * it claims.
 */
function stubApi(routes: Record<string, unknown>) {
  const calls: { path: string; method: string }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string }) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push({ path, method });

      const key = Object.hasOwn(routes, `${method} ${path}`)
        ? `${method} ${path}`
        : Object.hasOwn(routes, path)
          ? path
          : null;
      if (key === null) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () =>
            Promise.resolve({ error: `no stub for ${method} ${path}` }),
          text: () => Promise.resolve(""),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(routes[key]),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

/**
 * Renders with a QueryClient the caller can inspect, because "nothing was
 * rendered" is only meaningful once the profile query has actually RESOLVED —
 * before that it is trivially true and asserts nothing.
 */
function renderIn(node: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          {/* The last slide's CTA navigates (core's `onboardingStepCta`), so
              the carousel needs a router around it exactly as it has one in
              the app — it is mounted inside `Layout`'s outlet. The probe
              route is what lets a test assert WHERE it landed. */}
          <MemoryRouter initialEntries={["/profile"]}>
            {node}
            <Routes>
              <Route
                path="/leagues"
                element={<p data-testid="leagues-route" />}
              />
              <Route
                path="/profile"
                element={<p data-testid="profile-route" />}
              />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    ),
  };
}

/** Waits until `/users/self` has settled, so an assertion can mean something. */
async function selfSettled(queryClient: QueryClient) {
  await waitFor(() =>
    expect(queryClient.getQueryState(queryKeys.users.self())?.status).not.toBe(
      "pending",
    ),
  );
}

const completions = (calls: { path: string; method: string }[]) =>
  calls.filter(
    (c) => c.method === "POST" && c.path === "/users/self/onboarding/complete",
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  authMock.isAuthenticated = true;
});

describe("OnboardingCarousel", () => {
  it("renders Figma's six slides, in order, with their own copy", () => {
    // Not `/tutorial`'s steps — the design gives the carousel its own voice.
    stubApi({ "POST /users/self/onboarding/complete": user() });
    renderIn(<OnboardingCarousel open onClose={() => {}} />);

    expect(screen.getByText("Welcome!")).toBeTruthy();
    expect(screen.getByText("This is League.fun")).toBeTruthy();
    expect(screen.getByText("Step 1 of 6")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    expect(screen.getByText("So, how do you play?")).toBeTruthy();
    expect(screen.getByText("Step one: join a league")).toBeTruthy();
  });

  it("draws each slide's own illustration, decoratively", () => {
    // Every slide in Figma has a bordered art panel; without them the carousel
    // is six paragraphs. `alt=""` + aria-hidden because the art illustrates
    // the words below rather than adding to them.
    stubApi({ "POST /users/self/onboarding/complete": user() });
    renderIn(<OnboardingCarousel open onClose={() => {}} />);

    // Queried off `document`, not the render container: Sheet lifts its layer
    // into document.body through `dialogPortal`.
    const art = document.querySelector('img[src^="/onboarding/"]');
    expect(art).not.toBeNull();
    expect(art?.getAttribute("src")).toBe("/onboarding/welcome.webp");
    expect(art?.getAttribute("alt")).toBe("");
    expect(art?.getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    expect(
      document.querySelector('img[src^="/onboarding/"]')?.getAttribute("src"),
    ).toBe("/onboarding/join.webp");
  });

  it("has art for every slide, and a real file behind each path", () => {
    // `SLIDE_ART` is keyed by slide id, so a slide added to core without an
    // export — or a typo in either — renders no illustration and says nothing.
    // This walks all six and asserts the file exists on disk, which a
    // `src`-only assertion would not.
    stubApi({ "POST /users/self/onboarding/complete": user() });
    renderIn(<OnboardingCarousel open onClose={() => {}} />);

    for (let i = 0; i < ONBOARDING_SLIDES.length; i += 1) {
      const src = document
        .querySelector('img[src^="/onboarding/"]')
        ?.getAttribute("src");
      expect(src, `slide ${ONBOARDING_SLIDES[i]?.id} has no art`).toBeTruthy();
      const file = path.join(
        __dirname,
        "../../public",
        (src as string).replace(/^\//, ""),
      );
      expect(existsSync(file), `missing asset: ${src}`).toBe(true);

      const next = screen.queryByRole("button", { name: "Next step" });
      if (next) fireEvent.click(next);
    }
  });

  it("accents the terms the design highlights", () => {
    stubApi({ "POST /users/self/onboarding/complete": user() });
    renderIn(<OnboardingCarousel open onClose={() => {}} />);
    // "League.fun" is one accented fragment of a sentence, not the sentence.
    expect(screen.getByText("League.fun").className).toContain("text-accent");
    expect(screen.getByText("tokens").className).toContain("text-accent");
  });

  it("offers ONE forward control, and the last slide ends on a CTA", () => {
    // A single centered control on every slide — no Back, no Skip — and on slide
    // six a filled "Let's play!". A walkthrough that simply stops asks the player
    // to hunt for the X at the one moment they are ready to act.
    stubApi({ "POST /users/self/onboarding/complete": user() });
    renderIn(<OnboardingCarousel open onClose={() => {}} />);

    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();

    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    }
    expect(screen.getByText("One last thing")).toBeTruthy();
    expect(screen.getByText("You're ready. Let's have fun!")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Next step" })).toBeNull();
    expect(screen.getByRole("button", { name: "Let's play!" })).toBeTruthy();
  });

  it("the final CTA completes onboarding AND lands on the leagues list", async () => {
    // Both halves matter. Completing is what stops it reopening; the
    // navigation is what makes it a call to action rather than a second
    // close button — and it is the half that only shows on the REPLAY path,
    // which opens from the profile page (this suite starts there).
    const calls = stubApi({ "POST /users/self/onboarding/complete": user() });
    const onClose = vi.fn();
    renderIn(<OnboardingCarousel open onClose={onClose} />);

    expect(screen.getByTestId("profile-route")).toBeTruthy();
    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Let's play!" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("leagues-route")).toBeTruthy();
    await waitFor(() => expect(completions(calls)).toHaveLength(1));
  });

  it("completes when dismissed from the last slide", async () => {
    const calls = stubApi({
      "POST /users/self/onboarding/complete": user(),
    });
    const onClose = vi.fn();
    renderIn(<OnboardingCarousel open onClose={onClose} />);

    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Next step" }));
    }
    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(completions(calls)).toHaveLength(1));
  });

  it("completes on Escape from any slide — a dismissal is a dismissal", async () => {
    // With Skip gone, Escape and the scrim ARE the early exit. If they did
    // not complete, the carousel would reopen on the next load, which is the
    // nagging pattern miniappPromptStore's doc comment warns about.
    const calls = stubApi({ "POST /users/self/onboarding/complete": user() });
    renderIn(<OnboardingCarousel open onClose={() => {}} />);

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(completions(calls)).toHaveLength(1));
  });
});

describe("FirstRunOnboarding", () => {
  it("opens for an account that has never been onboarded", async () => {
    stubApi({ "/users/self": user({ onboarded_at: null }) });
    renderIn(<FirstRunOnboarding />);

    expect(await screen.findByText("Welcome!")).toBeTruthy();
  });

  it("stays shut for an account already onboarded — on any device", async () => {
    // The scope is once per account, not per device, which is why the latch
    // is a server column rather than localStorage. A fresh browser
    // must therefore NOT re-onboard a returning player.
    const calls = stubApi({
      "/users/self": user({ onboarded_at: "2026-08-01T00:00:00Z" }),
    });
    renderIn(<FirstRunOnboarding />);

    await waitFor(() =>
      expect(calls.some((c) => c.path === "/users/self")).toBe(true),
    );
    expect(screen.queryByText("Welcome!")).toBeNull();
  });

  it("stays shut for a signed-out visitor", async () => {
    authMock.isAuthenticated = false;
    stubApi({});
    renderIn(<FirstRunOnboarding />);

    await Promise.resolve();
    expect(screen.queryByText("Welcome!")).toBeNull();
  });

  it("survives a profile that comes back null", async () => {
    // The API client's `json<T>` hands back `null` cast to `T` for a 2xx with
    // no parseable body, so a `User` can be null at runtime however the type
    // reads. Reading `.onboarded_at` off it would throw inside a render and
    // take the whole route down behind an error boundary.
    stubApi({ "/users/self": null });
    // The sibling is the assertion. React unmounts the WHOLE root when a
    // render throws with no error boundary above it, so "this marker is still
    // in the document after the query settled" is the same statement as
    // "FirstRunOnboarding did not throw" — and unlike a bare
    // `queryByText(...)).toBeNull()` it cannot be satisfied by the component
    // simply not having rendered yet.
    const { queryClient } = renderIn(
      <>
        <FirstRunOnboarding />
        <div data-testid="tree-alive" />
      </>,
    );

    // TWO things make this test fail for the right reason:
    //
    //  1. `stubApi` must not collapse a `null` route onto "not stubbed" and
    //     answer 404, or the null body never reaches the component at all.
    //  2. The assertion must run after the query resolved; before that,
    //     "nothing is rendered" is true no matter what the component does.
    //
    // Waiting for the query to SETTLE with null data is what forces the
    // re-render that reads `.onboarded_at`.
    await selfSettled(queryClient);
    expect(queryClient.getQueryData(queryKeys.users.self())).toBeNull();

    expect(screen.queryByTestId("tree-alive")).not.toBeNull();
    expect(screen.queryByText("Welcome!")).toBeNull();
  });

  it("does not reopen after it has been dismissed, before the write lands", async () => {
    // The carousel closes on the CLICK, not on the round trip: `onboarded_at`
    // is still null in the cache at that moment, so without the local latch
    // the next render would compute "still due" and reopen it.
    stubApi({
      "/users/self": user({ onboarded_at: null }),
      "POST /users/self/onboarding/complete": user({ onboarded_at: null }),
    });
    renderIn(<FirstRunOnboarding />);

    await screen.findByText("Welcome!");
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => expect(screen.queryByText("Welcome!")).toBeNull());
  });
});
