import {
  type League,
  type StreakStatus,
  StubHostAdapter,
  type User,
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
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUpdate } from "../components/EditProfileModal";
import { wireBody } from "../test/leagueList";
import { ProfilePage } from "./ProfilePage";

/**
 * The page as a whole: the designed sections in Figma's order, the account
 * controls after them, the profile's own loading and error states, and the
 * edit flow. Each section's behavior is tested beside its component
 * (`ProfileSummary`, `StreaksAndBadges`, `PastLeagues`). The route guard
 * (RequireAuth) has its own tests; this renders the page as a signed-in user.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const ME = "did:privy:me";

const chainMock = vi.hoisted(() => ({
  balance: 0n as bigint,
  // Lets a test fail ONLY the claimable read (getClaimable) while the
  // wallet balance read (balanceOf) keeps succeeding: one chain read
  // errors, the other doesn't.
  claimableError: false,
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: { functionName: string }) => {
      if (args.functionName === "getClaimable" && chainMock.claimableError) {
        return Promise.reject(new Error("rpc unavailable"));
      }
      // The PRO purchase preflight.
      if (args.functionName === "paused") return Promise.resolve(false);
      if (args.functionName === "proPrice") return Promise.resolve(10_000_000n);
      if (args.functionName === "paymentToken")
        return Promise.resolve("0x2222222222222222222222222222222222222222");
      return Promise.resolve(chainMock.balance);
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerAddressUrl: () => null,
  explorerTxUrl: () => null,
}));

/** Mutable so both account links can be exercised in every state. */
const authMock = vi.hoisted(() => ({
  hostKind: "web" as "web" | "farcaster",
  /** A full adapter, for the tests that sign. */
  host: null as unknown,
  // The active wallet as the whole embedded set — the common single-wallet
  // account. Multi-wallet tests override this.
  embeddedWallets: [
    {
      address: "0x00000000000000000000000000000000000000aa",
      walletIndex: 0,
      connected: true,
    },
  ] as { address: string; walletIndex: number | null; connected: boolean }[],
  farcaster: null as {
    linked: boolean;
    username: string | null;
    fid: number | null;
    link: () => void;
    error: string | null;
  } | null,
  x: null as {
    linked: boolean;
    handle: string | null;
    link: () => void;
    error: string | null;
  } | null,
  discord: null as {
    linked: boolean;
    username: string | null;
    link: () => void;
    error: string | null;
  } | null,
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: ME,
    isAuthenticated: true,
    walletAddress: WALLET,
    embeddedWallets: authMock.embeddedWallets,
    linkedExternalWallets: [],
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    host: authMock.host ?? { kind: authMock.hostKind },
    farcaster: authMock.farcaster,
    x: authMock.x,
    discord: authMock.discord,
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
    pfp_index: 2,
    status: "to the moon",
    x_handle: null,
    rank_change: null,
    onboarded_at: null,
    total_volume: 2_500,
    xp: 1234.4,
    global_rank: 7,
    leagues_won: 3,
    leagues_lost: 1,
    win_rate: 0.75,
    ...overrides,
  };
}

function streak(overrides: Partial<StreakStatus> = {}): StreakStatus {
  return {
    current_streak: 3,
    earned_badges: ["rookie"],
    claimed_badge: null,
    claimed_at: null,
    ...overrides,
  };
}

/**
 * An end_time that will not arrive.
 *
 * These fixtures are compared against the real clock, so a plausible-looking
 * date stops meaning "active" on the day it passes, turning a green suite red
 * with no source change and blocking every push, since the pre-push hook runs
 * `pnpm check`.
 *
 * A literal rather than `Date.now() + n`, so the fixture is the same on every
 * run, and a far one rather than a frozen clock, because these tests are async
 * and `vi.useFakeTimers` — the idiom this repo does use — stalls the timers RTL
 * awaits on.
 */
const STILL_RUNNING = "2099-01-01T00:00:00Z";

function league(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Summer '26 - #7",
    entry_code: null,
    enrollment_start: "2026-08-01T00:00:00Z",
    enrollment_end: "2026-08-02T00:00:00Z",
    start_time: "2026-08-02T00:00:00Z",
    end_time: "2026-08-09T00:00:00Z",
    entry_fee: 500,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed: false,
    participant_count: 8,
    prize_pool: "0",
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
      const body = wireBody(path, routes[`${method} ${path}`] ?? routes[path]);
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

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter>
          <ProfilePage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  chainMock.balance = 0n;
  chainMock.claimableError = false;
  authMock.hostKind = "web";
  authMock.host = null;
  authMock.farcaster = null;
  authMock.x = null;
  authMock.discord = null;
});

