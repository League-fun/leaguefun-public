import {
  type League,
  type LeagueLeaderboardEntry,
  queryKeys,
} from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markPrizeUncovered } from "../lib/uncoveredPrizes";
import { FARCASTER_ACCOUNT } from "../test/authSession";
import { LeagueDetailPage } from "./LeagueDetailPage";

/**
 * The winners reveal's CLAIM WIRING, for a duplicate-wallet account.
 *
 * Its own file because these are the only tests here that need a CONFIGURED
 * chain: `LeagueDetailPage.test.tsx` runs with `chainConfigured` false, which
 * disables the claimable fan-out entirely, and flipping it there would change
 * the claim branch under every one of its tests.
 *
 * Two rules, both in the page's wiring rather than in `claimSource`, and both
 * reached from the `league_completed` notification (`/leagues/:id?reveal=1`,
 * which opens the sheet on arrival):
 *
 *  1. The CTA stays disabled until the fan-out settles. With no source wallet,
 *     `useClaim` signs from the ACTIVE wallet, and `canClaim` comes from the
 *     API reward row, which knows nothing about the chain — so the click
 *     preflights to `nothing_to_claim`, which is not retryable.
 *  2. The wallet is picked by the reward row, not by balance. An active wallet
 *     holding loose change must not beat the duplicate holding this league's
 *     prize.
 */

const ME = "did:privy:me";
const ACTIVE = "0x00000000000000000000000000000000000000aa" as const;
const OTHER = "0x00000000000000000000000000000000000000bb" as const;
const EXTERNAL = "0x00000000000000000000000000000000000000cc" as const;

const authState = {
  ready: true,
  did: ME,
  isAuthenticated: true,
  walletAddress: ACTIVE as `0x${string}` | null,
  solanaWalletAddress: null as string | null,
  embeddedWallets: [
    { address: ACTIVE, walletIndex: 0, connected: true },
    { address: OTHER, walletIndex: 1, connected: false },
  ],
  linkedExternalWallets: [] as Array<{
    address: `0x${string}`;
    connected: boolean;
  }>,
  farcaster: null as typeof FARCASTER_ACCOUNT | null,
  login: () => Promise.resolve(),
  logout: () => Promise.resolve(),
  host: { kind: "web" } as { kind: string },
};

vi.mock("../host/AuthProvider", () => ({ useAuth: () => authState }));

/**
 * `getClaimable` answers per address from this map. `pending` holds the read
 * open so the unsettled window can be asserted rather than raced.
 */
const chain = {
  claimable: new Map<string, bigint>(),
  pending: false,
};

vi.mock("../lib/chain", () => ({
  chainConfigured: true,
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerAddressUrl: () => null,
  explorerTxUrl: (hash: string) => `https://basescan.org/tx/${hash}`,
  publicClient: {
    chain: { id: 8453 },
    readContract: (call: { args?: readonly unknown[] }) => {
      if (chain.pending) return new Promise(() => {});
      const who = String(call.args?.[0] ?? "").toLowerCase();
      return Promise.resolve(chain.claimable.get(who) ?? 0n);
    },
  },
}));

const NOW = Date.now();
const hours = (n: number) => new Date(NOW + n * 3_600_000).toISOString();

function completedLeague(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Summer '26 - #7",
    entry_code: null,
    enrollment_start: hours(-48),
    enrollment_end: hours(-47),
    start_time: hours(-47),
    end_time: hours(-1),
    entry_fee: 500,
    supported_coins: [
      { id: "bitcoin", symbol: "btc", image: "" },
      { id: "ethereum", symbol: "eth", image: "" },
      { id: "solana", symbol: "sol", image: "" },
      { id: "dogecoin", symbol: "doge", image: "" },
      { id: "cardano", symbol: "ada", image: "" },
      { id: "ripple", symbol: "xrp", image: "" },
      { id: "tron", symbol: "trx", image: "" },
      { id: "polkadot", symbol: "dot", image: "" },
    ],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: true,
    revealed: false,
    participant_count: 2,
    prize_pool: "0",
    ...overrides,
  };
}

const board: LeagueLeaderboardEntry[] = [
  {
    id: ME,
    username: "me",
    x_handle: null,
    pfp_index: 1,
    captain: "solana",
    players: ["solana", "cardano"],
    lp: 40,
    rank: 1,
    expected_payout_usdt: "40000000",
    expected_payout_usdt_decimal: "40.000000",
    claimed_badge: null,
  },
];

