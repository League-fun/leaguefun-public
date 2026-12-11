import type { StreakStatus } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StreaksAndBadges } from "./StreaksAndBadges";

/**
 * The profile's streak counter and badge ladder: the four rungs it draws from
 * core, the three tile states, claiming, and the two modals it opens.
 */

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: () => Promise.resolve(0n),
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerTxUrl: () => null,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: "did:privy:me",
    isAuthenticated: true,
    walletAddress: "0x00000000000000000000000000000000000000aa",
    embeddedWallets: [],
    linkedExternalWallets: [],
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    host: { kind: "web" },
    farcaster: null,
    x: null,
    discord: null,
  }),
}));

function streak(overrides: Partial<StreakStatus> = {}): StreakStatus {
  return {
    current_streak: 3,
    earned_badges: ["rookie"],
    claimed_badge: null,
    claimed_at: null,
    ...overrides,
  };
}

/** Route-aware fetch stub that records calls (method + parsed body). */
function stubApi(routes: Record<string, unknown>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push({
        url: path,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const body = routes[`${method} ${path}`] ?? routes[path];
      if (body === undefined) {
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
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

/** A fetch that never settles, so the query stays pending rather than idle. */
function stubPending() {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
}

function renderSection(
  claimedBadge: StreakStatus["claimed_badge"] = null,
  isAuthenticated = true,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter>
          <StreaksAndBadges
            claimedBadge={claimedBadge}
            isAuthenticated={isAuthenticated}
          />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("StreaksAndBadges — the ladder", () => {
  it("draws one tile per rung, with its multiplier and the streak against it", async () => {
    stubApi({ "/users/self/streak": streak() });
    renderSection();

    expect(await screen.findByText("My streak")).toBeTruthy();
    // The counter. The tile lines below read "2/2 leagues streak",
    // so an exact match on "3" can only be the counter.
    expect(screen.getByText("3")).toBeTruthy();

    for (const multiplier of ["×1.2", "×1.4", "×1.6", "×2.0"]) {
      expect(screen.getByText(`${multiplier} XP multiplier`)).toBeTruthy();
    }
    for (const threshold of [2, 4, 8, 16]) {
      // Clamped at the rung: past rookie's 2, the line reads "2/2".
      expect(
        screen.getByText(
          `${Math.min(3, threshold)}/${threshold} leagues streak`,
        ),
      ).toBeTruthy();
    }

    // Rookie, Expert and Master name their tier beside a gem; PRO takes the
    // tag instead.
    expect(screen.getByText("Rookie")).toBeTruthy();
    expect(screen.getByText("Expert")).toBeTruthy();
    expect(screen.getByText("Master")).toBeTruthy();
    expect(screen.getByText("PRO")).toBeTruthy();
  });

  it("offers Claim on the earned tier alone, and Still grinding on the rest", async () => {
    stubApi({
      "/users/self/streak": streak({
        earned_badges: ["rookie"],
        claimed_badge: null,
      }),
    });
    renderSection();

    const claims = await screen.findAllByRole("button", { name: /^Claim / });
    expect(claims).toHaveLength(1);
    expect(screen.getAllByText("Still grinding")).toHaveLength(3);
    expect(screen.queryByText("Claimed")).toBeNull();
  });

  it("reads Claimed on the held tier and every tier below it", async () => {
    stubApi({
      "/users/self/streak": streak({
        current_streak: 5,
        earned_badges: ["rookie", "expert"],
        claimed_badge: "expert",
      }),
    });
    renderSection("expert");

    // A claim never downgrades, so Expert covers Rookie.
    await waitFor(() => expect(screen.getAllByText("Claimed")).toHaveLength(2));
    expect(screen.getAllByText("Still grinding")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /^Claim / })).toBeNull();

    // The check is sized. A bare svg falls back to 300x150 in a browser.
    for (const footer of screen.getAllByText("Claimed")) {
      expect(footer.querySelector("svg")?.getAttribute("class")).toContain(
        "size-",
      );
    }

    // A streak of 5 earns both tiers, so both keep their fraction.
    expect(screen.getByText("2/2 leagues streak")).toBeTruthy();
    expect(screen.getByText("4/4 leagues streak")).toBeTruthy();
    expect(screen.queryByText("Held")).toBeNull();
  });

  it("holds the PRO tile without a streak, and leaves the lower tiles their real fractions", async () => {
    // A purchase or a dev grant holds PRO with no streak at all, and nothing
    // demotes it. The lower tiles say nothing about how PRO was obtained.
    stubApi({
      "/users/self/streak": streak({
        current_streak: 0,
        earned_badges: [],
        claimed_badge: "pro",
      }),
    });
    renderSection("pro");

    await waitFor(() => expect(screen.getAllByText("Claimed")).toHaveLength(4));
    expect(screen.getByText("Held")).toBeTruthy();
    for (const threshold of [2, 4, 8]) {
      expect(screen.getByText(`0/${threshold} leagues streak`)).toBeTruthy();
    }
    expect(screen.queryByText("0/16 leagues streak")).toBeNull();

    // The lower bars draw the real 0; only the held PRO bar is full.
    for (const name of ["Rookie", "Expert", "Master"]) {
      const bar = screen.getByRole("progressbar", {
        name: `${name} badge progress`,
      });
      expect(bar.getAttribute("aria-valuenow")).toBe("0");
    }
    const pro = screen.getByRole("progressbar", { name: "PRO badge progress" });
    expect(pro.getAttribute("aria-valuenow")).toBe(
      pro.getAttribute("aria-valuemax"),
    );
  });

  it("keeps the fractions of an earned badge whose streak has lapsed", async () => {
    // Demotion is the scheduler's wave-close pass, not the streak read, so
    // master with a streak of 0 is a legitimate answer. The 0/8 is the fact
    // the player needs; a full bar would hide the lost streak.
    stubApi({
      "/users/self/streak": streak({
        current_streak: 0,
        earned_badges: [],
        claimed_badge: "master",
      }),
    });
    renderSection("master");

    await waitFor(() => expect(screen.getAllByText("Claimed")).toHaveLength(3));
    for (const threshold of [2, 4, 8]) {
      expect(screen.getByText(`0/${threshold} leagues streak`)).toBeTruthy();
    }
    expect(screen.queryByText("Held")).toBeNull();
    for (const name of ["Rookie", "Expert", "Master"]) {
      const bar = screen.getByRole("progressbar", {
        name: `${name} badge progress`,
      });
      expect(bar.getAttribute("aria-valuenow")).toBe("0");
    }
  });
});

describe("StreaksAndBadges — claiming", () => {
  it("posts the tier and confirms with a toast", async () => {
    const calls = stubApi({
      "/users/self/streak": streak(),
      "POST /users/self/badge/claim": streak({ claimed_badge: "rookie" }),
    });
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: /^Claim / }));

    await waitFor(() => {
      const post = calls.find((call) => call.method === "POST");
      expect(post?.url).toBe("/users/self/badge/claim");
      expect(post?.body).toEqual({ tier: "rookie" });
    });
    expect(await screen.findByText("ROOKIE badge claimed.")).toBeTruthy();
  });

  it("says why a claim failed, on the tile that failed", async () => {
    stubApi({ "/users/self/streak": streak() });
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: /^Claim / }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("no stub for POST");
  });
});

