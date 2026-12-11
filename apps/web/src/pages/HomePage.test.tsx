import { existsSync } from "node:fs";
import { join } from "node:path";
import type { League } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAQS } from "../../edge/faq";
import { HomePage, HomeRoute } from "./HomePage";

/**
 * The marketing home: where `/` sends whom, where each CTA points, the copy of
 * every section, and the live leagues it shows.
 */

const authMock = vi.hoisted(() => ({ isAuthenticated: false }));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.isAuthenticated ? "did:privy:test" : null,
    isAuthenticated: authMock.isAuthenticated,
    walletAddress: null,
  }),
}));

const miniAppMock = vi.hoisted(() => ({ candidate: false }));
vi.mock("../host/miniapp", () => ({
  maybeInMiniApp: () => miniAppMock.candidate,
}));

const apiMock = vi.hoisted(() => ({
  leagues: [] as unknown[],
  fail: false,
}));
vi.mock("../lib/api", () => ({
  apiClient: {
    getPublicLeagues: async () =>
      apiMock.fail
        ? { ok: false, error: "down", code: null, status: 503 }
        : { ok: true, data: apiMock.leagues },
    getChains: async () => ({ ok: true, data: [] }),
  },
}));

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function league(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Summer #32",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(27),
    start_time: hours(27),
    end_time: hours(99),
    entry_fee: 500,
    supported_coins: [{ id: "bitcoin", symbol: "btc", image: "" }],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 8,
    prize_pool: "4750000",
    discordGate: null,
    unlisted: false,
    ...overrides,
  };
}

const FREE_MONEY = league({
  id: "free-money",
  name: "Free Money #3",
  entry_fee: 0,
  sponsor_amount_usdt: 15000,
  prize_pool: "150000000",
  participant_count: 37,
});