/**
 * The Farcaster pre-link.
 *
 * This is not an integration nicety: without it, an existing player who opens
 * the mini app authenticates to Privy with an unknown Farcaster account, gets
 * a SECOND DID, and loses their XP, leagues and rewards with no way back.
 */
describe("ProfilePage — linking Farcaster before the mini app", () => {
  const farcaster = (overrides = {}) => ({
    linked: false,
    username: null,
    fid: null,
    link: vi.fn(),
    error: null,
    ...overrides,
  });

  it("offers the link, and says what it is for", async () => {
    authMock.farcaster = farcaster();
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    const button = await screen.findByRole("button", {
      name: "Link Farcaster",
    });
    // The reason has to be on screen: "link your account" is not a reason.
    expect(
      screen.getByText(/mini app signs you into this same account/i),
    ).toBeTruthy();

    fireEvent.click(button);
    expect(authMock.farcaster.link).toHaveBeenCalledTimes(1);
  });

  it("shows the linked handle and no button once connected", async () => {
    authMock.farcaster = farcaster({
      linked: true,
      username: "player",
      fid: 1234,
    });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(
      await screen.findByText(/Linked as @player \(FID 1234\)/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Link Farcaster" })).toBeNull();
  });

  it("surfaces a failure, because linkFarcaster() cannot reject", async () => {
    // Privy's link opens a modal and reports failures through onError only —
    // a silent no-op button is the alternative.
    authMock.farcaster = farcaster({ error: "Couldn't link Farcaster." });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText("Couldn't link Farcaster.")).toBeTruthy();
  });

  it("is hidden INSIDE the mini app, where the player already signed in that way", async () => {
    authMock.hostKind = "farcaster";
    authMock.farcaster = farcaster();
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    await screen.findByText(/Signed in as/);
    expect(screen.queryByText("Connected accounts")).toBeNull();
  });

  it("hides only the Farcaster ROW in the mini app — X still links there", async () => {
    // The card is shared, so "hidden in the mini app" is a fact about the
    // Farcaster row (the player already signed in that way), not about the
    // card. Linking X inside a host is exactly as meaningful as on web, and a
    // control reachable only from a laptop is, in practice, no control.
    authMock.hostKind = "farcaster";
    authMock.farcaster = farcaster();
    authMock.x = { linked: false, handle: null, link: vi.fn(), error: null };
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText("Connected accounts")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add X profile" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Link Farcaster" })).toBeNull();
  });

  it("is hidden on a build with no auth configured", async () => {
    // `farcaster` is null until the wallet SDK settles, and forever on a
    // build with no VITE_PRIVY_APP_ID. Rendering a dead button is worse.
    authMock.farcaster = null;
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    await screen.findByText(/Signed in as/);
    expect(screen.queryByText("Connected accounts")).toBeNull();
  });
});

/**
 * "Add X profile" — Figma's control (docs/DECISIONS.md #61 A3). It shares the
 * Connected-accounts card with Farcaster but is a different KIND of thing, and
 * the tests say so: linking Farcaster prevents a second DID; linking X changes
 * only the name on a leaderboard row.
 */