describe("StreaksAndBadges — the two modals", () => {
  it("opens the explainer from More info", async () => {
    stubApi({ "/users/self/streak": streak() });
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: "More info" }));

    expect(
      await screen.findByRole("dialog", { name: "Streaks and badges" }),
    ).toBeTruthy();
  });

  it("opens the purchase modal, priced from the contract", async () => {
    // The approve+buyPRO sequence is covered in BuyProModal.test.tsx; this
    // pins that the section opens it, priced from /pro/price.
    stubApi({
      "/users/self/streak": streak(),
      "/pro/price": {
        price: "10000000",
        price_decimal: "10.00",
        token_decimals: 6,
      },
    });
    renderSection();

    fireEvent.click(
      await screen.findByRole("button", { name: "Become a PRO now" }),
    );

    expect(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    ).toBeTruthy();
  });

  it("hides the PRO pitch from a player who already holds PRO", async () => {
    stubApi({
      "/users/self/streak": streak({
        current_streak: 20,
        earned_badges: ["rookie", "expert", "master", "pro"],
        claimed_badge: "pro",
      }),
    });
    renderSection("pro");

    expect(
      await screen.findByRole("button", { name: "More info" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Become a PRO now" }),
    ).toBeNull();
  });

  it("hides the PRO pitch from a PRO while loading and after a failure", async () => {
    // The pitch is gated on the claimed tier alone, so the gate must survive
    // the branches where there is no streak to read.
    stubPending();
    renderSection("pro");
    expect(screen.getByRole("button", { name: "More info" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Become a PRO now" }),
    ).toBeNull();

    cleanup();
    stubApi({});
    renderSection("pro");
    expect(
      await screen.findByText("Streak unavailable right now."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "More info" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Become a PRO now" }),
    ).toBeNull();
  });
});

describe("StreaksAndBadges — the streak read fails", () => {
  it("keeps the heading and offers a retry", async () => {
    const calls = stubApi({});
    renderSection();

    expect(
      await screen.findByText("Streak unavailable right now."),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "Streaks and badges" }),
    ).toBeTruthy();

    const before = calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.length).toBeGreaterThan(before));
  });

  it("still offers the PRO purchase and the explainer", async () => {
    // Neither control reads the streak, so a failed read must not take them
    // down with it.
    stubApi({});
    renderSection();

    expect(
      await screen.findByText("Streak unavailable right now."),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Become a PRO now" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "More info" }));
    expect(
      await screen.findByRole("dialog", { name: "Streaks and badges" }),
    ).toBeTruthy();
  });
});

describe("StreaksAndBadges — the streak read is in flight", () => {
  it("still offers the PRO purchase and the explainer under the skeletons", async () => {
    stubPending();
    renderSection();

    expect(document.querySelector("[aria-busy='true']")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Become a PRO now" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "More info" }));
    expect(
      await screen.findByRole("dialog", { name: "Streaks and badges" }),
    ).toBeTruthy();
  });
});

describe("StreaksAndBadges — a disabled query", () => {
  it("reads as unavailable, not as four skeletons that never resolve", () => {
    stubApi({});
    renderSection(null, false);

    expect(screen.getByText("Streak unavailable right now.")).toBeTruthy();
    expect(document.querySelector("[aria-busy='true']")).toBeNull();
  });

  it("offers no Retry, because refetch cannot answer a disabled query", () => {
    const calls = stubApi({});
    renderSection(null, false);

    // A Retry here sends a request that cannot succeed, and the message
    // never changes. The failed read keeps its Retry; this one has settled.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(calls.some((call) => call.url === "/users/self/streak")).toBe(false);
  });

  it("still offers the PRO purchase and the explainer", () => {
    stubApi({});
    renderSection(null, false);

    expect(
      screen.getByRole("button", { name: "Become a PRO now" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "More info" })).toBeTruthy();
  });
});