/** The reward row names OTHER — this league's prize is on the duplicate. */
function rewardRow(walletAddress: string = OTHER) {
  return {
    league_id: "l1",
    user_id: ME,
    wallet_address: walletAddress,
    amount_bps: 10_000,
    amount_usdt: "40000000",
    amount_usdt_decimal: "40.000000",
    claimed: false,
    claimed_at: null,
    claimed_tx_hash: null,
  };
}

function stubApi(
  rewardWallet: string = OTHER,
  claimCards: unknown = { cards: [] },
  league: Partial<League> = {},
  claimsStatus = 200,
  recordedWallet: string | null = rewardWallet,
) {
  const routes: Record<string, { status?: number; body?: unknown }> = {
    "/leagues/l1": { body: completedLeague(league) },
    "/leagues/l1/leaderboard": { body: board },
    "/leagues/l1/teams/me": {
      body: {
        league_id: "l1",
        joined_at: hours(-47),
        captain: "solana",
        players: ["cardano", "ripple", "tron", "polkadot"],
        reserves: [],
        matches: [],
      },
    },
    "/leagues/l1/rewards": { body: rewardRow(rewardWallet) },
    "/users/self": {
      body: {
        privy_user_id: ME,
        username: "me",
        created_at: hours(-100),
        updated_at: hours(-100),
        claimed_badge: null,
        claimed_at: null,
        pfp_index: 1,
        status: null,
        x_handle: null,
        rank_change: null,
        onboarded_at: null,
        total_volume: 0,
        xp: 0,
        global_rank: 1,
        leagues_won: 1,
        leagues_lost: 0,
        win_rate: 1,
        wallet_address: recordedWallet,
      },
    },
    "/users/self/claims": { status: claimsStatus, body: claimCards },
    "/chains": { body: [] },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const route = routes[new URL(url).pathname];
      const status = route?.status ?? (route ? 200 : 404);
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(route?.body ?? {}),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function renderReveal() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={["/leagues/l1?reveal=1"]}>
          <Routes>
            <Route path="leagues/:id" element={<LeagueDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  // These tests are about the claim, so the prize foil is already off.
  // `RevealWinnersSheet.test.tsx` covers the foil.
  markPrizeUncovered("l1");
  chain.claimable = new Map();
  chain.pending = false;
  authState.linkedExternalWallets = [];
  authState.walletAddress = ACTIVE;
  authState.solanaWalletAddress = null;
  authState.embeddedWallets = [
    { address: ACTIVE, walletIndex: 0, connected: true },
    { address: OTHER, walletIndex: 1, connected: false },
  ];
  authState.farcaster = null;
  authState.host = { kind: "web" };
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
});

describe("league reveal — a prize this surface cannot sign for", () => {
  it("names the mini app for a prize on the recorded, unlinked Farcaster wallet", async () => {
    const recorded = "0x73907cd7720f87e81ef94ad8c00151c72474edde";
    authState.farcaster = FARCASTER_ACCOUNT;
    authState.embeddedWallets = [
      { address: ACTIVE, walletIndex: 0, connected: true },
    ];
    chain.claimable.set(recorded, 40_000_000n);
    stubApi(recorded);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(/Claim this in the League.fun mini app/),
    ).toBeTruthy();
    expect(within(dialog).getByText(/belongs to 0x7390…edde/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("does not sign an embedded wallet's prize from the mini app's host wallet", async () => {
    const hostWallet = "0x00000000000000000000000000000000000000cc" as const;
    authState.host = { kind: "farcaster" };
    authState.walletAddress = hostWallet;
    authState.embeddedWallets = [
      { address: ACTIVE, walletIndex: 0, connected: true },
    ];
    chain.claimable.set(ACTIVE, 40_000_000n);
    stubApi(ACTIVE);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(
        /Claim this on the League.fun website, where this wallet signs/,
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });
});

describe("league reveal — the claim CTA waits for the wallet fan-out", () => {
  it("lets a MetaMask-first web account claim after linking Farcaster", async () => {
    const external = "0x00000000000000000000000000000000000000cc" as const;
    authState.walletAddress = null;
    authState.embeddedWallets = [];
    authState.farcaster = FARCASTER_ACCOUNT;
    authState.linkedExternalWallets = [{ address: external, connected: true }];
    chain.claimable.set(external.toLowerCase(), 40_000_000n);
    stubApi(external);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/mini app/)).toBeNull();
  });

  it("guides an account with no claim wallet without a dead Retry button", async () => {
    authState.walletAddress = null;
    authState.embeddedWallets = [];
    stubApi(OTHER, { cards: [] }, {}, 200, null);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(
        /Connect a wallet linked to your account/,
      ),
    ).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: "Retry on-chain check" }),
    ).toBeNull();
  });
  it("shows the funded credited external wallet but blocks a disconnected signer", async () => {
    const external = "0x00000000000000000000000000000000000000cc" as const;
    authState.linkedExternalWallets = [{ address: external, connected: false }];
    chain.claimable.set(external.toLowerCase(), 40_000_000n);
    stubApi(external);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(/Unlock or reconnect 0x0000…00cc/),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });
  it("is disabled and says it is checking while the read is in flight", async () => {
    chain.pending = true;
    stubApi();
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    const cta = await within(dialog).findByRole("button", {
      name: /Checking your wallets/,
    });
    // Enabled here signs from the ACTIVE wallet, which for this account
    // preflights to a non-retryable `nothing_to_claim`.
    expect(cta).toHaveProperty("disabled", true);
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("enables the claim once the fan-out has named a wallet", async () => {
    chain.claimable.set(OTHER.toLowerCase(), 40_000_000n);
    stubApi();
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    const cta = await within(dialog).findByRole("button", {
      name: "Claim 40.00 USDC",
    });
    await waitFor(() => expect(cta).toHaveProperty("disabled", false));
  });
});

describe("league reveal — chain claim host boundaries", () => {
  const claimCard = (encoding: "evm" | "solana", wallet: string) => ({
    cards: [
      {
        chain: encoding === "evm" ? "eip155:8453" : "solana:devnet",
        chain_name: encoding === "evm" ? "Base" : "Solana devnet",
        deployment_id: `${encoding}-deployment`,
        encoding,
        wallet,
        total: "40000000",
        items: [
          {
            league_id: "l1",
            league_name: "Degen Summer '26 - #7",
            kind: "prize",
            index: 0,
            amount: "40000000",
            proof: [],
            ...(encoding === "evm"
              ? { contract_league_id: "1" }
              : {
                  instruction: {
                    program: "Program",
                    accounts: [],
                    data: "AA==",
                  },
                }),
          },
        ],
      },
    ],
  });

  it("lets a connected external wallet claim a Base Merkle card on web", async () => {
    authState.walletAddress = null;
    authState.embeddedWallets = [];
    authState.farcaster = FARCASTER_ACCOUNT;
    authState.linkedExternalWallets = [{ address: EXTERNAL, connected: true }];
    stubApi(EXTERNAL, claimCard("evm", EXTERNAL));
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();
    expect(within(dialog).getByText(/0x0000…00cc/)).toBeTruthy();
  });

  it("keeps an external Base Merkle card read-only outside web", async () => {
    authState.host.kind = "farcaster";
    authState.linkedExternalWallets = [];
    stubApi(EXTERNAL, claimCard("evm", EXTERNAL));
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/Open League.fun on the web/);
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("keeps a Solana claim card read-only outside web", async () => {
    authState.host.kind = "farcaster";
    stubApi(ACTIVE, claimCard("solana", "SolanaWallet"));
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/Open League.fun on the web/);
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("does not label the session's own Solana wallet as secondary", async () => {
    authState.solanaWalletAddress = "SolanaWallet";
    stubApi(ACTIVE, claimCard("solana", "SolanaWallet"));
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/This prize is held by your/)).toBeNull();
  });
});

describe("league reveal — only a legacy league falls back to Gateway.claim()", () => {
  const solanaLeague: Partial<League> = {
    chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    chain_name: "Solana devnet",
    settlement: "merkle",
  };

  it("offers no Base claim for a Solana league whose claim list failed", async () => {
    // Unrelated legacy winnings on Base must not stand in for this prize.
    chain.claimable.set(ACTIVE, 10_000_000n);
    stubApi(ACTIVE, { cards: [] }, solanaLeague, 500);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/Couldn't check the on-chain prize/);
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
    const claimReads = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(
          ([url]) => new URL(String(url)).pathname === "/users/self/claims",
        ).length;
    const before = claimReads();
    within(dialog)
      .getByRole("button", { name: "Retry on-chain check" })
      .click();
    await waitFor(() => expect(claimReads()).toBeGreaterThan(before));
  });

  it("offers no Base claim for a Base Merkle league with no card yet", async () => {
    chain.claimable.set(ACTIVE, 10_000_000n);
    stubApi(ACTIVE, { cards: [] }, { settlement: "merkle" });
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText(/no claimable prize/);
    expect(within(dialog).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });
});

describe("league reveal — it claims THIS league's prize, not the richest wallet", () => {
  it("signs from the wallet the reward row names, even when the active one is funded", async () => {
    // Loose change on the wallet the session transacts from; this league's
    // 40 USDC on the duplicate. Ranking by balance picks the 1 USDC.
    chain.claimable.set(ACTIVE.toLowerCase(), 1_000_000n);
    chain.claimable.set(OTHER.toLowerCase(), 40_000_000n);
    stubApi();
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: "Claim 1.00 USDC" }),
    ).toBeNull();

    // And it says which wallet, because `claim()` pays msg.sender — the USDC
    // lands there, not on the wallet the player has been looking at.
    expect(
      await within(dialog).findByText(/This prize is held by your .* wallet/),
    ).toBeTruthy();
  });

  it("stays on the active wallet, silently, when that is where the prize is", async () => {
    chain.claimable.set(ACTIVE.toLowerCase(), 40_000_000n);
    stubApi(ACTIVE);
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();
    // No wallet notice for the ordinary case — it would be noise.
    expect(within(dialog).queryByText(/This prize is held by your/)).toBeNull();
  });
});