describe("ProfilePage — linking X", () => {
  const xLink = (overrides = {}) => ({
    linked: false,
    handle: null as string | null,
    link: vi.fn(),
    error: null as string | null,
    ...overrides,
  });

  it("offers the link, and says what it actually gets you", async () => {
    authMock.x = xLink();
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    const button = await screen.findByRole("button", {
      name: "Add X profile",
    });
    // The promise has to be the real one. Overstating it ("connect your
    // account") would imply something about identity, which this is not.
    expect(screen.getByText(/use your handle as your name/i)).toBeTruthy();

    fireEvent.click(button);
    expect(authMock.x?.link).toHaveBeenCalledTimes(1);
  });

  it("shows the linked handle as a link to the profile, and drops the button", async () => {
    authMock.x = xLink({ linked: true, handle: "satoshi" });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    const handle = await screen.findByRole("link", { name: "@satoshi" });
    expect(handle.getAttribute("href")).toBe("https://x.com/satoshi");
    expect(screen.queryByRole("button", { name: "Add X profile" })).toBeNull();
  });

  it("says Connected — never 'Add X profile' — when Privy gives no handle", async () => {
    // Privy reports the ACCOUNT and the HANDLE separately, so `linked: true`
    // with a null username is reachable. Branching the button on both would
    // offer the link flow to somebody who has already linked, and the click
    // lands on a modal telling them so. Whether we can name the account only
    // changes the copy.
    authMock.x = xLink({ linked: true, handle: null });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add X profile" })).toBeNull();
    // And the copy says what the player will actually see, rather than
    // promising a handle that is not there.
    expect(
      screen.getByText(/username is shown on the leaderboard/i),
    ).toBeTruthy();
  });

  it("states the username and points to Edit profile, with no switch on the row", async () => {
    authMock.x = xLink({ linked: true, handle: "satoshi" });
    stubApi({
      "/users/self": user({ x_handle: "satoshi", prefers_username: true }),
      "/users/self/streak": streak(),
    });
    renderPage();

    expect(
      await screen.findByText(/Other players don't see your handle/),
    ).toBeTruthy();
    expect(
      screen.getByText(/You can change this in Edit profile/),
    ).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("states the handle for a player who chose it", async () => {
    authMock.x = xLink({ linked: true, handle: "satoshi" });
    stubApi({
      "/users/self": user({ x_handle: "satoshi", prefers_username: false }),
      "/users/self/streak": streak(),
    });
    renderPage();

    expect(
      await screen.findByText(/Your handle is shown on the leaderboard/),
    ).toBeTruthy();
  });

  it("surfaces a failure, because linkTwitter() cannot reject", async () => {
    authMock.x = xLink({ error: "Couldn't link X." });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText("Couldn't link X.")).toBeTruthy();
  });

  it("is hidden on a build with no auth configured", async () => {
    // `x` is null until the wallet SDK settles, and forever without a
    // VITE_PRIVY_APP_ID. A dead button is worse than no button.
    authMock.x = null;
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    await screen.findByText(/Signed in as/);
    expect(screen.queryByRole("button", { name: "Add X profile" })).toBeNull();
  });
});

describe("ProfilePage — linking Discord", () => {
  const discordLink = (overrides = {}) => ({
    linked: false,
    username: null as string | null,
    link: vi.fn(),
    error: null as string | null,
    ...overrides,
  });

  it("offers the link, and says it adds a way to sign in", async () => {
    authMock.discord = discordLink();
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    const button = await screen.findByRole("button", { name: "Link Discord" });
    expect(
      screen.getByText(/sign in to this account with Discord/i),
    ).toBeTruthy();

    fireEvent.click(button);
    expect(authMock.discord?.link).toHaveBeenCalledTimes(1);
  });

  it("names the linked account and drops the button", async () => {
    authMock.discord = discordLink({ linked: true, username: "satoshi" });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText(/Linked as satoshi/)).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Link Discord" })).toBeNull();
  });

  it("surfaces a failure, because linkDiscord() cannot reject", async () => {
    authMock.discord = discordLink({ error: "Couldn't link Discord." });
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText("Couldn't link Discord.")).toBeTruthy();
  });

  it("shows the card for Discord alone", async () => {
    // The mini app hides Farcaster, and X can be absent: Discord must not
    // depend on either to reach the screen.
    authMock.hostKind = "farcaster";
    authMock.discord = discordLink();
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    expect(await screen.findByText("Connected accounts")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Link Discord" })).toBeTruthy();
  });

  it("is hidden on a build with no auth configured", async () => {
    authMock.discord = null;
    stubApi({ "/users/self": user(), "/users/self/streak": streak() });
    renderPage();

    await screen.findByText(/Signed in as/);
    expect(screen.queryByRole("button", { name: "Link Discord" })).toBeNull();
  });
});

describe("ProfilePage — the sections, in Figma's order", () => {
  it("renders the summary, the badge ladder, past leagues, then the account controls", async () => {
    stubApi({
      "/users/self": user(),
      "/users/self/streak": streak(),
      "/users/self/rewards": [],
      "/leagues": [league({ end_time: STILL_RUNNING })],
    });
    renderPage();

    expect(
      await screen.findByRole("heading", { level: 1, name: "player_one" }),
    ).toBeTruthy();
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent);
    const order = ["Streaks and badges", "Past leagues", "Account"].map(
      (name) => headings.indexOf(name),
    );
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The summary panel is the first thing under the name.
    expect(screen.getByText("Your balance")).toBeTruthy();
    expect(screen.getByText("Portfolio summary")).toBeTruthy();
    expect(screen.getByText("Total points (XP)")).toBeTruthy();
    // No invite card: the header button and the tab bar reach /referral.
    expect(screen.queryByRole("link", { name: "Invite friends" })).toBeNull();
    // The account controls are last, under their own heading.
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Manage" })).toBeTruthy();
  });

  it("offers a short PRO purchase the card inside the dialog", async () => {
    chainMock.balance = 1_000_000n;
    authMock.host = new StubHostAdapter({
      did: ME,
      authToken: "token",
      walletAddress: WALLET,
      chainId: 31337,
    });
    stubApi({
      "/users/self": user(),
      "/users/self/streak": streak(),
      "/users/self/rewards": [],
      "/leagues": [],
      "/pro/price": {
        price: "10000000",
        price_decimal: "10.00",
        token_decimals: 6,
      },
      "/pro/purchase/init": {
        amount: "10000000",
        gateway_address: "0x1111111111111111111111111111111111111111",
        token_address: "0x2222222222222222222222222222222222222222",
      },
      "/card/config": { enabled: true, isTestnet: true },
    });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Become a PRO now" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    );

    expect(await screen.findByText("Not enough USDC")).toBeTruthy();
    // PRO is not tied to one chain, so its deposit starts on the network.
    fireEvent.click(await screen.findByRole("button", { name: "Base" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Card/ }));
    expect(
      await screen.findByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();
  });

  it("explains a missing profile, and offers a retry on any other failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: "user not found" }),
          text: () => Promise.resolve(""),
        }),
      ),
    );
    renderPage();
    expect(
      await screen.findByText("You don't have a League.fun profile yet."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    // The page keeps a title without a profile to name it after.
    expect(
      screen.getByRole("heading", { level: 1, name: "Your profile" }),
    ).toBeTruthy();
    // The designed sections wait for a profile; the account controls do not.
    expect(screen.queryByText("Streaks and badges")).toBeNull();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });
});

