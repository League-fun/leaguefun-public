import type { EmbeddedWalletRef, League, User } from "@leaguefun/core";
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
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession } from "../test/authSession";
import { wireBody } from "../test/leagueList";
import { ProfileSummary, type ProfileSummaryProps } from "./ProfileSummary";

/**
 * The profile's summary panel: identity, the on-chain balance with its two
 * money dialogs, the portfolio figures, and the five career stats.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const ME = "did:privy:me";

const chainMock = vi.hoisted(() => ({
  balance: 0n as bigint,
  configured: true,
  // Each read can fail on its own: the claimable read (getClaimable) and
  // the balance read (balanceOf) drive different figures.
  claimableError: false,
  balanceError: false,
  claimableByAddress: new Map<string, bigint>(),
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: {
      functionName: string;
      args?: readonly unknown[];
    }) => {
      if (args.functionName === "getClaimable" && chainMock.claimableError) {
        return Promise.reject(new Error("rpc unavailable"));
      }
      if (args.functionName === "balanceOf" && chainMock.balanceError) {
        return Promise.reject(new Error("rpc unavailable"));
      }
      if (args.functionName === "getClaimable") {
        return Promise.resolve(
          chainMock.claimableByAddress.get(
            String(args.args?.[0] ?? "").toLowerCase(),
          ) ?? chainMock.balance,
        );
      }
      return Promise.resolve(chainMock.balance);
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  // A getter, so a test can take the chain away under the hoisted factory.
  get chainConfigured() {
    return chainMock.configured;
  },
  ZERO_ADDRESS: "0x0000000000000000000000000000000000000000",
  explorerAddressUrl: () => null,
  explorerTxUrl: () => null,
}));

// The card mounts the real WithdrawModal, whose `useWithdraw` reads the Privy
// session. What it does with a submitted form is WalletPage.test.tsx's
// subject; here it only has to open.
vi.mock("../hooks/useWithdraw", () => ({
  useWithdraw: () => ({
    step: null,
    error: null,
    result: null,
    busy: false,
    run: async () => {},
    reset: () => {},
    possiblySent: null,
    dismissPossiblySent: () => {},
  }),
}));

const SOLANA = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

// The withdraw dialog reads each chain on its own mint.
vi.mock("../hooks/useChainBalances", () => ({
  useChainBalances: () => ({
    balances: [{ chain: SOLANA_DEVNET, amount: 34_000_000n }],
    pending: false,
  }),
}));

const solanaMock = vi.hoisted(() => ({
  balance: 0n as bigint,
  error: false,
}));

// The wallet list reads the Solana balance over the one Solana RPC client.
vi.mock("../lib/solanaRpc", () => ({
  solanaRpc: {
    call: () =>
      solanaMock.error
        ? Promise.reject(new Error("403"))
        : Promise.resolve({
            value: [
              {
                data: {
                  parsed: {
                    info: {
                      tokenAmount: { amount: String(solanaMock.balance) },
                    },
                  },
                },
              },
            ],
          }),
  },
}));

vi.mock("../lib/solana", () => ({
  solanaExplorerUrl: (address: string) =>
    `https://explorer.solana.com/address/${address}?cluster=devnet`,
}));

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: ME,
    username: "player_one",
    created_at: "2026-01-15T12:00:00Z",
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

/**
 * An end_time that will not arrive. These fixtures are compared against the
 * real clock, so a plausible date stops meaning "active" on the day it passes
 * and turns a green suite red with no source change.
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

/** A box that runs Base and Solana. */
const CHAINS = [
  {
    key: "eip155:31337",
    name: "Local EVM",
    encoding: "evm",
    deployment_id: "lfd1_base",
    explorer_tx: "",
    explorer_address: "",
    payment_token: "0x2222222222222222222222222222222222222222",
    token_decimals: 6,
  },
  {
    key: SOLANA_DEVNET,
    name: "Solana Devnet",
    encoding: "solana",
    deployment_id: "lfd1_solana",
    explorer_tx: "",
    explorer_address: "",
    payment_token: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    token_decimals: 6,
  },
];