function withProviders(ui: ReactElement, path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function renderAt(path: string) {
  return withProviders(
    <Routes>
      <Route index element={<HomeRoute />} />
      <Route path="home" element={<HomePage />} />
      <Route path="leagues" element={<p>LEAGUES PAGE</p>} />
      <Route path="login" element={<p>LOGIN PAGE</p>} />
    </Routes>,
    path,
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  authMock.isAuthenticated = false;
  miniAppMock.candidate = false;
  apiMock.leagues = [];
  apiMock.fail = false;
});

const HERO = "Draft coins.Beat your friends.Win USDC.";

describe("HomeRoute — the front door", () => {
  it("shows the pitch to a signed-out visitor", () => {
    renderAt("/");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(HERO);
  });

  it("shows the same pitch to a signed-in player", () => {
    authMock.isAuthenticated = true;
    renderAt("/");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(HERO);
    expect(screen.queryByText("LEAGUES PAGE")).toBeNull();
  });

  it("sends a Farcaster host candidate to the app, not the pitch", () => {
    miniAppMock.candidate = true;
    renderAt("/");
    expect(screen.getByText("LEAGUES PAGE")).toBeTruthy();
  });

  it("keeps /home reachable as an alias", () => {
    renderAt("/home");
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
  });
});

describe("HomePage — its own header", () => {
  it("anchors three nav links to sections that exist", () => {
    renderAt("/home");
    const nav = screen.getByRole("navigation", { name: "Site" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "How to play",
      "Leagues",
      "Prizes",
      "FAQ",
    ]);
    for (const link of links.filter((l) => l.textContent !== "Leagues")) {
      const id = (link.getAttribute("href") ?? "").slice(1);
      expect(document.getElementById(id), `#${id}`).toBeTruthy();
    }
  });

  // The app header's Leagues opens /leagues. The same label must not scroll
  // here (docs/DECISIONS.md, 2026-12-09).
  it("opens the /leagues page from Leagues, as the app header does", () => {
    renderAt("/home");
    const nav = screen.getByRole("navigation", { name: "Site" });
    expect(
      within(nav).getByRole("link", { name: "Leagues" }).getAttribute("href"),
    ).toBe("/leagues");
  });

  it("offers a visitor Play now, and a signed-in player Dashboard", () => {
    renderAt("/home");
    const header = screen.getByRole("banner");
    expect(
      within(header)
        .getByRole("link", { name: "Play now" })
        .getAttribute("href"),
    ).toBe("/login");
    expect(within(header).queryByRole("link", { name: /sign/i })).toBeNull();
    cleanup();

    authMock.isAuthenticated = true;
    renderAt("/home");
    expect(
      within(screen.getByRole("banner"))
        .getByRole("link", { name: "Dashboard" })
        .getAttribute("href"),
    ).toBe("/leagues");
  });

  it("carries the brand lockup, linked home", () => {
    renderAt("/home");
    const header = screen.getByRole("banner");
    const logo = within(header).getByRole("link", { name: "League.fun" });
    expect(logo.getAttribute("href")).toBe("/");
  });
});

describe("HomePage — the CTAs", () => {
  const ctas = () =>
    [
      ...screen.getAllByRole("link", { name: "Play now" }),
      screen.getByRole("link", { name: "Create a private league" }),
      screen.getByRole("link", { name: "Create private league" }),
    ].map((link) => link.getAttribute("href"));

  it("routes a visitor to /login and a player to /leagues", () => {
    renderAt("/home");
    expect(new Set(ctas())).toEqual(new Set(["/login"]));
    cleanup();

    authMock.isAuthenticated = true;
    renderAt("/home");
    expect(new Set(ctas())).toEqual(new Set(["/leagues"]));
  });

  it("is the design's hexagon, and keeps its focus ring outside the clip", () => {
    renderAt("/home");
    for (const cta of screen.getAllByRole("link", { name: "Play now" })) {
      expect(cta.className).not.toContain("clip-path");
      expect(cta.querySelector("span:last-child")?.className).toContain(
        "clip-path",
      );
    }
  });
});

describe("HomePage — sections and copy", () => {
  it("renders every section heading", () => {
    renderAt("/home");
    const headings = screen
      .getAllByRole("heading")
      .map((heading) => heading.textContent);
    for (const name of [
      "Select. Compete. Win.",
      "Join a league",
      "Build your team",
      "Compete and win",
      "Pick your league",
      "Your mates.Your rules.",
      "The odds,for once in your favor",
      "Where themoney goes",
      "FAQ",
      "League.fun is yours.",
    ]) {
      expect(headings, name).toContain(name);
    }
  });

  it("links every backer to its site", () => {
    renderAt("/home");
    const strip = screen.getByRole("region", { name: "Backed by" });
    const links = within(strip).getAllByRole("link");
    expect(
      links.map((link) => within(link).getByRole("img").getAttribute("alt")),
    ).toEqual([
      "Perps.inc",
      "noah",
      "Limitless",
      "aurea",
      "Hyperoute",
      "Superteam Italy",
      "CodeCraft",
      "blueshift",
    ]);
    for (const link of links) {
      expect(link.getAttribute("href")).toMatch(/^https:\/\//);
      expect(link.getAttribute("rel")).toContain("noreferrer");
    }
  });

  it("keeps the band's second copy out of the tab order", () => {
    renderAt("/home");
    const strip = screen.getByRole("region", { name: "Backed by" });
    const hidden = within(strip)
      .getAllByRole("link", { hidden: true })
      .filter((link) => link.closest("[aria-hidden]"));
    expect(hidden).toHaveLength(8);
    for (const link of hidden) {
      expect(link.getAttribute("tabindex")).toBe("-1");
    }
  });

  it("works the money example out of the contract's fee", () => {
    renderAt("/home");
    const row = (label: string) =>
      screen.getByText(label).parentElement?.textContent;
    expect(row("100 players × $5 entry")).toContain("$500");
    expect(row("Platform fee (5%)")).toContain("−$25");
    expect(row("Prize pool, held onchain")).toContain("$475");
    expect(row("Players paid")).toContain("~30 of 100");
  });

  it("renders the shared FAQ table, with the first answer open", () => {
    renderAt("/home");
    const items = [...document.querySelectorAll("#faq details")];
    expect(
      items.map((item) => item.querySelector("summary")?.textContent),
      // One glyph: the plus turns into a cross when the item is open.
    ).toEqual(FAQS.map((faq) => `${faq.question}+`));
    expect(items.map((item) => item.hasAttribute("open"))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("links to the full league list", () => {
    renderAt("/home");
    expect(
      screen
        .getByRole("link", { name: "See all leagues →" })
        .getAttribute("href"),
    ).toBe("/leagues");
  });
});

describe("HomePage — live leagues", () => {
  const skeletons = () => document.querySelectorAll('[data-slot="skeleton"]');

  it("features the open league in the hero and lists the cards", async () => {
    apiMock.leagues = [league(), FREE_MONEY];
    renderAt("/home");

    const pill = await screen.findByRole("link", { name: /Open now/ });
    expect(pill.textContent).toMatch(
      /Free Money #3 · \$150\.00 prize pool · free entry · starts in 1d 2h/,
    );
    expect(pill.getAttribute("href")).toBe("/leagues/free-money");

    const hero = screen.getByRole("link", { name: /Pick your team/ });
    expect(hero.getAttribute("href")).toBe("/leagues/free-money/draft");
    expect(hero.textContent).toContain("$150.00");
    expect(hero.textContent).toContain("37");

    const cards = within(
      document.getElementById("leagues") as HTMLElement,
    ).getAllByRole("listitem");
    expect(
      cards.map((card) => card.querySelector("a")?.getAttribute("href")),
    ).toEqual(["/leagues/free-money", "/leagues/l1"]);
    expect(cards[0]?.textContent).toContain("Sponsored");
    expect(cards[1]?.textContent).toContain("Enrolling");
    expect(cards[1]?.textContent).toContain("$5.00");
  });

  it("shows a gated league as a card with its gate, never as the hero", async () => {
    apiMock.leagues = [
      league(),
      league({
        id: "gated",
        name: "XP Cup",
        prize_pool: "900000000",
        min_xp: 100,
      }),
    ];
    renderAt("/home");
    const open = await screen.findByRole("link", { name: /Open now/ });
    expect(open.getAttribute("href")).toBe("/leagues/l1");
    const cards = within(
      document.getElementById("leagues") as HTMLElement,
    ).getAllByRole("listitem");
    const gated = cards.find((card) => card.textContent?.includes("XP Cup"));
    expect(gated?.textContent).toContain("100+ XP");
  });

  it("keeps the pitch whole when the league list fails", async () => {
    apiMock.fail = true;
    renderAt("/home");
    expect(skeletons().length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(skeletons().length).toBe(0));
    expect(screen.queryByRole("link", { name: /Open now/ })).toBeNull();
    expect(screen.queryByRole("link", { name: /Pick your team/ })).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Pick your league" }),
    ).toBeTruthy();
  });
});

describe("HomePage — art", () => {
  it("loads the hero art at high priority, with a portrait cut for phones", () => {
    renderAt("/home");
    const hero = document.querySelector('img[fetchpriority="high"]');
    expect(hero?.getAttribute("src")).toBe("/landing/hero.webp");
    expect(hero?.hasAttribute("loading")).toBe(false);
    expect(
      hero?.parentElement?.querySelector("source")?.getAttribute("srcset"),
    ).toBe("/landing/hero-portrait.webp");
  });

  it("every image path the page names exists in public/", async () => {
    apiMock.leagues = [league(), FREE_MONEY];
    renderAt("/home");
    await screen.findByRole("link", { name: /Open now/ });
    const paths = [...document.querySelectorAll("img, source")].flatMap(
      (img) => [
        img.getAttribute("src") ?? "",
        ...(img.getAttribute("srcset") ?? "")
          .split(",")
          .map((candidate) => candidate.trim().split(" ")[0] ?? ""),
      ],
    );
    const local = paths.filter((path) => path.startsWith("/"));
    expect(local.length).toBeGreaterThan(8);
    expect(
      local.filter((path) => !existsSync(join(process.cwd(), "public", path))),
    ).toEqual([]);
  });
});

describe("HomePage — footer", () => {
  const footer = () => within(screen.getByRole("contentinfo"));

  it("carries the copyright and the support links", () => {
    renderAt("/home");
    expect(footer().getByText("© 2026 League.fun")).toBeTruthy();
    expect(
      footer()
        .getByRole("link", { name: "Partner with us" })
        .getAttribute("href"),
    ).toBe("mailto:business@league.fun");
    for (const name of ["Support, on Discord", "Discord"]) {
      expect(footer().getByRole("link", { name }).getAttribute("href")).toBe(
        "https://discord.gg/wChwkCryVJ",
      );
    }
    expect(footer().getByRole("link", { name: "X" }).getAttribute("href")).toBe(
      "https://x.com/Leaguedotfun",
    );
  });

  /**
   * The docs site is a separate deployment (docs/DEPLOY.md §8) and may not
   * exist when this bundle ships. Unset, the footer omits the link.
   */
  it("omits the Docs link when the docs site is not deployed", () => {
    renderAt("/home");
    expect(footer().queryByRole("link", { name: "Docs" })).toBeNull();
  });

  it("points the Docs link at the configured docs site", async () => {
    vi.stubEnv("VITE_DOCS_URL", "https://docs.league.fun");
    vi.resetModules();
    const { HomePage: Fresh } = await import("./HomePage");

    withProviders(<Fresh />, "/home");

    const link = screen.getByRole("link", { name: "Docs" });
    expect(link.getAttribute("href")).toBe("https://docs.league.fun");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");

    vi.unstubAllEnvs();
    vi.resetModules();
  });
});