describe("ProfilePage — late referral code", () => {
  it("offers the field to a player with no referrer, and not to one with", async () => {
    stubApi({
      "/users/self": user({ has_referrer: false }),
      "/users/self/streak": streak(),
      "/users/self/rewards": [],
      "/leagues": [],
    });
    renderPage();
    expect(await screen.findByLabelText("Referral code")).toBeTruthy();

    cleanup();
    stubApi({
      "/users/self": user({ has_referrer: true }),
      "/users/self/streak": streak(),
      "/users/self/rewards": [],
      "/leagues": [],
    });
    renderPage();
    await screen.findByRole("heading", { level: 1, name: "player_one" });
    expect(screen.queryByLabelText("Referral code")).toBeNull();
  });
});

describe("ProfilePage — edit profile", () => {
  it("sends only what changed, with null to CLEAR the status (3-state)", async () => {
    const updated = user({ status: null });
    const calls = stubApi({
      "/users/self": user(),
      "/users/self/streak": streak(),
      "/leagues": [],
      "POST /users/self": updated,
    });
    renderPage();

    fireEvent.click(
      await screen.findByRole("button", { name: "Edit profile" }),
    );
    const statusInput = screen.getByLabelText("Status") as HTMLInputElement;
    expect(statusInput.value).toBe("to the moon");
    fireEvent.change(statusInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const post = calls.find(
        (call) => call.method === "POST" && call.url === "/users/self",
      );
      // username and pfp_index untouched → OMITTED. status emptied → null.
      expect(post?.body).toEqual({ status: null });
    });
  });
});

describe("buildUpdate — the three-state request builder", () => {
  const current = { username: "player_one", pfp_index: 2, status: "gm" };

  it("omits untouched fields entirely", () => {
    expect(
      buildUpdate(current, {
        username: "player_one",
        pfpIndex: 2,
        status: "gm",
      }),
    ).toEqual({});
  });

  it("sends changed fields, null for a cleared status", () => {
    expect(
      buildUpdate(current, { username: "new_name", pfpIndex: 4, status: "" }),
    ).toEqual({ username: "new_name", pfp_index: 4, status: null });
  });

  it("sends the name choice only when it changed", () => {
    const linked = { ...current, prefers_username: true };
    const draft = { username: "player_one", pfpIndex: 2, status: "gm" };
    expect(buildUpdate(linked, { ...draft, prefersUsername: true })).toEqual(
      {},
    );
    expect(buildUpdate(linked, { ...draft, prefersUsername: false })).toEqual({
      prefers_username: false,
    });
  });

  it("treats whitespace as unchanged/cleared, never as a value", () => {
    expect(
      buildUpdate(current, { username: "  ", pfpIndex: 2, status: "gm" }),
    ).toEqual({});
    expect(
      buildUpdate(
        { ...current, status: null },
        { username: "player_one", pfpIndex: 2, status: "   " },
      ),
    ).toEqual({});
  });
});