/** Route-aware fetch stub. An unstubbed route answers 404, as isError. */
function stubApi(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      const path = new URL(url).pathname;
      const body = wireBody(path, routes[path]);
      if (body === undefined) {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: `no stub for ${path}` }),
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
}

const ONE_WALLET: readonly EmbeddedWalletRef[] = [
  { address: WALLET, walletIndex: 0, connected: true },
];

function renderSummary(overrides: Partial<ProfileSummaryProps> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const props: ProfileSummaryProps = {
    profile: user(),
    did: ME,
    walletAddress: WALLET,
    nowMs: Date.now(),
    onEdit: () => {},
    ...overrides,
  };
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter>
          <ProfileSummary {...props} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/**
 * A runtime whose default locale is not English. A container's ICU default is
 * not guaranteed to be en-US, and a date formatted without an explicit locale
 * follows it — so this is what an English assertion has to survive.
 */
function stubForeignDefaultLocale() {
  const Real = Intl.DateTimeFormat;
  function ForeignDefault(
    locale?: string | string[],
    options?: Intl.DateTimeFormatOptions,
  ) {
    return new Real(locale ?? "fr-FR", options);
  }
  vi.stubGlobal(
    "Intl",
    Object.create(Intl, { DateTimeFormat: { value: ForeignDefault } }),
  );
}

/**
 * The card a figure belongs to. Both money cards print money, and the chain
 * mock answers every read with the same number, so a bare `getByText` on an
 * amount can match either one.
 */
function cardWith(title: string): HTMLElement {
  const card = screen.getByText(title).closest("section");
  if (!card) throw new Error(`no card around "${title}"`);
  return card;
}

beforeEach(() => {
  solanaMock.balance = 0n;
  solanaMock.error = false;
  authSession.reset({
    walletAddress: WALLET,
    embeddedWallets: [...ONE_WALLET],
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  chainMock.balance = 0n;
  chainMock.configured = true;
  chainMock.claimableError = false;
  chainMock.balanceError = false;
  chainMock.claimableByAddress.clear();
});

describe("ProfileSummary — identity", () => {
  it("names the player, their status and when they joined", async () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    expect(
      await screen.findByRole("heading", { name: "player_one" }),
    ).toBeTruthy();
    expect(screen.getByText("to the moon")).toBeTruthy();
    expect(screen.getByText("Member since January 2026")).toBeTruthy();
    // The address is a session attribute and belongs on /wallet.
    expect(screen.queryByText(WALLET)).toBeNull();
  });

  it("prints the join month in English whatever the runtime's locale is", async () => {
    stubForeignDefaultLocale();
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    // The sentence around the date is English, so the date is too. Left to
    // the runtime this reads "janvier 2026" on a French container.
    expect(await screen.findByText("Member since January 2026")).toBeTruthy();
  });

  it("draws the tier gem only for a player who holds a badge", () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    // The gem is the only <linearGradient> on the panel; every other icon
    // here is a stroked path.
    // The Solana logo's gradient is not the gem's.
    const GEM = 'linearGradient:not([id^="solana-"])';
    const plain = renderSummary({ profile: user({ claimed_badge: null }) });
    expect(plain.container.querySelector(GEM)).toBeNull();
    cleanup();

    const held = renderSummary({ profile: user({ claimed_badge: "master" }) });
    expect(held.container.querySelector(GEM)).toBeTruthy();
  });

  it("hands editing back to the page, which owns the modal", () => {
    const onEdit = vi.fn();
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary({ onEdit });

    fireEvent.click(screen.getByRole("button", { name: "Edit profile" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});

/**
 * The Hide control in one state: the words a player reads, the glyph beside
 * them, and the order of the two. Asserting the label is what stops the
 * control from silently becoming icon-only — `aria-label` alone would still
 * find the button.
 */
function expectControl(
  card: HTMLElement,
  ariaLabel: string,
  label: string,
  paths: number,
) {
  const button = within(card).getByRole("button", { name: ariaLabel });
  expect(button.textContent).toBe(label);
  expect(button.firstChild?.textContent).toBe(label);
  expect(button.lastElementChild?.tagName).toBe("svg");
  expect(button.querySelectorAll("path")).toHaveLength(paths);
}

describe("ProfileSummary — balance", () => {
  it("shows unavailable, not $0.00, when the balance read fails", async () => {
    chainMock.balanceError = true;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    // The total and the Base row.
    const card = cardWith("Your balance");
    expect(await within(card).findAllByText("unavailable")).toHaveLength(2);
    expect(within(card).queryByText("$0.00")).toBeNull();
  });

  it("shows a REAL on-chain USDC balance", async () => {
    chainMock.balance = 12_340_000n;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    // The total, and the Base wallet's row.
    const card = cardWith("Your balance");
    expect(await within(card).findAllByText("$12.34")).toHaveLength(2);
  });

  it("lists both wallets, each with its logo, address and explorer link", async () => {
    chainMock.balance = 12_000_000n;
    solanaMock.balance = 3_500_000n;
    authSession.reset({
      walletAddress: WALLET,
      embeddedWallets: [...ONE_WALLET],
      solanaWalletAddress: SOLANA,
    });
    stubApi({ "/leagues": [], "/users/self/rewards": [], "/chains": CHAINS });
    renderSummary();

    const card = cardWith("Your balance");
    // The total of both wallets heads the card.
    expect(await within(card).findByText("$15.50")).toBeTruthy();
    const base = card.querySelector('[data-wallet="base"]') as HTMLElement;
    const solana = card.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(within(base).getByText("Base")).toBeTruthy();
    expect(within(base).getByText("0x0000…00aa")).toBeTruthy();
    expect(within(base).getByText("$12.00")).toBeTruthy();
    expect(within(solana).getByText("Solana")).toBeTruthy();
    expect(within(solana).getByText("7xKX…gAsU")).toBeTruthy();
    expect(within(solana).getByText("$3.50")).toBeTruthy();
    expect(
      within(solana)
        .getByRole("link", { name: "Open the Solana wallet in the explorer" })
        .getAttribute("href"),
    ).toBe(`https://explorer.solana.com/address/${SOLANA}?cluster=devnet`);
  });

  it("says that each wallet pays on its own chain when the total adds both", async () => {
    chainMock.balance = 12_000_000n;
    solanaMock.balance = 3_500_000n;
    authSession.reset({
      walletAddress: WALLET,
      embeddedWallets: [...ONE_WALLET],
      solanaWalletAddress: SOLANA,
    });
    stubApi({ "/leagues": [], "/users/self/rewards": [], "/chains": CHAINS });
    renderSummary();

    const card = cardWith("Your balance");
    expect(
      await within(card).findByText(
        "Each wallet pays for leagues on its own chain.",
      ),
    ).toBeTruthy();
    expect(within(card).queryByText(/not spendable/)).toBeNull();
  });

  it("is the one balance card on a box that runs Solana, and its Withdraw reaches Solana", async () => {
    chainMock.balance = 7_000_000n;
    solanaMock.balance = 34_000_000n;
    authSession.reset({
      walletAddress: WALLET,
      embeddedWallets: [...ONE_WALLET],
      solanaWalletAddress: SOLANA,
    });
    stubApi({
      "/leagues": [],
      "/users/self/rewards": [],
      "/chains": CHAINS,
    });
    renderSummary();

    const card = cardWith("Your balance");
    await within(card).findByText("$41.00");
    expect(screen.queryByText("USDC balance")).toBeNull();
    expect(screen.queryByRole("button", { name: /Deposit on/ })).toBeNull();
    // The card covers both chains, so it names none in its title.
    expect(within(card).queryByText("Local EVM")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Withdraw" })).toHaveLength(1);

    fireEvent.click(within(card).getByRole("button", { name: "Withdraw" }));
    const dialog = await screen.findByRole("dialog", { name: "Withdraw" });
    fireEvent.click(
      await within(dialog).findByRole("radio", {
        name: /From your Solana wallet/,
      }),
    );
    expect(within(dialog).getByText("Available: 34.00 USDC")).toBeTruthy();
  });

  it("adds no Solana line for an empty Solana wallet", async () => {
    chainMock.balance = 12_000_000n;
    solanaMock.balance = 0n;
    authSession.reset({
      walletAddress: WALLET,
      embeddedWallets: [...ONE_WALLET],
      solanaWalletAddress: SOLANA,
    });
    stubApi({ "/leagues": [], "/users/self/rewards": [], "/chains": CHAINS });
    renderSummary();

    const card = cardWith("Your balance");
    const solana = card.querySelector('[data-wallet="solana"]') as HTMLElement;
    await within(solana).findByText("$0.00");
    expect(within(card).queryByText(/its own chain/)).toBeNull();
  });

  it("keeps the Base balance as the total when the Solana read fails", async () => {
    chainMock.balance = 12_000_000n;
    solanaMock.error = true;
    authSession.reset({
      walletAddress: WALLET,
      embeddedWallets: [...ONE_WALLET],
      solanaWalletAddress: SOLANA,
    });
    stubApi({ "/leagues": [], "/users/self/rewards": [], "/chains": CHAINS });
    renderSummary();

    const card = cardWith("Your balance");
    const solana = card.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(await within(solana).findByText("unavailable")).toBeTruthy();
    // The total and the Base row both read $12.00; nothing breaks.
    expect(within(card).getAllByText("$12.00")).toHaveLength(2);
  });

  it("shows a Solana wallet Privy has not created yet as being set up", async () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    const card = cardWith("Your balance");
    const solana = card.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(within(solana).getAllByText("Setting up…")).toHaveLength(1);
  });

  it("shows cents only, cutting sub-cent dust", async () => {
    // "$30.6796" is what the owner saw (docs/DECISIONS.md, 2026-09-09).
    chainMock.balance = 30_679_600n;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    const card = cardWith("Your balance");
    expect(await within(card).findAllByText("$30.67")).toHaveLength(2);
  });

  it("hides the figure on request, and says how to bring it back", async () => {
    chainMock.balance = 12_340_000n;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    const card = cardWith("Your balance");
    await within(card).findAllByText("$12.34");

    // Figma 1055:677: the visible label, then a glyph that draws the ACTION.
    // The crossed-out eye is the open one plus the stroke across it, so it
    // draws one path more — which is how the two are told apart here.
    expectControl(card, "Hide balance", "Hide", 2);

    fireEvent.click(within(card).getByRole("button", { name: "Hide balance" }));
    // The total and each wallet's figure: Hide masks the parts too.
    expect(within(card).getAllByText("$ ••••")).toHaveLength(2);
    expect(within(card).queryByText("$12.34")).toBeNull();
    expectControl(card, "Show balance", "Show", 1);

    // The way back is asserted too: a control that never restored the
    // crossed-out eye would otherwise pass on the two states above.
    fireEvent.click(within(card).getByRole("button", { name: "Show balance" }));
    expect(within(card).getAllByText("$12.34")).toHaveLength(2);
    expectControl(card, "Hide balance", "Hide", 2);
  });

  it("disables Withdraw with no chain addresses, as the wallet's button is", () => {
    chainMock.configured = false;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    const card = cardWith("Your balance");
    expect(
      (
        within(card).getByRole("button", {
          name: "Withdraw",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    // Deposit stays live: the address needs no chain read.
    expect(
      (
        within(card).getByRole("button", {
          name: "Deposit",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  // The rule that moved both flows onto this page took every other link to
  // /wallet with it, and left the route reachable only by typing the URL.
  // This card is the one door, and it has to be a link on the PAGE: the
  // header's account menu is hidden below 640px.
  it("keeps the one door to the wallet screen", () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    const card = cardWith("Your balance");
    expect(
      within(card)
        .getByRole("link", { name: "Wallet and transaction history" })
        .getAttribute("href"),
    ).toBe("/wallet");
  });

  it("opens deposit here, without leaving the profile", async () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    fireEvent.click(
      within(cardWith("Your balance")).getByRole("button", { name: "Deposit" }),
    );

    const dialog = await screen.findByRole("dialog", { name: "Deposit" });
    // Step one is the network.
    fireEvent.click(within(dialog).getByRole("button", { name: "Base" }));
    expect(
      await within(dialog).findByRole("img", {
        name: `QR code for wallet address ${WALLET}`,
      }),
    ).toBeTruthy();
    // Still the profile underneath: the panel the player was reading has to
    // survive the dialog.
    expect(screen.getByText("Portfolio summary")).toBeTruthy();
  });

  it("opens withdraw here, without leaving the profile", async () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    fireEvent.click(
      within(cardWith("Your balance")).getByRole("button", {
        name: "Withdraw",
      }),
    );

    const dialog = await screen.findByRole("dialog", { name: "Withdraw" });
    expect(within(dialog).getByLabelText("Destination address")).toBeTruthy();
    expect(screen.getByText("Portfolio summary")).toBeTruthy();
  });

  // A dialog that needs an address it does not have cannot open, so the two
  // buttons say why instead of failing on the click.
  it("offers neither flow until the session has a wallet", () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    authSession.reset({ walletAddress: null });
    renderSummary({ walletAddress: null });

    const card = cardWith("Your balance");
    for (const name of ["Deposit", "Withdraw"]) {
      const button = within(card).getByRole("button", {
        name,
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(button.title).toBe("Your wallet is still being set up.");
    }
  });

  it("prints a dash, not a zero, when the session has no wallet yet", () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    authSession.reset({ walletAddress: null });
    renderSummary({ walletAddress: null });

    // The total and both wallet rows.
    const card = cardWith("Your balance");
    expect(within(card).getAllByText("—")).toHaveLength(3);
  });

  // Same words as the wallet screen for the same status kind, and the same
  // words as the Withdraw button's own `title` beside it.
  it("says why there is no balance when the build has no chain addresses", () => {
    chainMock.configured = false;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    const card = cardWith("Your balance");
    expect(
      within(card).getByText(
        "On-chain addresses aren't configured in this build.",
      ),
    ).toBeTruthy();
    expect(within(card).queryByText("$0.00")).toBeNull();
    // Only the Solana row, which has no wallet in this session.
    const solana = card.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(within(card).getAllByText("—")).toEqual([
      within(solana).getByText("—"),
    ]);
  });
});

describe("ProfileSummary — portfolio summary", () => {
  it("counts a linked external wallet's prize rather than showing zero", async () => {
    const external = "0x00000000000000000000000000000000000000cc" as const;
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 0n);
    chainMock.claimableByAddress.set(external.toLowerCase(), 7_000_000n);
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    authSession.reset({
      walletAddress: WALLET,
      embeddedWallets: [...ONE_WALLET],
      linkedExternalWallets: [{ address: external, connected: false }],
    });
    renderSummary();

    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$7.00"));
  });

  // A mini app join recorded a Farcaster wallet that Privy never linked.
  const RECORDED = "0x73907cd7720f87e81ef94ad8c00151c72474edde" as const;
  const MINI_APP_HINT = /can be claimed only in the League\.fun mini app/;

  it("counts a prize on the recorded Farcaster wallet, and says where it claims", async () => {
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 2_000_000n);
    chainMock.claimableByAddress.set(RECORDED.toLowerCase(), 7_000_000n);
    stubApi({
      "/leagues": [],
      "/users/self": { wallet_address: RECORDED },
      "/users/self/rewards": [],
    });
    renderSummary();

    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$9.00"));
    expect(screen.getByText(MINI_APP_HINT).textContent).toContain("$7.00");
  });

  it("does not count the session wallet twice when it is the recorded one", async () => {
    chainMock.claimableByAddress.set(WALLET.toLowerCase(), 2_000_000n);
    stubApi({
      "/leagues": [],
      "/users/self": { wallet_address: WALLET },
      "/users/self/rewards": [],
    });
    renderSummary();

    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$2.00"));
    expect(screen.queryByText(MINI_APP_HINT)).toBeNull();
  });
  // Figma 1055:687 and production both draw one label in every state
  // (docs/DECISIONS.md, 2026-09-07). A label that changed on the amount put
  // the same fact in two places and read as a dead end at zero.
  it("keeps one CTA label, and a live link, with nothing to claim", async () => {
    // Nothing stubbed and nothing claimable: the "$0.00" asserted below is
    // what establishes the state, not a mock assignment.
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    expect(await screen.findByText("Portfolio summary")).toBeTruthy();
    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$0.00"));
    expect(
      screen.getByRole("link", { name: "Claim rewards" }).getAttribute("href"),
    ).toBe("/rewards");
  });

  it("counts active (non-completed) joined leagues and shows unclaimed rewards", async () => {
    // The chain read is authoritative over the API's reward rows — this
    // mock's generic readContract answers every call the same way, so set it
    // to the figure under test.
    chainMock.balance = 15_000_000n;
    stubApi({
      "/leagues": [
        // Active (enrollment ended, league still running) — counted.
        league({
          id: "active",
          enrollment_end: "2026-08-15T00:00:00Z",
          end_time: STILL_RUNNING,
          joined: true,
          revealed: false,
        }),
        // Completed — NOT counted as "active".
        league({ id: "done", end_time: "2026-08-01T00:00:00Z", joined: true }),
        // Not joined — never counted regardless of phase.
        league({
          id: "not-joined",
          enrollment_end: "2026-08-15T00:00:00Z",
          end_time: STILL_RUNNING,
          joined: false,
          revealed: false,
        }),
      ],
      "/users/self/rewards": [
        {
          league_id: "done",
          user_id: ME,
          wallet_address: WALLET,
          amount_bps: 500,
          amount_usdt: "15000000",
          amount_usdt_decimal: "15.00",
          claimed: false,
          claimed_at: null,
          claimed_tx_hash: null,
        },
      ],
    });
    renderSummary();

    expect(await screen.findByText("Portfolio summary")).toBeTruthy();
    const activeTeams = screen.getByText("Active teams").nextElementSibling;
    await waitFor(() => expect(activeTeams?.textContent).toBe("1"));

    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$15.00"));
    expect(
      screen.getByRole("link", { name: "Claim rewards" }).getAttribute("href"),
    ).toBe("/rewards");
  });

  // The sibling BalanceCard disables Withdraw in this build because the
  // wallet screen's own button is disabled — a link onto a dead control. The
  // rewards screen is not that: it swaps the claim button for the sentence
  // naming the reason and still lists the prize history
  // (docs/DECISIONS.md, 2026-09-07).
  it("keeps the CTA live with no chain addresses, unlike Withdraw", async () => {
    chainMock.configured = false;
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    expect(await screen.findByText("Portfolio summary")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Claim rewards" }).getAttribute("href"),
    ).toBe("/rewards");
  });

  // A failed fetch must render as "unavailable", never as a silent "$0.00" —
  // that is indistinguishable from "nothing to claim".
  it("shows unavailable, not 0, when the leagues list fails to load", async () => {
    // No /leagues route: the list 404s. A count of "0" would read as a
    // player with no teams.
    stubApi({ "/users/self/rewards": [] });
    renderSummary();

    expect(await screen.findByText("Portfolio summary")).toBeTruthy();
    const activeTeams = screen.getByText("Active teams").nextElementSibling;
    await waitFor(() => expect(activeTeams?.textContent).toBe("unavailable"));
  });

  it("shows unavailable, not $0.00, when both the chain claimable read and the rewards fetch fail", async () => {
    chainMock.claimableError = true;
    // "/users/self/rewards" deliberately unstubbed — the 404 surfaces as
    // isError.
    stubApi({ "/leagues": [] });
    renderSummary();

    expect(await screen.findByText("Portfolio summary")).toBeTruthy();
    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("unavailable"));
    // The CTA keeps its one label and stays live: the figure above it carries
    // the amount, and /rewards is where an unreadable one gets resolved.
    expect(
      screen.getByRole("link", { name: "Claim rewards" }).getAttribute("href"),
    ).toBe("/rewards");
  });

  it("still shows the real figure when the chain claimable read fails but the rewards fallback succeeds", async () => {
    chainMock.claimableError = true;
    stubApi({
      "/leagues": [],
      "/users/self/rewards": [
        {
          league_id: "done",
          user_id: ME,
          wallet_address: WALLET,
          amount_bps: 500,
          amount_usdt: "8000000",
          amount_usdt_decimal: "8.00",
          claimed: false,
          claimed_at: null,
          claimed_tx_hash: null,
        },
      ],
    });
    renderSummary();

    expect(await screen.findByText("Portfolio summary")).toBeTruthy();
    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$8.00"));
    expect(
      screen.getByRole("link", { name: "Claim rewards" }).getAttribute("href"),
    ).toBe("/rewards");
  });

  it("sums the API rows, with no mini app hint, when the chain read fails", async () => {
    chainMock.claimableError = true;
    stubApi({
      "/leagues": [],
      "/users/self": { wallet_address: RECORDED },
      "/users/self/rewards": [
        {
          league_id: "done",
          user_id: ME,
          wallet_address: RECORDED,
          amount_bps: 500,
          amount_usdt: "7000000",
          amount_usdt_decimal: "7.00",
          claimed: false,
          claimed_at: null,
          claimed_tx_hash: null,
        },
      ],
    });
    renderSummary();

    const unclaimed = screen.getByText("Unclaimed rewards").nextElementSibling;
    await waitFor(() => expect(unclaimed?.textContent).toBe("$7.00"));
    expect(screen.queryByText(MINI_APP_HINT)).toBeNull();
  });
});

describe("ProfileSummary — career stats", () => {
  it("renders the five stats, and the points stat stays XP", () => {
    stubApi({ "/leagues": [], "/users/self/rewards": [] });
    renderSummary();

    // `User.xp` is XP, not career LP, and formatXp is the formatter every
    // other XP surface uses. A caption reading "LP" here would print the XP
    // number under a label league standings disagree with
    // (docs/DECISIONS.md #61).
    const xp = screen.getByText("Total points (XP)");
    expect(xp.nextElementSibling?.textContent).toBe("1,234.40");
    expect(screen.queryByText(/Total points \(LP\)/)).toBeNull();

    expect(
      screen.getByText("Leagues played").nextElementSibling?.textContent,
    ).toBe("4");
    // total_volume is CENTS on the wire: 2500 → $25.00.
    expect(
      screen.getByText("Total volume").nextElementSibling?.textContent,
    ).toBe("$25.00");
    expect(
      screen.getByText("Your current rank").nextElementSibling?.textContent,
    ).toBe("#7");
    expect(screen.getByText("Win rate").nextElementSibling?.textContent).toBe(
      "75%",
    );
    expect(screen.getByText("3W · 1L")).toBeTruthy();
  });
});