describe("league reveal — moving to another league", () => {
  /** Navigates in place, as a notification in the header does. */
  function GoTo({ to }: { to: string }) {
    const navigate = useNavigate();
    return (
      <button type="button" onClick={() => navigate(to)}>
        go to {to}
      </button>
    );
  }

  it("starts the next league under its own foil, not the last one's", async () => {
    chain.claimable.set(ACTIVE.toLowerCase(), 40_000_000n);
    stubApi(ACTIVE);
    // Every /leagues/l2 read answers as l1 does, with l2's own id.
    const l1Fetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const path = new URL(url).pathname;
        if (path === "/leagues/l2") {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve(completedLeague({ id: "l2", name: "Second" })),
            text: () => Promise.resolve(""),
          });
        }
        return l1Fetch(url.replace("/leagues/l2", "/leagues/l1"));
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // The list seeds l2's detail as a placeholder, so the screen does not
    // remount on the move. That is what let the foil state carry over.
    queryClient.setQueryData(queryKeys.leagues.list(), [
      completedLeague(),
      completedLeague({ id: "l2", name: "Second" }),
    ]);
    render(
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <MemoryRouter initialEntries={["/leagues/l1?reveal=1"]}>
            <GoTo to="/leagues/l2?reveal=1" />
            <Routes>
              <Route path="leagues/:id" element={<LeagueDetailPage />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>
      </QueryClientProvider>,
    );

    // l1's foil is off (beforeEach), so its claim shows.
    const first = await screen.findByRole("dialog");
    expect(
      await within(first).findByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: "go to /leagues/l2?reveal=1",
        hidden: true,
      }),
    );

    const second = await screen.findByRole("dialog");
    expect(
      await within(second).findByRole("button", { name: "Reveal your prize" }),
    ).toBeTruthy();
    expect(within(second).queryByRole("button", { name: /^Claim/ })).toBeNull();
  });
});

describe("league reveal — a prize owed on another wallet", () => {
  it("points to Rewards when this league's row is claimed but the account still owes", async () => {
    stubApi(ACTIVE);
    // This league's own read: claimed. The account's list: a second wallet's
    // leaf from the same league, still owed.
    const base = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const path = new URL(url).pathname;
        const json = (body: unknown) =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(body),
            text: () => Promise.resolve(""),
          });
        if (path === "/leagues/l1/rewards") {
          return json({ ...rewardRow(ACTIVE), claimed: true });
        }
        if (path === "/users/self/rewards") {
          return json([
            { ...rewardRow(ACTIVE), claimed: true },
            { ...rewardRow(OTHER), claimed: false },
          ]);
        }
        return base(url);
      }),
    );
    renderReveal();

    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByRole("link", { name: "Open Rewards" }),
    ).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Already claimed" }),
    ).toBeTruthy();
  });
});
